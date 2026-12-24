import { describe, expect, it } from "@effect/vitest";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PrivateAndroidPush from "./PrivateAndroidPush.ts";
import {
  answerKeyId,
  answerSignature,
  PUSH_ANSWER_ROUTE,
  signsAnswer,
} from "./PushAnswerSignature.ts";
import { describeApproval, layerRoute } from "./PushAnswers.ts";

const key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const threadId = ThreadId.make("thread");
const requestId = RuntimeRequestId.make("request");
type Approval = NonNullable<Parameters<typeof describeApproval>[0]>;
const approval = (fields: Partial<Approval> = {}) =>
  ({ type: "approval_request", requestId, prompt: "rm -r build", ...fields }) as Approval;

/** The route with a paired phone, one open approval, and a record of what it dispatched. */
function server(
  options: { item?: Approval; status?: string; archived?: boolean; paired?: boolean } = {},
) {
  const commands: Record<string, unknown>[] = [];
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerRoute.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(PrivateAndroidPush.PrivateAndroidPush)({
            available: true,
            authorizesAnswer: ({ keyId, signature, body }) =>
              Effect.succeed(
                options.paired !== false &&
                  keyId === answerKeyId(key) &&
                  signsAnswer(key, body, signature),
              ),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () =>
              Effect.succeed({
                archivedAt: options.archived ? {} : null,
                deletedAt: null,
              } as never),
            getRuntimeRequest: () =>
              Effect.succeed({
                status: options.status ?? "pending",
                responseCapability: { type: "live" },
              } as never),
            getThreadRecords: () =>
              Effect.succeed({ turnItems: [options.item ?? approval()] } as never),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as never);
                return {} as never;
              }),
          }),
        ),
      ),
    ),
    { disableLogger: true },
  );
  const answer = async (fields: Record<string, unknown>, signature?: string) => {
    const body = JSON.stringify({ at: Date.now(), threadId, requestId, ...fields });
    const response = await handler(
      new Request(`http://localhost${PUSH_ANSWER_ROUTE}`, {
        method: "POST",
        body,
        headers: {
          "x-quotient-key": answerKeyId(key),
          "x-quotient-signature": signature ?? answerSignature(key, body),
        },
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  return { answer, commands, [Symbol.asyncDispose]: dispose };
}

describe("signatures", () => {
  // PushAnswersTest.kt checks the same values.
  it("match what the phone computes", () => {
    expect(answerKeyId(key)).toBe(
      "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd",
    );
    expect(answerSignature(key, '{"action":"allow"}')).toBe(
      "sSKhMhwZ0tXp8VStQD0Z3Lu5fhzaLbddljGgTP-VLFk",
    );
  });
});

describe("describeApproval", () => {
  it("offers both answers for a plain request", () => {
    expect(describeApproval(approval({ reason: "Clean up" }))).toEqual({
      text: "Clean up\nrm -r build",
      allow: true,
      deny: true,
    });
  });

  it("describes nothing it cannot show in full", () => {
    expect(describeApproval(undefined)).toBeNull();
    expect(describeApproval(approval({ prompt: " " }))).toBeNull();
    expect(describeApproval(approval({ prompt: "x".repeat(1001) }))).toBeNull();
  });

  it("does not offer to allow what carries a warning or is not an option", () => {
    const options = [
      { decision: "accept", warning: "Risky" },
      { decision: "decline" },
    ] as unknown as NonNullable<Approval["options"]>;
    expect(describeApproval(approval({ options }))).toMatchObject({ allow: false, deny: true });
    expect(describeApproval(approval({ options: options.slice(1) }))).toMatchObject({
      allow: false,
      deny: true,
    });
  });
});

describe("answer route", () => {
  it("describes, then allows or denies the open request", async () => {
    await using phone = server();
    expect(await phone.answer({ action: "describe" })).toEqual({
      status: 200,
      body: { text: "rm -r build", allow: true, deny: true },
    });
    expect(phone.commands).toEqual([]);
    expect((await phone.answer({ action: "allow" })).status).toBe(200);
    expect((await phone.answer({ action: "deny" })).status).toBe(200);
    expect(phone.commands).toMatchObject([
      { type: "runtime-request.respond", threadId, requestId, decision: "accept" },
      { type: "runtime-request.respond", threadId, requestId, decision: "decline" },
    ]);
  });

  it("queues a reply, and counts the same reply once", async () => {
    await using phone = server();
    const reply = { action: "reply", eventId: "run:1", text: " Continue " };
    expect((await phone.answer(reply)).status).toBe(200);
    expect((await phone.answer(reply)).status).toBe(200);
    expect(phone.commands[0]).toMatchObject({
      type: "message.dispatch",
      threadId,
      text: "Continue",
      dispatchMode: { type: "queue_after_active" },
    });
    expect(phone.commands[1]?.commandId).toBe(phone.commands[0]?.commandId);
    expect((await phone.answer({ ...reply, text: "  " })).status).toBe(400);
  });

  it("refuses a wrong signature, an unpaired phone, an old request and a malformed one", async () => {
    await using phone = server();
    expect((await phone.answer({ action: "allow" }, "wrong")).status).toBe(401);
    expect((await phone.answer({ action: "allow", at: Date.now() - 6 * 60_000 })).status).toBe(400);
    expect((await phone.answer({ action: "everything" })).status).toBe(400);
    expect(phone.commands).toEqual([]);
    await using unpaired = server({ paired: false });
    expect((await unpaired.answer({ action: "allow" })).status).toBe(401);
    expect(unpaired.commands).toEqual([]);
  });

  it("refuses what is over or was never offered", async () => {
    await using resolved = server({ status: "resolved" });
    expect((await resolved.answer({ action: "allow" })).status).toBe(409);
    await using archived = server({ archived: true });
    expect(
      (await archived.answer({ action: "reply", eventId: "run:1", text: "Continue" })).status,
    ).toBe(409);
    await using undescribed = server({ item: approval({ prompt: "x".repeat(1001) }) });
    expect((await undescribed.answer({ action: "describe" })).status).toBe(404);
    expect((await undescribed.answer({ action: "allow" })).status).toBe(403);
    expect([...resolved.commands, ...archived.commands, ...undescribed.commands]).toEqual([]);
  });
});

import { createHash } from "node:crypto";

import {
  CommandId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PrivateAndroidPush from "./PrivateAndroidPush.ts";
import { PUSH_ANSWER_ROUTE } from "./PushAnswerSignature.ts";

const MAX_BODY_BYTES = 64 * 1024;
/** Room for a phone clock that is a little off; older requests may be replays. */
const MAX_AGE_MS = 5 * 60_000;
/** Android cuts longer notification texts. */
const MAX_DESCRIPTION_LENGTH = 1_000;

const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const PushAnswer = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["describe", "allow", "deny"]),
    at: Schema.Finite,
    threadId: id,
    requestId: id,
  }),
  Schema.Struct({
    action: Schema.Literal("reply"),
    at: Schema.Finite,
    threadId: id,
    /** The alert being answered; sending one reply to it twice counts once. */
    eventId: id,
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
  }),
]);
const decodeAnswer = Schema.decodeUnknownEffect(Schema.fromJsonString(PushAnswer));

/**
 * What the phone may show and offer. Nothing is offered without a text that says all of what would
 * be approved, nor when the provider attached a warning that a notification has no room for.
 */
export function describeApproval(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> | undefined,
) {
  const text = [item?.appName, item?.reason, item?.prompt]
    .map((part) => part?.trim())
    .filter((part) => part)
    .join("\n");
  if (!item || !item.prompt?.trim() || text.length > MAX_DESCRIPTION_LENGTH) return null;
  const offers = (decision: "accept" | "decline") => {
    if (!item.options?.length) return true;
    const option = item.options.find((candidate) => candidate.decision === decision);
    return option !== undefined && option.warning === undefined;
  };
  return {
    text,
    allow: offers("accept") && !item.fullAccessOverride && !item.pushHooks,
    deny: offers("decline"),
  };
}

const respond = (status: number, body: Record<string, unknown> = {}) =>
  HttpServerResponse.json(body, { status, headers: { "cache-control": "no-store" } });

/** Takes an answer the user gave on an Android notification, without the app or its session. */
export const layerRoute = HttpRouter.add(
  "POST",
  PUSH_ANSWER_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES)
      return yield* respond(413);
    const body = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    );
    const push = yield* PrivateAndroidPush.PrivateAndroidPush;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const authorized = yield* push.authorizesAnswer({
      keyId: request.headers["x-quotient-key"] ?? "",
      signature: request.headers["x-quotient-signature"] ?? "",
      body,
    });
    if (!authorized) return yield* respond(401);
    const answer = yield* decodeAnswer(body);
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (Math.abs(now - answer.at) > MAX_AGE_MS) return yield* respond(400);

    const threadId = ThreadId.make(answer.threadId);
    const thread = yield* projections.getThreadShell(threadId);
    if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null)
      return yield* respond(409);
    const by = { createdBy: "user", creationSource: "mobile" } as const;

    if (answer.action === "reply") {
      const text = answer.text.trim();
      if (!text) return yield* respond(400);
      const digest = createHash("sha256").update(text).digest("hex").slice(0, 32);
      const key = `push-reply:${answer.eventId}:${digest}`;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        threadId,
        messageId: MessageId.make(`message:${key}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...by,
      });
      return yield* respond(200);
    }

    const requestId = RuntimeRequestId.make(answer.requestId);
    const pending = yield* projections.getRuntimeRequest(threadId, requestId);
    if (pending?.status !== "pending" || pending.responseCapability.type !== "live")
      return yield* respond(409);
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["approval_request"],
    });
    const description = describeApproval(
      turnItems
        .filter((item) => item.type === "approval_request")
        .find((item) => item.requestId === requestId),
    );
    if (answer.action === "describe") {
      return yield* description === null ? respond(404) : respond(200, description);
    }
    // The phone offers only what the description allowed; hold it to that.
    if (answer.action === "allow" ? !description?.allow : !description?.deny)
      return yield* respond(403);
    yield* threads.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`push-answer:${answer.requestId}:${answer.action}:${answer.at}`),
      threadId,
      requestId,
      decision: answer.action === "allow" ? "accept" : "decline",
      ...by,
    });
    return yield* respond(200);
  }).pipe(
    Effect.catchTags({ SchemaError: () => respond(400) }),
    Effect.catch(() =>
      Effect.logWarning("An answer from an Android notification could not be handled").pipe(
        Effect.andThen(respond(503)),
      ),
    ),
  ),
);

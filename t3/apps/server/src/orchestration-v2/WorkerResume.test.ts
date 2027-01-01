import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import {
  makeAcpContractDriver,
  type FakeAcpRuntimeController,
} from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import { makeQuotientFlavor, quotientRuntimeInput } from "@t3tools/provider-quotient/server/driver";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const parentId = ThreadId.make("thread:worker-resume");
const instanceId = ProviderInstanceId.make("quotient");
const providerSessionId = ProviderSessionId.make("provider-session:worker-resume");

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "worker-resume-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
    Layer.provideMerge(AdapterHarness.testLayer()),
  );
})();

type Resume = { card: string; reason?: string; instruction?: string };
type Status = "running" | "completed" | "failed" | "cancelled";

/** What the core sends for a worker. */
function worker(controller: FakeAcpRuntimeController, card: string, title = "Port") {
  let sequence = 0;
  const update = (status: Status, extra: object, initial = false) => {
    const tool = {
      toolCallId: card,
      title,
      kind: "other" as const,
      status:
        status === "running"
          ? ("in_progress" as const)
          : status === "completed"
            ? ("completed" as const)
            : ("failed" as const),
      _meta: {
        "quotient/worker": {
          title,
          model: "fixture-model",
          status,
          progress: "1 step",
          moment: {
            sequence,
            action: status === "running" ? "started" : status === "completed" ? "finished" : status,
            tokens: null,
            model: "fixture-model",
          },
          ...extra,
        },
      },
    };
    return controller.emitSessionUpdate(
      initial
        ? { sessionUpdate: "tool_call", ...tool }
        : { sessionUpdate: "tool_call_update", ...tool },
    );
  };
  return {
    start: (resume?: Resume) =>
      update("running", { prompt: `Brief of ${card}`, ...(resume ? { resume } : {}) }, true),
    // Each run counts its messages from zero again, as the bridge does.
    say: (text: string) =>
      controller.emitSessionUpdate(
        {
          sessionUpdate: "agent_message_chunk",
          messageId: `${card}:0`,
          content: { type: "text", text },
        },
        card,
      ),
    tool: (toolCallId: string, title: string) =>
      controller.emitSessionUpdate(
        { sessionUpdate: "tool_call", toolCallId, title, kind: "other", status: "completed" },
        card,
      ),
    end: (status: Status) => {
      sequence += 1;
      return update(status, { result: `Ended ${card}` });
    },
  };
}

const makeServer = Effect.gen(function* () {
  const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
  const sink = yield* EventSink.EventSinkV2;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const allocateEventId = () => ids.allocate.event({ threadId: parentId });
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: yield* allocateEventId(),
        type: "thread.created",
        threadId: parentId,
        occurredAt: now,
        payload: AdapterHarness.appThread({
          threadId: parentId,
          modelSelection: { instanceId, model: "fixture-model" },
          now,
        }),
      },
    ],
  });
  let turns = 0;
  let providerThread: OrchestrationV2ProviderThread | undefined;

  /** One turn in an adapter that knows nothing of earlier ones. `cut` ends its process first. */
  const turn = Effect.fn("WorkerResumeTest.turn")(function* (
    script: (controller: FakeAcpRuntimeController) => Effect.Effect<unknown, unknown>,
    options: { readonly cut?: boolean } = {},
  ) {
    turns += 1;
    yield* TestClock.adjust("1 minute");
    const events = yield* Effect.gen(function* () {
      const played = yield* Deferred.make<void>();
      const driver = makeAcpContractDriver({
        driver: ProviderDriverKind.make("quotient"),
        defaultModel: "fixture-model",
        runtimeDefaults: {
          onPrompt: (_payload, _options, controller) =>
            Effect.gen(function* () {
              yield* script(controller).pipe(Effect.orDie);
              yield* controller.emitText(`Turn ${turns}`);
              yield* Deferred.succeed(played, undefined);
              if (options.cut) return yield* Effect.never;
              return { stopReason: "end_turn" as const };
            }),
        },
        makeAdapter: Effect.fn("WorkerResumeTest.makeAdapter")(function* ({ attach }) {
          return yield* makeAcpAdapter({
            instanceId,
            selfInvocation: yield* resolveSelfInvocation(),
            clientTerminals: { shellCommands: false },
            flavor: {
              ...makeQuotientFlavor(),
              makeRuntime: (input) => Effect.succeed(attach(quotientRuntimeInput(input))),
            },
          });
        }),
      });
      const { adapter } = yield* driver.basicTurn({
        cwd: process.cwd(),
        model: driver.defaultModel,
      });
      const harness = yield* AdapterHarness.open(adapter, {
        threadId: parentId,
        providerSessionId,
        model: driver.defaultModel,
      });
      const thread = yield* harness.ensureThread(
        providerThread ? { existingProviderThread: providerThread } : {},
      );
      if (options.cut) {
        yield* thread.startTurn("Go", { runOrdinal: turns });
        yield* Deferred.await(played);
        yield* harness.awaitEventOf(
          "message.updated",
          (event) =>
            event.message.threadId === parentId && event.message.text.includes(`Turn ${turns}`),
        );
      } else {
        yield* thread.turn("Go", { runOrdinal: turns });
      }
      providerThread = thread.currentProviderThread();
      return harness.events();
    }).pipe(Effect.scoped);

    for (const event of events) {
      switch (event.type) {
        case "app_thread.created":
        case "provider_thread.updated":
        case "message.updated":
        case "turn_item.updated":
        case "node.updated":
        case "subagent.updated":
          yield* ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: instanceId,
            threadId: parentId,
            event,
          });
      }
    }
    if (!options.cut) return;
    // What the server does with open work when it starts again.
    const at = yield* DateTime.now;
    const projection = yield* store.getThreadProjection(parentId);
    for (const subagent of projection.subagents) {
      const ended = { status: "cancelled" as const, now: at, emitted: [], allocateEventId };
      yield* sink.write({
        events: [
          ...(yield* endOrphanedNativeSubagent({ ...ended, projection, subagentId: subagent.id })),
          ...(yield* endRunlessRootTurns({
            ...ended,
            threadId: subagent.childThreadId!,
            providerInstanceId: instanceId,
            projection: yield* store.getThreadProjection(subagent.childThreadId!),
          })),
        ],
      });
    }
  });

  const cards = store.getThreadProjection(parentId).pipe(
    Effect.map(({ turnItems }) => turnItems.flatMap((i) => (i.type === "subagent" ? [i] : []))),
  );
  /** The thread the card opens, as it is read from the store. */
  const chat = Effect.fn("WorkerResumeTest.chat")(function* (card: string) {
    const { subagents } = yield* store.getThreadProjection(parentId);
    const child = subagents.find((entry) => entry.nativeTaskRef?.nativeId === card)!.childThreadId!;
    const projection = yield* store.getThreadProjection(child);
    return {
      id: child,
      title: projection.thread.title,
      rows: projection.turnItems.map(rowText),
      messages: projection.messages.map((message) => message.text),
      // The app shows the status of the last one.
      runs: projection.nodes.filter((node) => node.kind === "root_turn").map((node) => node.status),
    };
  });
  return { turn, cards, chat };
});

function rowText(item: OrchestrationV2TurnItem): string {
  switch (item.type) {
    case "user_message":
      return `user: ${item.text}`;
    case "assistant_message":
      return `worker: ${item.text}`;
    case "system_notice":
      return `notice: ${item.message}`;
    default:
      return `tool: ${item.title}`;
  }
}

it.effect("a worker cut off by restarts goes on in its own chat each time", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const first = worker(controller, "w");
        yield* first.start();
        yield* first.say("Looking.");
        yield* first.tool("read", "Read a");
      }),
      { cut: true },
    );
    const before = yield* server.chat("w");
    assert.deepEqual(before.rows, ["user: Brief of w", "worker: Looking.", "tool: Read a"]);
    assert.deepEqual(before.runs, ["cancelled"]);

    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const second = worker(controller, "w:resumed-1", "Port · resumed");
        yield* second.start({ card: "w", reason: "restart", instruction: "Skip b" });
        yield* second.say("Going on.");
        yield* second.tool("read", "Read c");
      }),
      { cut: true },
    );
    assert.deepEqual((yield* server.chat("w")).runs, ["cancelled", "cancelled"]);

    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const third = worker(controller, "w:resumed-2", "Port · resumed");
        yield* third.start({ card: "w" });
        yield* third.say("All done.");
        yield* third.end("completed");
      }),
    );
    const after = yield* server.chat("w");
    assert.deepEqual(after.rows.slice(0, 9), [
      ...before.rows,
      "notice: Interrupted by a restart, resumed",
      "user: Skip b",
      "worker: Going on.",
      "tool: Read c",
      "notice: Interrupted, resumed",
      "worker: All done.",
    ]);
    assert.equal(new Set(after.rows).size, after.rows.length);
    assert.deepEqual(after.messages.slice(0, 5), [
      "Brief of w",
      "Looking.",
      "Skip b",
      "Going on.",
      "All done.",
    ]);
    assert.deepEqual(after.runs, ["cancelled", "cancelled", "completed"]);
    assert.equal(after.title, before.title);

    for (const card of ["w:resumed-1", "w:resumed-2"])
      assert.deepEqual(yield* server.chat(card), after);
    const cards = yield* server.cards;
    assert.deepEqual([...new Set(cards.map((card) => card.childThreadId))], [after.id]);
    assert.deepEqual(
      [...new Map(cards.map((card) => [card.subagentId, [card.title, card.status]])).values()],
      [
        ["Port", "cancelled"],
        ["Port · resumed", "cancelled"],
        ["Port · resumed", "completed"],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("workers resumed at once keep to their own chats", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const names = ["a", "b", "c"];
    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const workers = names.map((name) => worker(controller, name));
        for (const entry of workers) yield* entry.start();
        for (const [index, entry] of workers.entries()) yield* entry.say(`First ${names[index]}`);
      }),
      { cut: true },
    );
    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const workers = names.map((name) => worker(controller, `${name}:resumed-1`));
        for (const [index, entry] of workers.entries())
          yield* entry.start({
            card: names[index]!,
            reason: "quota",
            instruction: `Do ${names[index]}`,
          });
        for (const [index, entry] of workers.entries()) yield* entry.say(`Second ${names[index]}`);
        for (const entry of workers.toReversed()) yield* entry.end("completed");
      }),
    );
    for (const name of names) {
      const chat = yield* server.chat(name);
      assert.deepEqual(chat.rows.slice(0, 5), [
        `user: Brief of ${name}`,
        `worker: First ${name}`,
        "notice: Interrupted by a usage limit, resumed",
        `user: Do ${name}`,
        `worker: Second ${name}`,
      ]);
      assert.deepEqual(chat.runs, ["cancelled", "completed"]);
    }
    assert.equal(new Set((yield* server.cards).map((card) => card.childThreadId)).size, 3);
  }).pipe(Effect.provide(layer)),
);

it.effect("a worker resumed in the same turn goes on in its chat", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    yield* server.turn(
      Effect.fnUntraced(function* (controller) {
        const first = worker(controller, "w");
        yield* first.start();
        yield* first.say("Looking.");
        yield* first.end("cancelled");
        yield* TestClock.adjust("1 second");
        const second = worker(controller, "w:resumed-1", "Port · resumed");
        yield* second.start({ card: "w" });
        yield* second.say("Going on.");
        yield* second.end("completed");
      }),
    );
    const chat = yield* server.chat("w");
    const notice = chat.rows.indexOf("notice: Interrupted, resumed");
    assert.isAbove(notice, chat.rows.indexOf("worker: Looking."));
    assert.equal(chat.rows[notice + 1], "worker: Going on.");
    assert.deepEqual(chat.runs, ["cancelled", "completed"]);
    assert.deepEqual(yield* server.chat("w:resumed-1"), chat);
  }).pipe(Effect.provide(layer)),
);

it.effect("a resumed card of an older core keeps a chat of its own", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    for (const card of ["w", "w:resumed-1"])
      yield* server.turn(
        Effect.fnUntraced(function* (controller) {
          const entry = worker(controller, card);
          yield* entry.start();
          yield* entry.say(`From ${card}`);
          yield* entry.end("completed");
        }),
      );
    const [first, second] = [yield* server.chat("w"), yield* server.chat("w:resumed-1")];
    assert.notEqual(first.id, second.id);
    assert.deepEqual(second.rows.slice(0, 2), [
      "user: Brief of w:resumed-1",
      "worker: From w:resumed-1",
    ]);
    assert.equal(first.rows.includes("worker: From w:resumed-1"), false);
  }).pipe(Effect.provide(layer)),
);

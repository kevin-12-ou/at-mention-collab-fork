import * as DocumentText from "../provider/DocumentText.ts";
// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  GuestMessageId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);

// Stopping one thread of a group, with the service recording every command it is given.
const stopOneOfGroup = (groupId: string | undefined) => {
  const captured: OrchestrationV2ServerCommand[] = [];
  const groupThreads = [
    ThreadId.make("thread-group-a"),
    ThreadId.make("thread-group-b"),
    ThreadId.make("thread-group-c"),
  ];
  const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: (command) =>
      Effect.sync(() => {
        captured.push(command);
        return { sequence: 1, storedEvents: [] } as never;
      }),
    getThreadShell: (threadId) =>
      Effect.succeed(
        (groupId === undefined
          ? { id: threadId }
          : { id: threadId, group: { id: groupId, name: "Group" } }) as never,
      ),
    listThreadIdsByGroup: () => Effect.succeed(groupThreads),
    getThreadRecords: noPendingRuntimeRequests,
  });
  return { captured, layer };
};

it.effect("stopping one thread of an `@` fan-out stops the other threads of its group", () =>
  Effect.gen(function* () {
    const { captured, layer } = stopOneOfGroup("at-abc");
    yield* dispatchCommand({
      type: "thread.stop",
      commandId: CommandId.make("stop-1"),
      threadId: ThreadId.make("thread-group-a"),
    }).pipe(Effect.provide(layer));
    const stopped = captured
      .filter((command) => command.type === "thread.stop")
      .map((command) => (command.type === "thread.stop" ? command.threadId : undefined));
    // The thread the user stopped, then the other two of its group.
    expect(stopped).toEqual([
      ThreadId.make("thread-group-a"),
      ThreadId.make("thread-group-b"),
      ThreadId.make("thread-group-c"),
    ]);
    // Each other thread's stop has a command id of its own, so a retry cannot replay another's.
    const ids = new Set(captured.map((command) => command.commandId));
    expect(ids.size).toBe(3);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a rejected or replayed thread.stop does not stop siblings of an `@` group", () =>
  Effect.gen(function* () {
    const groupThreads = [ThreadId.make("thread-group-a"), ThreadId.make("thread-group-b")];
    const rejectedCaptured: OrchestrationV2ServerCommand[] = [];
    const rejectedLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) => {
        rejectedCaptured.push(command);
        return Effect.fail({ _tag: "OrchestratorCommandRejectedError" } as never);
      },
      getThreadShell: (threadId) =>
        Effect.succeed({ id: threadId, group: { id: "at-abc", name: "Group" } } as never),
      listThreadIdsByGroup: () => Effect.succeed(groupThreads),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* dispatchCommand({
      type: "thread.stop",
      commandId: CommandId.make("stop-rejected"),
      threadId: ThreadId.make("thread-group-a"),
    }).pipe(Effect.provide(rejectedLayer), Effect.flip);
    expect(rejectedCaptured).toHaveLength(1);

    const replayedCaptured: OrchestrationV2ServerCommand[] = [];
    const replayedLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.sync(() => {
          replayedCaptured.push(command);
          return { sequence: 1, storedEvents: [], replayed: true } as never;
        }),
      getThreadShell: (threadId) =>
        Effect.succeed({ id: threadId, group: { id: "at-abc", name: "Group" } } as never),
      listThreadIdsByGroup: () => Effect.succeed(groupThreads),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* dispatchCommand({
      type: "thread.stop",
      commandId: CommandId.make("stop-replayed"),
      threadId: ThreadId.make("thread-group-a"),
    }).pipe(Effect.provide(replayedLayer));
    expect(replayedCaptured).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("force-stopping one thread of an `@` fan-out force-stops its siblings", () =>
  Effect.gen(function* () {
    const forceStopped: ThreadId[] = [];
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      forceStopThread: (input) =>
        Effect.sync(() => {
          forceStopped.push(input.threadId);
          return { threadId: input.threadId } as never;
        }),
      getThreadShell: (threadId) =>
        Effect.succeed({ id: threadId, group: { id: "at-abc", name: "Group" } } as never),
      listThreadIdsByGroup: () =>
        Effect.succeed([ThreadId.make("thread-group-a"), ThreadId.make("thread-group-b")]),
    });
    yield* ThreadMessageIntake.forceStopThread({
      threadId: ThreadId.make("thread-group-a"),
    }).pipe(Effect.provide(layer));
    expect(forceStopped).toEqual([
      ThreadId.make("thread-group-a"),
      ThreadId.make("thread-group-b"),
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "stopping a thread of another kind of group, or of no group, stops only that thread",
  () =>
    Effect.gen(function* () {
      for (const groupId of ["collab-abc", undefined]) {
        const { captured, layer } = stopOneOfGroup(groupId);
        yield* dispatchCommand({
          type: "thread.stop",
          commandId: CommandId.make(`stop-${groupId ?? "none"}`),
          threadId: ThreadId.make("thread-group-a"),
        }).pipe(Effect.provide(layer));
        // A collaboration's lead stops its own tasks; a thread outside a group is stopped alone.
        expect(captured).toHaveLength(1);
      }
    }).pipe(Effect.provide(layerIntakeTest)),
);

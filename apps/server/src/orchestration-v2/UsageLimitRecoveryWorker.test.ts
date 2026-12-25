import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            streamChanges: Stream.never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    // A model that has a fallback rule in the tests below; which one does not affect arming.
    modelSelection: {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    },
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

it.effect(
  "switches immediately on fresh failure (autoResume=false, armed future reset, and chained hop 2) and wakes on provider changes",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T12:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const dispatched: Array<unknown> = [];
      const providerUpdates = yield* Queue.unbounded<ReadonlyArray<never>>();
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let currentCandidate: ProjectionStore.ProjectionLimitRecoveryCandidate | null = {
        id: ThreadId.make("thread:fallback"),
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: "2026-12-20T17:00:00.000Z",
        latestRunId: RunId.make("run:1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        latestRunCompletedAt: DateTime.makeUnsafe(startMs - 1_000),
        updatedAt: DateTime.makeUnsafe(startMs - 1_000),
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: null,
        snoozedUntil: null,
      };
      let zcodeUsedPercent = 90;
      const providersSnapshot = () =>
        [
          {
            instanceId: ProviderInstanceId.make("zcode"),
            driver: "acpRegistry",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [],
            usageLimits: {
              checkedAt: "2026-12-20T11:59:00.000Z",
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h",
                  usedPercent: zcodeUsedPercent,
                  windowDurationMins: 300,
                  resetsAt: "2026-12-20T16:00:00.000Z",
                },
              ],
            },
          },
          {
            instanceId: ProviderInstanceId.make("dsh"),
            driver: "acpRegistry",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [],
          },
        ] as never;

      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed(currentCandidate === null ? [] : [currentCandidate]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  if (command.type === "thread.metadata.update" && currentCandidate !== null) {
                    currentCandidate = {
                      ...currentCandidate,
                      limitRecovery: command.limitRecovery as never,
                    };
                  }
                  if (command.type === "message.dispatch") {
                    currentCandidate = null;
                  }
                  return { sequence: dispatched.length, storedEvents: [] } as never;
                }),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.sync(providersSnapshot),
              streamChanges: Stream.fromQueue(providerUpdates),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: false,
                snoozeLimitedThreads: false,
                usageLimitFallbacks: [
                  {
                    from: "antigravity:gemini-*",
                    to: { provider: ProviderInstanceId.make("zcode"), model: "glm5.4" },
                    // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
                    then: [{ provider: ProviderInstanceId.make("dsh"), model: "deepseek-v4" }],
                  },
                ],
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        // Path 1: autoResume=false & snooze=false, zcode is spent (90%), so it immediately skips to dsh.
        yield* TestClock.adjust("5 seconds");
        assert.equal(dispatched.length, 2);
        assert.equal((dispatched[0] as { type: string }).type, "thread.metadata.update");
        assert.equal(
          (dispatched[1] as { modelSelection: { instanceId: string } }).modelSelection.instanceId,
          "dsh",
        );

        // Path 2: Armed future resetAt with zcode spent -> sleeps until provider usage recovers -> wakes and switches.
        dispatched.length = 0;
        zcodeUsedPercent = 90;
        currentCandidate = {
          id: ThreadId.make("thread:fallback-wake"),
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-12-20T17:00:00.000Z",
          latestRunId: RunId.make("run:2"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          latestRunCompletedAt: DateTime.makeUnsafe(startMs),
          updatedAt: DateTime.makeUnsafe(startMs),
          archivedAt: null,
          settledOverride: null,
          pendingRuntimeRequest: null,
          limitRecovery: {
            runId: RunId.make("run:2"),
            resetAt: "2026-12-20T17:00:00.000Z",
            autoResume: true,
            snooze: false,
          },
          snoozedUntil: null,
        };
        yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
        yield* TestClock.adjust("5 seconds");
        // Immediately switched without waiting until 17:00:00Z!
        assert.equal(dispatched.length, 2);

        // Let the worker settle into idle (no candidates -> due.record(..., Infinity)).
        yield* TestClock.adjust("10 seconds");

        // Path 3: Chained hop 2 (run:1 switched to zcode; run:2 failed on zcode with new resetAt) -> provider update wakes idle worker and advances to dsh with run:2's resetAt.
        dispatched.length = 0;
        zcodeUsedPercent = 10;
        currentCandidate = {
          id: ThreadId.make("thread:fallback-chain"),
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-12-20T19:00:00.000Z",
          latestRunId: RunId.make("run:2"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("zcode"),
            model: "glm5.4",
          },
          latestRunCompletedAt: DateTime.makeUnsafe(startMs + 10_000),
          updatedAt: DateTime.makeUnsafe(startMs + 10_000),
          archivedAt: null,
          settledOverride: null,
          pendingRuntimeRequest: null,
          limitRecovery: {
            runId: RunId.make("run:1"),
            resetAt: "2026-12-20T17:00:00.000Z",
            autoResume: false,
            snooze: false,
            switchedTo: {
              instanceId: ProviderInstanceId.make("zcode"),
              model: "glm5.4",
            },
          },
          snoozedUntil: null,
        };
        yield* Queue.offer(providerUpdates, []);
        yield* TestClock.adjust("5 seconds");
        assert.equal(dispatched.length, 2);
        const recordCmd = dispatched[0] as {
          limitRecovery: { runId: string; resetAt: string; switchedTo: { instanceId: string } };
        };
        assert.equal(recordCmd.limitRecovery.runId, "run:2");
        assert.equal(recordCmd.limitRecovery.resetAt, "2026-12-20T19:00:00.000Z");
        assert.equal(recordCmd.limitRecovery.switchedTo.instanceId, "dsh");
      }).pipe(Effect.provide(layer));
    }),
);

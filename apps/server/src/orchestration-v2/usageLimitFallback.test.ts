import { ProviderInstanceId, RunId, ThreadId, type UsageLimitFallback } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fallbackFor,
  limitFallbackCommands,
  type LimitFallbackThread,
} from "./usageLimitFallback.ts";

/** A model as a thread runs on it: the provider is `instanceId` and carries its brand. */
const on = (instanceId: string, model: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});

/** A model as a fallback rule names it in the settings: the provider is `provider`. */
const rule = (provider: string, model: string) => ({
  provider: ProviderInstanceId.make(provider),
  model,
});

// The user's rules: Antigravity's Gemini models and Claude models each fall back to another model.
const glmRule = rule("zcode", "new-provider-2\\glm5.4");
const claudeRule = rule("claudeAgent", "claude-opus-5-5");
const rules: ReadonlyArray<UsageLimitFallback> = [
  { from: "antigravity:gemini-*", to: glmRule },
  { from: "antigravity:claude-*", to: claudeRule },
];
/** The same two models, as the commands that continue a thread name them. */
const glm = on("zcode", "new-provider-2\\glm5.4");

const gemini = (model: string): LimitFallbackThread => ({
  id: ThreadId.make("thread-1"),
  status: "failed",
  latestRunId: RunId.make("run-1"),
  modelSelection: on("antigravity", model),
  limitRecovery: { runId: RunId.make("run-1"), resetAt: "2026-12-18T12:00:00.000Z" },
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
});

describe("fallbackFor", () => {
  it("matches a whole provider", () => {
    expect(fallbackFor(on("zcode", "any"), [{ from: "zcode", to: glmRule }])).toBeDefined();
    expect(fallbackFor(on("dsh", "any"), [{ from: "zcode", to: glmRule }])).toBeUndefined();
  });

  it("matches only the models a rule names, by prefix", () => {
    for (const model of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"]) {
      expect(fallbackFor(on("antigravity", model), rules)?.to).toEqual(glmRule);
    }
    expect(fallbackFor(on("antigravity", "claude-opus-5-5"), rules)?.to).toEqual(claudeRule);
  });

  it("does not match another provider's model of the same name", () => {
    expect(fallbackFor(on("claudeAgent", "claude-opus-5-5"), rules)).toBeUndefined();
  });

  it("ignores case and treats a model id's dots and brackets literally", () => {
    expect(
      fallbackFor(on("dsh", '["my","cn:deepseek-v4.1-flash"]'), [
        { from: "dsh:*deepseek-v4?1-flash*", to: glmRule },
      ]),
    ).toBeDefined();
    expect(
      fallbackFor(on("dsh", "deepseek-v4x1-flash"), [
        { from: "dsh:*deepseek-v4.1-flash*", to: glmRule },
      ]),
    ).toBeUndefined();
  });

  it("uses the first matching rule", () => {
    const both: ReadonlyArray<UsageLimitFallback> = [
      { from: "antigravity", to: rule("first", "one") },
      { from: "antigravity:gemini-*", to: rule("second", "two") },
    ];
    expect(fallbackFor(on("antigravity", "gemini-4-neon"), both)?.to.provider).toBe("first");
  });
});

describe("limitFallbackCommands", () => {
  it("records the switch and continues the thread on the fallback model", () => {
    const commands = limitFallbackCommands(gemini("gemini-4-neon"), rules);
    expect(commands).not.toBeNull();
    expect(commands!.record.type).toBe("thread.metadata.update");
    expect(commands!.record.limitRecovery).toEqual({
      runId: "run-1",
      resetAt: "2026-12-18T12:00:00.000Z",
      switchedTo: glm,
    });
    expect(commands!.resume.type).toBe("message.dispatch");
    expect(commands!.resume.modelSelection).toEqual(glm);
    // The continuation is the server's own, so it needs no user and starts at once.
    expect(commands!.resume.createdBy).toBe("agent");
    expect(commands!.resume.creationSource).toBe("server");
    expect(commands!.resume.dispatchMode).toEqual({ type: "start_immediately" });
  });

  it("sends a different thread and run to different command ids, so a retry replays", () => {
    const first = limitFallbackCommands(gemini("gemini-4-neon"), rules)!;
    const again = limitFallbackCommands(gemini("gemini-4-neon"), rules)!;
    expect(again.resume.commandId).toBe(first.resume.commandId);
    expect(again.resume.messageId).toBe(first.resume.messageId);
    const other = limitFallbackCommands(
      {
        ...gemini("gemini-4-neon"),
        latestRunId: RunId.make("run-2"),
        limitRecovery: { runId: RunId.make("run-2"), resetAt: "2026-12-18T12:00:00.000Z" },
      },
      rules,
    )!;
    expect(other.resume.commandId).not.toBe(first.resume.commandId);
  });

  it("does not switch a thread again once its rule has no model left", () => {
    const switched = gemini("gemini-4-neon");
    expect(
      limitFallbackCommands(
        {
          ...switched,
          modelSelection: glm,
          limitRecovery: { ...switched.limitRecovery!, switchedTo: glm },
        },
        rules,
      ),
    ).toBeNull();
  });

  it("moves on to the next model of its rule when the first fallback runs out", () => {
    // Opus ran out and the thread moved to Astra, which ran out too: Claude is next in the rule.
    const astra = rule("codex", "gpt-6.3-astra");
    const claude = rule("claudeAgent", "claude-opus-5-5");
    const chained: ReadonlyArray<UsageLimitFallback> = [
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
      { from: "antigravity:claude-*", to: astra, then: [claude] },
    ];
    const commands = limitFallbackCommands(
      {
        ...gemini("claude-opus-5-5"),
        modelSelection: on("codex", "gpt-6.3-astra"),
        limitRecovery: {
          runId: RunId.make("run-1"),
          resetAt: "2026-12-18T12:00:00.000Z",
          switchedTo: on("codex", "gpt-6.3-astra"),
        },
      },
      chained,
    );
    expect(commands).not.toBeNull();
    expect(commands!.resume.modelSelection).toEqual(on("claudeAgent", "claude-opus-5-5"));

    // With no model after the one it runs on, the thread waits as before.
    const last = limitFallbackCommands(
      {
        ...gemini("claude-opus-5-5"),
        modelSelection: on("claudeAgent", "claude-opus-5-5"),
        limitRecovery: {
          runId: RunId.make("run-1"),
          resetAt: "2026-12-18T12:00:00.000Z",
          switchedTo: on("claudeAgent", "claude-opus-5-5"),
        },
      },
      chained,
    );
    expect(last).toBeNull();
  });

  it("skips a fallback model whose usage is past its threshold", () => {
    const astra = rule("codex", "gpt-6.3-astra");
    const claude = rule("claudeAgent", "claude-opus-5-5");
    const chained: ReadonlyArray<UsageLimitFallback> = [
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
      { from: "antigravity:claude-*", to: astra, then: [claude] },
    ];
    const now = Date.parse("2026-12-20T04:00:00.000Z");
    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      models: [],
      usageLimits: {
        checkedAt: "2026-12-20T03:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 80,
            windowDurationMins: 300,
            resetsAt: "2026-12-20T06:00:00.000Z",
          },
        ],
      },
    } as never;
    const commands = limitFallbackCommands(gemini("claude-opus-5-5"), chained, [codex], now);
    // Astra's 5-hour window is over 75%, so Claude is used although it is second in the rule.
    expect(commands!.resume.modelSelection).toEqual(on("claudeAgent", "claude-opus-5-5"));
  });

  it("does not switch when no rule covers the thread's model", () => {
    expect(
      limitFallbackCommands(
        { ...gemini("gemini-4-neon"), modelSelection: on("codex", "gpt-6.2-sol") },
        rules,
      ),
    ).toBeNull();
    expect(limitFallbackCommands(gemini("gemini-4-neon"), [])).toBeNull();
  });

  it("does not switch to the model the thread already runs on", () => {
    expect(
      limitFallbackCommands(
        { ...gemini("gemini-4-neon"), modelSelection: on("zcode", glm.model) },
        [{ from: "zcode", to: glmRule }],
      ),
    ).toBeNull();
  });

  it("leaves a thread alone that nothing may run on now", () => {
    const base = gemini("gemini-4-neon");
    expect(limitFallbackCommands({ ...base, status: "running" }, rules)).toBeNull();
    expect(
      limitFallbackCommands({ ...base, archivedAt: "2026-12-18T12:00:00.000Z" }, rules),
    ).toBeNull();
    expect(limitFallbackCommands({ ...base, settledOverride: "settled" }, rules)).toBeNull();
    expect(
      limitFallbackCommands({ ...base, pendingRuntimeRequest: { id: "question" } }, rules),
    ).toBeNull();
    expect(limitFallbackCommands({ ...base, latestRunId: null }, rules)).toBeNull();
    expect(limitFallbackCommands({ ...base, limitRecovery: null }, rules)).toBeNull();
  });

  it("switches on a fresh failure when usageLimitResetAt is present and limitRecovery is null", () => {
    const fresh: LimitFallbackThread = {
      ...gemini("gemini-4-neon"),
      limitRecovery: null,
      usageLimitResetAt: "2026-12-20T12:00:00.000Z",
    };
    const commands = limitFallbackCommands(fresh, rules);
    expect(commands).not.toBeNull();
    expect(commands!.record.limitRecovery).toEqual({
      runId: "run-1",
      resetAt: "2026-12-20T12:00:00.000Z",
      switchedTo: glm,
    });
    expect(commands!.resume.modelSelection).toEqual(glm);
  });

  it("uses the new run's usageLimitResetAt on chained hop 2 instead of Run 1's stale resetAt", () => {
    const astra = rule("codex", "gpt-6.3-astra");
    const claude = rule("claudeAgent", "claude-opus-5-5");
    const chained: ReadonlyArray<UsageLimitFallback> = [
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
      { from: "antigravity:claude-*", to: astra, then: [claude] },
    ];
    const commands = limitFallbackCommands(
      {
        ...gemini("claude-opus-5-5"),
        latestRunId: RunId.make("run-2"),
        usageLimitResetAt: "2026-12-21T00:00:00.000Z",
        modelSelection: on("codex", "gpt-6.3-astra"),
        limitRecovery: {
          runId: RunId.make("run-1"),
          resetAt: "2026-12-18T12:00:00.000Z",
          switchedTo: on("codex", "gpt-6.3-astra"),
        },
      },
      chained,
    );
    expect(commands).not.toBeNull();
    expect(commands!.record.limitRecovery).toEqual({
      runId: "run-2",
      resetAt: "2026-12-21T00:00:00.000Z",
      switchedTo: on("claudeAgent", "claude-opus-5-5"),
    });
  });

  it("preserves target options on switchedTo and resume", () => {
    const options = [{ id: "thought", value: "high" }] as const;
    const withOptions: ReadonlyArray<UsageLimitFallback> = [
      { from: "antigravity:gemini-*", to: { ...glmRule, options } },
    ];
    const commands = limitFallbackCommands(gemini("gemini-4-neon"), withOptions);
    expect(commands!.record.limitRecovery?.switchedTo).toEqual({ ...glm, options });
    expect(commands!.resume.modelSelection).toEqual({ ...glm, options });
  });

  it("skips disabled or unregistered fallback providers when requireRegisteredProviders is enabled", () => {
    const astra = rule("codex", "gpt-6.3-astra");
    const claude = rule("claudeAgent", "claude-opus-5-5");
    const chained: ReadonlyArray<UsageLimitFallback> = [
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
      { from: "antigravity:claude-*", to: astra, then: [claude] },
    ];
    const disabledCodex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      enabled: false,
      installed: true,
      status: "disabled",
      auth: { status: "authenticated" },
      models: [],
    } as never;
    const readyClaude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [],
    } as never;
    const commands = limitFallbackCommands(
      gemini("claude-opus-5-5"),
      chained,
      [disabledCodex, readyClaude],
      0,
      { requireRegisteredProviders: true },
    );
    expect(commands!.resume.modelSelection).toEqual(on("claudeAgent", "claude-opus-5-5"));
  });

  it("prevents cycles from duplicate targets or rules pointing back to rule.from", () => {
    const astra = rule("codex", "gpt-6.3-astra");
    const claude = rule("claudeAgent", "claude-opus-5-5");
    const cyclic: ReadonlyArray<UsageLimitFallback> = [
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
      {
        from: "antigravity:claude-*",
        to: astra,
        then: [claude, astra, rule("antigravity", "claude-sonnet-5-5")],
      },
    ];
    const afterClaude = limitFallbackCommands(
      {
        ...gemini("claude-opus-5-5"),
        latestRunId: RunId.make("run-3"),
        usageLimitResetAt: "2026-12-22T00:00:00.000Z",
        modelSelection: on("claudeAgent", "claude-opus-5-5"),
        limitRecovery: {
          runId: RunId.make("run-2"),
          resetAt: "2026-12-21T00:00:00.000Z",
          switchedTo: on("claudeAgent", "claude-opus-5-5"),
        },
      },
      cyclic,
    );
    expect(afterClaude).toBeNull();
  });
});

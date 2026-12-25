import {
  CommandId,
  isProviderAvailable,
  MessageId,
  RunId,
  ThreadId,
  type AtMentionModel,
  type ModelSelection,
  type OrchestrationV2Command,
  type ServerProvider,
  type UsageLimitFallback,
} from "@t3tools/contracts";
import { spentUsageWindow } from "./usageBudget.ts";

/**
 * A thread the recovery sweep listed, with the fields that decide whether it may switch models.
 */
export interface LimitFallbackThread {
  readonly id: ThreadId;
  readonly status: string;
  readonly latestRunId: RunId | null;
  readonly usageLimitResetAt?: string | null | undefined;
  readonly modelSelection: ModelSelection;
  readonly limitRecovery?:
    | {
        readonly runId: RunId;
        readonly resetAt: string;
        readonly switchedTo?: ModelSelection | undefined;
      }
    | null
    | undefined;
  readonly archivedAt: unknown;
  readonly settledOverride: string | null;
  readonly pendingRuntimeRequest: unknown;
}

export interface LimitFallbackOptions {
  /** When true, fallback targets whose provider is missing or unavailable are skipped. */
  readonly requireRegisteredProviders?: boolean;
}

function sameModel(
  a: { readonly provider?: string; readonly instanceId?: string; readonly model: string },
  b: { readonly provider?: string; readonly instanceId?: string; readonly model: string },
): boolean {
  return (a.provider ?? a.instanceId) === (b.provider ?? b.instanceId) && a.model === b.model;
}

function dedupeTargets(targets: ReadonlyArray<AtMentionModel>): ReadonlyArray<AtMentionModel> {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.provider}\u0000${target.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isProviderUsableForFallback(
  provider: ServerProvider | undefined,
  requireRegistered: boolean,
): boolean {
  if (provider === undefined) return !requireRegistered;
  // Unit test mocks may omit availability fields; only reject explicitly unavailable states.
  const partial = provider as Partial<ServerProvider>;
  if (partial.enabled === false) return false;
  if (partial.installed === false) return false;
  if (partial.status === "error" || partial.status === "disabled") return false;
  if (partial.auth?.status === "unauthenticated") return false;
  if ("available" in partial && !isProviderAvailable(provider)) return false;
  return true;
}

/**
 * The fallback rule for a model. `from` is a provider instance id or `provider:modelGlob`
 * (`*` / `?`, case-insensitive). The first matching rule is used.
 */
export function fallbackFor(
  selection: ModelSelection,
  rules: ReadonlyArray<UsageLimitFallback>,
): UsageLimitFallback | undefined {
  return rules.find((rule) => modelPatternMatches(rule.from, selection));
}

/** The models a fallback rule names, in the order they are to be tried, without duplicates. */
export function fallbackTargets(rule: UsageLimitFallback): ReadonlyArray<AtMentionModel> {
  return dedupeTargets([rule.to, ...(rule.then ?? [])]);
}

/**
 * The model a thread that ran out of usage switches to: the first available, unspent model in
 * its rule. Returns undefined when none is eligible.
 */
export function fallbackModelFor(
  thread: LimitFallbackThread,
  rules: ReadonlyArray<UsageLimitFallback>,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  options: LimitFallbackOptions = {},
): AtMentionModel | undefined {
  const rule = fallbackFor(thread.modelSelection, rules);
  if (rule === undefined) return undefined;
  return fallbackTargets(rule).find((target) => {
    if (sameModel(target, thread.modelSelection)) return false;
    const provider = providers.find((candidate) => candidate.instanceId === target.provider);
    if (!isProviderUsableForFallback(provider, options.requireRegisteredProviders === true)) {
      return false;
    }
    return spentUsageWindow(provider, now, target.model) === undefined;
  });
}

/**
 * Whether a model pattern (`provider` or `provider:modelGlob`) matches a model selection.
 */
export function modelPatternMatches(pattern: string, selection: ModelSelection): boolean {
  const colon = pattern.indexOf(":");
  const provider = colon < 0 ? pattern : pattern.slice(0, colon);
  if (provider !== selection.instanceId) return false;
  if (colon < 0) return true;
  return glob(pattern.slice(colon + 1), selection.model);
}

function glob(pattern: string, value: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*")
    .replace(/\?/gu, ".");
  return new RegExp(`^${escaped}$`, "u").test(value.toLowerCase());
}

/** The commands that move one thread onto its fallback model, in the order they are to run. */
export interface LimitFallbackCommands {
  /** Records on the thread that this stopped run was switched, so it is not switched twice. */
  readonly record: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
  /** Continues the thread on the fallback model. */
  readonly resume: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
}

/**
 * The commands that move a thread stopped on a usage limit onto its fallback model, or null
 * when it is not eligible to switch.
 */
export function limitFallbackCommands(
  thread: LimitFallbackThread,
  rules: ReadonlyArray<UsageLimitFallback>,
  providers: ReadonlyArray<ServerProvider> = [],
  now: number = 0,
  options: LimitFallbackOptions = {},
): LimitFallbackCommands | null {
  if (
    thread.status !== "failed" ||
    thread.latestRunId === null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const latestRunId = thread.latestRunId;
  const recovery = thread.limitRecovery;
  // Prefer the current failed run's resetAt; fall back to recovery.resetAt only for the same run.
  const resetAt =
    thread.usageLimitResetAt ??
    (recovery !== null && recovery !== undefined && recovery.runId === latestRunId
      ? recovery.resetAt
      : null);
  if (resetAt === null || resetAt === undefined) return null;

  const switched = recovery?.switchedTo;
  // Already recorded a switch for this exact run while still on the previous model: don't repeat.
  if (
    recovery?.runId === latestRunId &&
    switched !== undefined &&
    !sameModel(thread.modelSelection, switched)
  ) {
    return null;
  }

  // Only continue a fallback chain when the thread is currently running on that switched model;
  // otherwise (e.g. user manually switched models later), match a rule for its current model.
  const continuingChain = switched !== undefined && sameModel(thread.modelSelection, switched);
  const rule = continuingChain
    ? rules.find((candidate) =>
        fallbackTargets(candidate).some((target) => sameModel(target, switched)),
      )
    : fallbackFor(thread.modelSelection, rules);
  if (rule === undefined) return null;

  const targets = fallbackTargets(rule);
  const startIndex = continuingChain
    ? targets.findLastIndex((candidate) => sameModel(candidate, switched)) + 1
    : 0;
  const target = targets
    .slice(startIndex)
    .filter(
      (candidate) =>
        !sameModel(candidate, thread.modelSelection) &&
        // Never cycle back to a model covered by this rule's own `from` pattern.
        !(
          continuingChain &&
          modelPatternMatches(rule.from, {
            instanceId: candidate.provider,
            model: candidate.model,
          })
        ),
    )
    .find((candidate) => {
      const provider = providers.find((entry) => entry.instanceId === candidate.provider);
      if (!isProviderUsableForFallback(provider, options.requireRegisteredProviders === true)) {
        return false;
      }
      return spentUsageWindow(provider, now, candidate.model) === undefined;
    });
  if (target === undefined) return null;

  const switchedTo: ModelSelection =
    target.options === undefined
      ? { instanceId: target.provider, model: target.model }
      : { instanceId: target.provider, model: target.model, options: target.options };
  const identity = `${thread.id}:${latestRunId}:fallback:${target.provider}:${target.model}`;
  return {
    record: {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-fallback-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: { runId: latestRunId, resetAt, switchedTo },
    },
    resume: {
      type: "message.dispatch",
      commandId: CommandId.make(`limit-fallback-resume:${identity}`),
      messageId: MessageId.make(`limit-fallback-resume:${identity}`),
      threadId: thread.id,
      text: "The model this thread ran on ran out of usage, so it now continues on another. Continue where you left off.",
      attachments: [],
      modelSelection: switchedTo,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    },
  };
}

import type { AtMentionModel, ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";

/**
 * How full a usage window must be before its model is left alone for now. The 5-hour allowance
 * gives out long before the weekly one, so it is held to a lower share.
 */
export interface UsageThresholds {
  /** The share of a window of a day or less that counts as spent. */
  readonly sessionPercent: number;
  /** The share of a longer window, the weekly one, that counts as spent. */
  readonly weeklyPercent: number;
}

export const DEFAULT_USAGE_THRESHOLDS: UsageThresholds = {
  sessionPercent: 75,
  weeklyPercent: 90,
};

/** A window of this many minutes or less is a session allowance, as the 5-hour one. */
const SESSION_MAX_MINUTES = 24 * 60;
/** Without a reset timestamp, a probe older than 24h is stale and does not lock out a model. */
const MAX_UNBOUNDED_WINDOW_AGE_MS = 24 * 60 * 60 * 1000;

function subProviderOf(slug: string, explicitSubProvider: string | undefined): string {
  if (explicitSubProvider !== undefined && explicitSubProvider.length > 0) {
    return explicitSubProvider;
  }
  const trimmed = slug.trim();
  if (trimmed.startsWith("[")) {
    const match = /^\[\s*"([^"]+)"/u.exec(trimmed);
    if (match?.[1] !== undefined) return match[1];
  }
  return slug.split(/[/\\]/u)[0] ?? "";
}

/**
 * The first window of the provider that makes `model` too spent to use now, or undefined when
 * every window that applies to it is under its threshold.
 */
export function spentUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model: string,
  thresholds: UsageThresholds = DEFAULT_USAGE_THRESHOLDS,
): ServerProviderUsageWindow | undefined {
  if (provider === undefined) return undefined;
  const usageLimits = provider.usageLimits;
  const windows = usageLimits?.windows ?? [];
  const lowerModel = model.toLowerCase();
  const matchedModel = provider.models.find(
    (entry) =>
      entry.slug.toLowerCase() === lowerModel ||
      entry.aliases?.some((alias) => alias.toLowerCase() === lowerModel),
  );
  const canonicalSlug = matchedModel?.slug ?? model;
  const lowerSlug = canonicalSlug.toLowerCase();
  const subProvider = subProviderOf(canonicalSlug, matchedModel?.subProvider).toLowerCase();
  const checkedAtMs = usageLimits?.checkedAt ? Date.parse(usageLimits.checkedAt) : NaN;

  const applies = (window: ServerProviderUsageWindow) =>
    (window.modelIds === undefined ||
      window.modelIds.some((id) => {
        const lowerId = id.toLowerCase();
        return lowerId === lowerModel || lowerId === lowerSlug;
      })) &&
    (window.providerIds === undefined ||
      window.providerIds.some((id) => id.toLowerCase() === subProvider));

  const live = (window: ServerProviderUsageWindow) => {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(resetMs)) return resetMs > now;
    if (
      Number.isFinite(checkedAtMs) &&
      now > 0 &&
      now - checkedAtMs > MAX_UNBOUNDED_WINDOW_AGE_MS
    ) {
      return false;
    }
    return true;
  };

  // `agy usage` meters Gemini and 3rd-party ("3p-") models in separate buckets.
  const samePool = (window: ServerProviderUsageWindow) => {
    if (provider.driver !== "antigravity") return true;
    const pool = window.id.toLowerCase().match(/^(gemini|3p)-/u)?.[1];
    if (pool === undefined) return true;
    const isGemini = lowerSlug.startsWith("gemini-") || lowerSlug.includes("/gemini-");
    return pool === "gemini" ? isGemini : !isGemini;
  };

  return windows.find((window) => {
    if (!applies(window) || !live(window) || !samePool(window)) return false;
    const isLongWindow =
      window.kind === "weekly" ||
      window.kind === "monthly" ||
      (window.windowDurationMins !== undefined && window.windowDurationMins > SESSION_MAX_MINUTES);
    const limit = isLongWindow ? thresholds.weeklyPercent : thresholds.sessionPercent;
    return window.usedPercent >= limit;
  });
}

/**
 * One role of a collaboration and the models it may run on, in the order they are preferred.
 * The first whose usage is under its threshold is used; a role whose every model is spent
 * still gets its first, as a thread started on it falls back when the model gives out.
 */
export interface RoleChoice {
  readonly role: string;
  readonly models: ReadonlyArray<AtMentionModel>;
}

/** A role with the model it is to run on now, and the reason when that is not its first choice. */
export interface ResolvedRole {
  readonly role: string;
  readonly model: AtMentionModel;
  /** Set when a model before the chosen one in the role's list is spent. */
  readonly skipped?: ReadonlyArray<{ readonly model: string; readonly reason: string }>;
}

/**
 * Picks the model each role runs on from the providers' usage. A model whose usage window has
 * passed its threshold is left for the next one in the role's list, so a collaboration starts
 * on a model with allowance left rather than stopping on its first turn.
 */
export function resolveRolesByUsage(
  roles: ReadonlyArray<RoleChoice>,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
): ReadonlyArray<ResolvedRole> {
  return roles.map((role) => {
    const spent = (model: AtMentionModel) =>
      spentUsageWindow(
        providers.find((provider) => provider.instanceId === model.provider),
        now,
        model.model,
      );
    const chosen = role.models.findIndex((model) => spent(model) === undefined);
    const index = chosen === -1 ? 0 : chosen;
    return {
      role: role.role,
      model: role.models[index]!,
      ...(chosen <= 0
        ? {}
        : {
            skipped: role.models.slice(0, chosen).map((model) => ({
              model: model.model,
              reason: `usage ${spent(model)!.usedPercent}% in ${spent(model)!.label}`,
            })),
          }),
    };
  });
}

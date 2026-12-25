import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  type AtMentionBudget,
  type AtMentionModel,
  type AtMentionSettings,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelections,
  type UsageLimitFallback,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

import type { ProviderInstanceEntry } from "../../providerInstances";

export type OptionalAtMentionModelKey =
  | "defaultLead"
  | "defaultCoordinator"
  | "defaultReviewer"
  | "complexWorker";

export const DEFAULT_AT_MENTION_BUDGET: AtMentionBudget = DEFAULT_SERVER_SETTINGS.atMention.budget;

/** Matches `AGENT_WORD` in `@t3tools/shared/atMention` so saved aliases can always be parsed. */
export const AT_MENTION_ALIAS_NAME_PATTERN = /^[\p{L}\p{M}\p{N}_.-]+$/u;

type DefaultModelCandidateEntry = Pick<
  ProviderInstanceEntry,
  "instanceId" | "enabled" | "isAvailable" | "models"
> & {
  readonly driverKind?: ProviderDriverKind | undefined;
};

type HiddenModelsByInstance = Readonly<
  Record<string, { readonly hiddenModels?: ReadonlyArray<string> } | undefined>
>;

/** Normalizes a model selection for `AtMentionModel`, rejecting empty slugs and omitting empty `options`. */
export function normalizeAtMentionModel(
  provider: ProviderInstanceId,
  model: string,
  options?: ProviderOptionSelections,
): AtMentionModel | null {
  const trimmedModel = model.trim();
  if (trimmedModel.length === 0) return null;
  return options && options.length > 0
    ? { provider, model: trimmedModel, options: [...options] }
    : { provider, model: trimmedModel };
}

export function sameAtMentionModel(
  left: Pick<AtMentionModel, "provider" | "model">,
  right: Pick<AtMentionModel, "provider" | "model">,
): boolean {
  return left.provider === right.provider && left.model === right.model;
}

/** Updates or clears an optional single-model role without leaving `undefined` keys behind. */
export function setAtMentionOptionalModel(
  settings: AtMentionSettings,
  key: OptionalAtMentionModelKey,
  value: AtMentionModel | undefined,
): AtMentionSettings {
  const { [key]: _removed, ...rest } = settings;
  return value === undefined ? rest : { ...rest, [key]: value };
}

export function appendAtMentionModel(
  list: ReadonlyArray<AtMentionModel>,
  model: AtMentionModel,
): ReadonlyArray<AtMentionModel> {
  return [...list, model];
}

export function updateAtMentionModelList(
  list: ReadonlyArray<AtMentionModel>,
  index: number,
  model: AtMentionModel,
): ReadonlyArray<AtMentionModel> {
  if (index < 0 || index >= list.length) return list;
  return list.map((item, idx) => (idx === index ? model : item));
}

export function removeAtMentionModel(
  list: ReadonlyArray<AtMentionModel>,
  index: number,
): ReadonlyArray<AtMentionModel> {
  if (index < 0 || index >= list.length) return list;
  return list.filter((_, idx) => idx !== index);
}

export function moveAtMentionModel(
  list: ReadonlyArray<AtMentionModel>,
  index: number,
  delta: -1 | 1,
): ReadonlyArray<AtMentionModel> {
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return list;
  const next = [...list];
  const [moved] = next.splice(index, 1);
  if (moved === undefined) return list;
  next.splice(target, 0, moved);
  return next;
}

export function addScarceModelPattern(
  list: ReadonlyArray<string>,
  rawPattern: string,
): ReadonlyArray<string> {
  const pattern = rawPattern.trim();
  if (pattern.length === 0 || list.includes(pattern)) return list;
  return [...list, pattern];
}

export function removeScarceModelPattern(
  list: ReadonlyArray<string>,
  index: number,
): ReadonlyArray<string> {
  if (index < 0 || index >= list.length) return list;
  return list.filter((_, idx) => idx !== index);
}

/** Removes matching patterns by value so mixed-environment edits do not drop the wrong index. */
export function removeScarceModelPatternByValue(
  list: ReadonlyArray<string>,
  pattern: string,
): ReadonlyArray<string> {
  if (!list.includes(pattern)) return list;
  return list.filter((item) => item !== pattern);
}

/** Normalizes an `@alias` name to lowercase and strips leading ASCII/full-width `@`, or returns null if invalid. */
export function normalizeAtMentionAliasName(rawName: string): string | null {
  const name = rawName
    .trim()
    .replace(/^[@＠]+/u, "")
    .trim()
    .toLowerCase();
  if (name.length === 0 || !AT_MENTION_ALIAS_NAME_PATTERN.test(name)) return null;
  return name;
}

export function setAtMentionAlias(
  aliases: Readonly<Record<string, string>>,
  rawName: string,
  rawTarget: string,
): Readonly<Record<string, string>> {
  const name = normalizeAtMentionAliasName(rawName);
  const target = rawTarget.trim();
  if (name === null || target.length === 0) return aliases;
  return { ...aliases, [name]: target };
}

export function removeAtMentionAlias(
  aliases: Readonly<Record<string, string>>,
  name: string,
): Readonly<Record<string, string>> {
  if (!Object.hasOwn(aliases, name)) return aliases;
  const { [name]: _removed, ...rest } = aliases;
  return rest;
}

function normalizeFallbackPatternKey(raw: string): string {
  const trimmed = raw.trim();
  const colon = trimmed.indexOf(":");
  if (colon < 0) return trimmed;
  return `${trimmed.slice(0, colon)}:${trimmed.slice(colon + 1).toLowerCase()}`;
}

export function hasDuplicateUsageLimitFallbackFrom(
  rules: ReadonlyArray<UsageLimitFallback>,
  rawFrom: string,
  excludeIndex?: number | undefined,
): boolean {
  const trimmed = rawFrom.trim();
  if (trimmed.length === 0) return false;
  const key = normalizeFallbackPatternKey(trimmed);
  return rules.some(
    (rule, idx) => idx !== excludeIndex && normalizeFallbackPatternKey(rule.from) === key,
  );
}

export function addUsageLimitFallback(
  rules: ReadonlyArray<UsageLimitFallback>,
  from: string,
  to: AtMentionModel,
): ReadonlyArray<UsageLimitFallback> {
  const trimmedFrom = from.trim();
  if (trimmedFrom.length === 0 || hasDuplicateUsageLimitFallbackFrom(rules, trimmedFrom)) {
    return rules;
  }
  return [...rules, { from: trimmedFrom, to }];
}

export function updateUsageLimitFallbackFrom(
  rules: ReadonlyArray<UsageLimitFallback>,
  index: number,
  rawFrom: string,
): ReadonlyArray<UsageLimitFallback> {
  const trimmed = rawFrom.trim();
  if (
    trimmed.length === 0 ||
    index < 0 ||
    index >= rules.length ||
    hasDuplicateUsageLimitFallbackFrom(rules, trimmed, index)
  ) {
    return rules;
  }
  return rules.map((rule, idx) => (idx === index ? { ...rule, from: trimmed } : rule));
}

export function updateUsageLimitFallbackTo(
  rules: ReadonlyArray<UsageLimitFallback>,
  index: number,
  to: AtMentionModel,
): ReadonlyArray<UsageLimitFallback> {
  if (index < 0 || index >= rules.length) return rules;
  return rules.map((rule, idx) => (idx === index ? { ...rule, to } : rule));
}

export function addUsageLimitFallbackThen(
  rules: ReadonlyArray<UsageLimitFallback>,
  ruleIndex: number,
  model: AtMentionModel,
): ReadonlyArray<UsageLimitFallback> {
  if (ruleIndex < 0 || ruleIndex >= rules.length) return rules;
  return rules.map((rule, idx) =>
    idx === ruleIndex
      ? {
          ...rule,
          // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
          then: [...(rule.then ?? []), model],
        }
      : rule,
  );
}

export function updateUsageLimitFallbackThen(
  rules: ReadonlyArray<UsageLimitFallback>,
  ruleIndex: number,
  thenIndex: number,
  model: AtMentionModel,
): ReadonlyArray<UsageLimitFallback> {
  if (ruleIndex < 0 || ruleIndex >= rules.length) return rules;
  return rules.map((rule, idx) => {
    if (idx !== ruleIndex || !rule.then || thenIndex < 0 || thenIndex >= rule.then.length) {
      return rule;
    }
    return {
      ...rule,
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
      then: rule.then.map((item, itemIdx) => (itemIdx === thenIndex ? model : item)),
    };
  });
}

/** Removes one item from `then`, omitting `then` completely when empty to satisfy `isMinLength(1)`. */
export function removeUsageLimitFallbackThen(
  rules: ReadonlyArray<UsageLimitFallback>,
  ruleIndex: number,
  thenIndex: number,
): ReadonlyArray<UsageLimitFallback> {
  if (ruleIndex < 0 || ruleIndex >= rules.length) return rules;
  return rules.map((rule, idx) => {
    if (idx !== ruleIndex || !rule.then || thenIndex < 0 || thenIndex >= rule.then.length) {
      return rule;
    }
    const nextThen = rule.then.filter((_, itemIdx) => itemIdx !== thenIndex);
    if (nextThen.length === 0) {
      const { then: _dropped, ...rest } = rule;
      return rest;
    }
    // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
    return { ...rule, then: nextThen };
  });
}

export function removeUsageLimitFallback(
  rules: ReadonlyArray<UsageLimitFallback>,
  index: number,
): ReadonlyArray<UsageLimitFallback> {
  if (index < 0 || index >= rules.length) return rules;
  return rules.filter((_, idx) => idx !== index);
}

export function moveUsageLimitFallback(
  rules: ReadonlyArray<UsageLimitFallback>,
  index: number,
  delta: -1 | 1,
): ReadonlyArray<UsageLimitFallback> {
  const target = index + delta;
  if (index < 0 || index >= rules.length || target < 0 || target >= rules.length) return rules;
  const next = [...rules];
  const [moved] = next.splice(index, 1);
  if (moved === undefined) return rules;
  next.splice(target, 0, moved);
  return next;
}

function isHiddenModel(
  entry: DefaultModelCandidateEntry,
  slug: string,
  isCustom: boolean | undefined,
  hiddenByInstance: HiddenModelsByInstance | null | undefined,
): boolean {
  if (isCustom) return false;
  const hidden = hiddenByInstance?.[entry.instanceId]?.hiddenModels;
  return hidden !== undefined && hidden.includes(slug);
}

function selectableModelsForEntry(
  entry: DefaultModelCandidateEntry,
  hiddenByInstance: HiddenModelsByInstance | null | undefined,
): ReadonlyArray<AtMentionModel> {
  if (!entry.enabled || !entry.isAvailable) return [];
  const filtered = entry.models.filter((model) => {
    const slug = model.slug.trim();
    if (slug.length === 0) return false;
    if (entry.driverKind === "antigravity" && slug === ANTIGRAVITY_DEFAULT_MODEL) return false;
    return !isHiddenModel(entry, slug, model.isCustom, hiddenByInstance);
  });
  const ordered = [
    ...filtered.filter((model) => model.isDefault && !model.isCustom),
    ...filtered.filter((model) => !model.isDefault && !model.isCustom),
    ...filtered.filter((model) => model.isCustom),
  ];
  return ordered.flatMap((model) => {
    const normalized = normalizeAtMentionModel(entry.instanceId, model.slug);
    return normalized ? [normalized] : [];
  });
}

/** Picks an enabled, available model when adding a new role or fallback item. */
export function defaultAtMentionModelFromEntries(
  entries: ReadonlyArray<DefaultModelCandidateEntry>,
  preferred?:
    | { readonly instanceId: ProviderInstanceId; readonly model: string }
    | null
    | undefined,
  hiddenByInstance?: HiddenModelsByInstance | null | undefined,
): AtMentionModel | null {
  if (preferred) {
    const preferredEntry = entries.find((entry) => entry.instanceId === preferred.instanceId);
    const normalizedPreferred = normalizeAtMentionModel(preferred.instanceId, preferred.model);
    if (
      preferredEntry &&
      preferredEntry.enabled &&
      preferredEntry.isAvailable &&
      normalizedPreferred
    ) {
      const isAntigravityDefault =
        preferredEntry.driverKind === "antigravity" &&
        normalizedPreferred.model === ANTIGRAVITY_DEFAULT_MODEL;
      const catalogModel = preferredEntry.models.find(
        (candidate) => candidate.slug === normalizedPreferred.model,
      );
      const hidden = isHiddenModel(
        preferredEntry,
        normalizedPreferred.model,
        catalogModel?.isCustom,
        hiddenByInstance,
      );
      if (!isAntigravityDefault && !hidden) {
        return normalizedPreferred;
      }
    }
  }
  for (const entry of entries) {
    const first = selectableModelsForEntry(entry, hiddenByInstance)[0];
    if (first) return first;
  }
  return null;
}

/** Picks the first enabled, available model not already in `existing`, falling back to the default model. */
export function nextAtMentionModelFromEntries(
  entries: ReadonlyArray<DefaultModelCandidateEntry>,
  existing: ReadonlyArray<Pick<AtMentionModel, "provider" | "model">>,
  preferred?:
    | { readonly instanceId: ProviderInstanceId; readonly model: string }
    | null
    | undefined,
  hiddenByInstance?: HiddenModelsByInstance | null | undefined,
): AtMentionModel | null {
  const defaultModel = defaultAtMentionModelFromEntries(entries, preferred, hiddenByInstance);
  if (defaultModel && !existing.some((candidate) => sameAtMentionModel(candidate, defaultModel))) {
    return defaultModel;
  }
  for (const entry of entries) {
    for (const candidate of selectableModelsForEntry(entry, hiddenByInstance)) {
      if (!existing.some((item) => sameAtMentionModel(item, candidate))) {
        return candidate;
      }
    }
  }
  return defaultModel;
}

/** Keeps row keys across external list updates so unchanged rows retain local state and focus. */
export function carryRowKeys<T, K>(
  currentItems: ReadonlyArray<T>,
  currentKeys: ReadonlyArray<K>,
  nextItems: ReadonlyArray<T>,
  freshKeys: (count: number) => ReadonlyArray<K>,
): ReadonlyArray<K> {
  const claimed = new Set<number>();
  const matches = nextItems.map((item) => {
    const index = currentItems.findIndex(
      (candidate, at) => !claimed.has(at) && Equal.equals(candidate, item),
    );
    if (index !== -1) claimed.add(index);
    return index;
  });
  const fresh = freshKeys(matches.filter((index) => index === -1).length);
  let used = 0;
  return matches.map((index) => (index === -1 ? fresh[used++]! : currentKeys[index]!));
}

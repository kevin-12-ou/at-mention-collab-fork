import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type AtMentionBudget,
  type AtMentionModel,
  type AtMentionSettings,
  type EnvironmentId,
  type ProviderInstanceId,
  type UsageLimitFallback,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import {
  readEnvironment,
  useEnvironmentProviders,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import type { ScopedSettingsTarget } from "./scopedSettings";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  DEFAULT_AT_MENTION_BUDGET,
  addScarceModelPattern,
  addUsageLimitFallback,
  addUsageLimitFallbackThen,
  appendAtMentionModel,
  carryRowKeys,
  defaultAtMentionModelFromEntries,
  hasDuplicateUsageLimitFallbackFrom,
  moveAtMentionModel,
  moveUsageLimitFallback,
  nextAtMentionModelFromEntries,
  normalizeAtMentionAliasName,
  normalizeAtMentionModel,
  removeAtMentionAlias,
  removeAtMentionModel,
  removeScarceModelPattern,
  removeScarceModelPatternByValue,
  removeUsageLimitFallback,
  removeUsageLimitFallbackThen,
  setAtMentionAlias,
  setAtMentionOptionalModel,
  updateAtMentionModelList,
  updateUsageLimitFallbackFrom,
  updateUsageLimitFallbackThen,
  updateUsageLimitFallbackTo,
  type OptionalAtMentionModelKey,
} from "./atMentionSettings.logic";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

const atMentionWriteQueues = new Map<EnvironmentId, Promise<AtMentionSettings | null>>();

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function buildSafeOccurrenceKeys(items: ReadonlyArray<string>): ReadonlyArray<string> {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const seen = (counts.get(item) ?? 0) + 1;
    counts.set(item, seen);
    return `${item}\u0000${seen}`;
  });
}

/** Keeps monotonic numeric React keys across edits, reorders, deletions, and external updates. */
function useStableListKeys<T>(items: ReadonlyArray<T>) {
  const [state, setState] = useState<{
    readonly items: ReadonlyArray<T>;
    readonly keys: ReadonlyArray<number>;
    readonly nextId: number;
    readonly pending: {
      readonly items: ReadonlyArray<T>;
      readonly keys: ReadonlyArray<number>;
    } | null;
  }>(() => ({
    items,
    keys: items.map((_, index) => index),
    nextId: items.length,
    pending: null,
  }));

  let current = state;
  if (!Equal.equals(state.items, items)) {
    if (state.pending && Equal.equals(state.pending.items, items)) {
      current = {
        items,
        keys: state.pending.keys,
        nextId: state.nextId,
        pending: null,
      };
    } else {
      const nextKeys = carryRowKeys(state.items, state.keys, items, (count) =>
        Array.from({ length: count }, (_, idx) => state.nextId + idx),
      );
      const nextId = nextKeys.reduce((max, key) => Math.max(max, key + 1), state.nextId);
      current = { items, keys: [...nextKeys], nextId, pending: null };
    }
    setState(current);
  }

  return {
    keys: current.keys,
    onReplace: (nextItems: ReadonlyArray<T>) => {
      setState((prev) => ({
        ...prev,
        pending: { items: nextItems, keys: prev.keys },
      }));
    },
    onAppend: (nextItems: ReadonlyArray<T>) => {
      setState((prev) => ({
        ...prev,
        nextId: prev.nextId + 1,
        pending: { items: nextItems, keys: [...prev.keys, prev.nextId] },
      }));
    },
    onRemove: (index: number, nextItems: ReadonlyArray<T>) => {
      setState((prev) => ({
        ...prev,
        pending: { items: nextItems, keys: prev.keys.filter((_, idx) => idx !== index) },
      }));
    },
    onMove: (index: number, delta: -1 | 1, nextItems: ReadonlyArray<T>) => {
      const target = index + delta;
      setState((prev) => {
        if (index < 0 || index >= prev.keys.length || target < 0 || target >= prev.keys.length) {
          return prev;
        }
        const nextKeys = [...prev.keys];
        const [moved] = nextKeys.splice(index, 1);
        if (moved === undefined) return prev;
        nextKeys.splice(target, 0, moved);
        return { ...prev, pending: { items: nextItems, keys: nextKeys } };
      });
    },
    onReset: (nextItems: ReadonlyArray<T>) => {
      setState((prev) => ({
        ...prev,
        nextId: prev.nextId + nextItems.length,
        pending: {
          items: nextItems,
          keys: nextItems.map((_, idx) => prev.nextId + idx),
        },
      }));
    },
  };
}

function isAtMentionFieldMixed<K extends keyof AtMentionSettings>(
  targets: readonly ScopedSettingsTarget[],
  field: K,
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some(
      (candidate) =>
        !Equal.equals(first.settings.atMention[field], candidate.settings.atMention[field]),
    )
  );
}

function isAtMentionBudgetFieldMixed<K extends keyof AtMentionBudget>(
  targets: readonly ScopedSettingsTarget[],
  field: K,
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some(
      (candidate) =>
        !Equal.equals(
          first.settings.atMention.budget[field],
          candidate.settings.atMention.budget[field],
        ),
    )
  );
}

function getAtMentionModelStatusNote(
  value: AtMentionModel | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (!value) return null;
  const entry = entries.find((candidate) => candidate.instanceId === value.provider);
  if (!entry) return gt`This provider is not available on this environment.`;
  if (!entry.enabled) return gt`${{ provider: entry.displayName }} is turned off.`;
  if (!entry.isAvailable) return gt`${{ provider: entry.displayName }} is unavailable.`;
  return modelDisabledReason(value.provider, value.model);
}

function useAtMentionPickerContext() {
  const { target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const fallbackModel = defaultAtMentionModelFromEntries(
    entries,
    settings.defaultModelSelection,
    settings.providerModelPreferences,
  );
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);

  return {
    environmentId: representative?.environmentId ?? null,
    hasServerTargets: connectedEnvironments.length > 0,
    targets,
    settings,
    providers,
    entries,
    fallbackModel,
    modelDisabledReason,
  };
}

/** Updates `atMention` per environment when selected environments diverge so unrelated fields stay intact. */
function useAtMentionFieldUpdater(
  atMention: AtMentionSettings,
  targets: readonly ScopedSettingsTarget[],
  mixedAtMention: boolean,
) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  return (
    updater: (current: AtMentionSettings) => AtMentionSettings,
    options?: { readonly onFailed?: () => void },
  ) => {
    if (targets.length <= 1 || !mixedAtMention) {
      updateSettings({ atMention: updater(atMention) }, options);
      return;
    }
    const environmentTargets = [
      ...new Map(targets.map((item) => [item.environmentId, item])).values(),
    ];
    void Promise.all(
      environmentTargets.map(async (item) => {
        const previousPromise =
          atMentionWriteQueues.get(item.environmentId) ?? Promise.resolve(null);
        let outcome: {
          readonly ok: boolean;
          readonly unsupported?: boolean;
          readonly label: string;
        } = {
          ok: false,
          label: item.label,
        };
        const nextPromise = previousPromise.then(async (queuedSettings) => {
          const current =
            queuedSettings ??
            readEnvironment(item.environmentId)?.serverConfig?.settings.atMention ??
            item.settings.atMention;
          if (!readEnvironmentScope(item.environmentId, AuthSettingsWriteScope)) {
            return queuedSettings;
          }
          const next = updater(current);
          try {
            const result = await persistServer({
              environmentId: item.environmentId,
              input: { patch: { atMention: next } },
            });
            if (result._tag !== "Success") {
              return queuedSettings;
            }
            const saved = result.value.atMention;
            if (!Equal.equals(next, current) && Equal.equals(saved, current)) {
              outcome = { ok: false, unsupported: true, label: item.label };
              return queuedSettings;
            }
            outcome = { ok: true, label: item.label };
            return saved;
          } catch {
            return queuedSettings;
          }
        });
        const settled = nextPromise.finally(() => {
          if (atMentionWriteQueues.get(item.environmentId) === settled) {
            atMentionWriteQueues.delete(item.environmentId);
          }
        });
        atMentionWriteQueues.set(item.environmentId, settled);
        await settled;
        return outcome;
      }),
    ).then((results) => {
      const failed = results.filter((entry) => !entry.ok);
      if (failed.length === 0) return;
      options?.onFailed?.();
      const hasUnsupported = failed.some((entry) => entry.unsupported);
      const failedLabels = failed.map((entry) => entry.label).join(", ");
      toastManager.add({
        type: "error",
        title:
          failed.length < environmentTargets.length
            ? gt`Setting saved on some environments`
            : gt`Setting not saved`,
        description: hasUnsupported
          ? gt`Could not save on ${{ environments: failedLabels }}. Update T3 Code on environments that do not support this setting.`
          : gt`Could not save on ${{ environments: failedLabels }}.`,
      });
    });
  };
}

function AtMentionModelPickerControls({
  value,
  mixed = false,
  ariaLabel,
  hasServerTargets,
  entries,
  environmentId,
  providers,
  settings,
  fallbackModel,
  modelDisabledReason,
  showInlineStatus = false,
  onChange,
  onClear,
}: {
  value: AtMentionModel | undefined;
  mixed?: boolean;
  ariaLabel: string;
  hasServerTargets: boolean;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  environmentId: ReturnType<typeof useAtMentionPickerContext>["environmentId"];
  providers: ReturnType<typeof useAtMentionPickerContext>["providers"];
  settings: UnifiedSettings;
  fallbackModel: AtMentionModel | null;
  modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  showInlineStatus?: boolean;
  onChange: (next: AtMentionModel) => void;
  onClear?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const active = value ?? fallbackModel;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    active?.provider,
    active?.model,
  );
  const activeEntry = active
    ? entries.find((entry) => entry.instanceId === active.provider)
    : undefined;
  const statusNote =
    mixed || !hasServerTargets
      ? null
      : getAtMentionModelStatusNote(value, entries, modelDisabledReason, gt);
  const canEditTraits =
    value !== undefined &&
    !mixed &&
    activeEntry !== undefined &&
    activeEntry.enabled &&
    activeEntry.isAvailable &&
    statusNote === null;

  if (!hasServerTargets && value === undefined) {
    return (
      <span className="text-sm text-muted-foreground">
        {gt`Connect an environment to choose a model.`}
      </span>
    );
  }

  if (!active) {
    return <span className="text-sm text-muted-foreground">{gt`No providers available`}</span>;
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={active.provider}
        model={active.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptions}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={ariaLabel}
        getModelDisabledReason={modelDisabledReason}
        {...(environmentId
          ? {
              onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                void navigate({
                  to: "/settings/providers",
                  search: { environmentId, instanceId },
                });
              },
            }
          : {})}
        {...(mixed
          ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
          : value === undefined
            ? { triggerLabel: gt`Not set` }
            : {})}
        onInstanceModelChange={(instanceId, model) => {
          const reason = modelDisabledReason(instanceId, model);
          if (reason) {
            toastManager.add({
              type: "error",
              title: gt`Model not saved`,
              description: reason,
            });
            return;
          }
          if (!mixed && value && value.provider === instanceId && value.model === model) {
            onChange(value);
            return;
          }
          const normalized = normalizeAtMentionModel(instanceId, model);
          if (normalized) onChange(normalized);
        }}
      />
      {canEditTraits ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          instanceId={value.provider}
          models={activeEntry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) => {
            const next = normalizeAtMentionModel(value.provider, value.model, options);
            if (next) onChange(next);
          }}
        />
      ) : null}
      {(value !== undefined || mixed) && onClear ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={onClear}
          aria-label={gt`Clear ${{ role: ariaLabel }}`}
        >
          <XIcon className="size-3.5" />
        </Button>
      ) : null}
      {showInlineStatus && statusNote ? (
        <span className="text-xs text-muted-foreground">{statusNote}</span>
      ) : null}
    </div>
  );
}

function AtMentionModelListEditor({
  models,
  getItemAriaLabel,
  addLabel,
  emptyLabel,
  hasServerTargets,
  entries,
  environmentId,
  providers,
  settings,
  fallbackModel,
  modelDisabledReason,
  onChange,
}: {
  models: ReadonlyArray<AtMentionModel>;
  getItemAriaLabel: (number: number) => string;
  addLabel: string;
  emptyLabel: string;
  hasServerTargets: boolean;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  environmentId: ReturnType<typeof useAtMentionPickerContext>["environmentId"];
  providers: ReturnType<typeof useAtMentionPickerContext>["providers"];
  settings: UnifiedSettings;
  fallbackModel: AtMentionModel | null;
  modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  onChange: (next: ReadonlyArray<AtMentionModel>) => void;
}) {
  const gt = useGT();
  const rowKeys = useStableListKeys(models);
  const nextModelToAdd = nextAtMentionModelFromEntries(
    entries,
    models,
    settings.defaultModelSelection,
    settings.providerModelPreferences,
  );

  return (
    <div className="mt-2 mb-2 space-y-2">
      {models.length === 0 ? (
        <p className="text-xs text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div className="space-y-1.5">
          {models.map((item, index) => {
            const itemLabel = getItemAriaLabel(index + 1);
            return (
              <div
                key={rowKeys.keys[index]}
                role="group"
                aria-label={itemLabel}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span aria-hidden="true" className="w-5 font-mono text-xs text-muted-foreground">
                    {index + 1}.
                  </span>
                  <AtMentionModelPickerControls
                    value={item}
                    ariaLabel={itemLabel}
                    hasServerTargets={hasServerTargets}
                    entries={entries}
                    environmentId={environmentId}
                    providers={providers}
                    settings={settings}
                    fallbackModel={fallbackModel}
                    modelDisabledReason={modelDisabledReason}
                    showInlineStatus
                    onChange={(next) => {
                      const updated = updateAtMentionModelList(models, index, next);
                      rowKeys.onReplace(updated);
                      onChange(updated);
                    }}
                  />
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === 0}
                    aria-label={gt`Move ${{ item: itemLabel }} up`}
                    onClick={() => {
                      const moved = moveAtMentionModel(models, index, -1);
                      rowKeys.onMove(index, -1, moved);
                      onChange(moved);
                    }}
                  >
                    <ArrowUpIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === models.length - 1}
                    aria-label={gt`Move ${{ item: itemLabel }} down`}
                    onClick={() => {
                      const moved = moveAtMentionModel(models, index, 1);
                      rowKeys.onMove(index, 1, moved);
                      onChange(moved);
                    }}
                  >
                    <ArrowDownIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove ${{ item: itemLabel }}`}
                    onClick={() => {
                      const removed = removeAtMentionModel(models, index);
                      rowKeys.onRemove(index, removed);
                      onChange(removed);
                    }}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Button
        size="xs"
        variant="outline"
        disabled={nextModelToAdd === null}
        onClick={() => {
          if (!nextModelToAdd) return;
          const appended = appendAtMentionModel(models, nextModelToAdd);
          rowKeys.onAppend(appended);
          onChange(appended);
        }}
      >
        <PlusIcon className="size-3.5" />
        {addLabel}
      </Button>
    </div>
  );
}

function UsageLimitFallbackRuleItem({
  rule,
  index,
  total,
  hasDuplicateFrom,
  hasServerTargets,
  entries,
  environmentId,
  providers,
  settings,
  fallbackModel,
  modelDisabledReason,
  onFromCommit,
  onToChange,
  onAddThen,
  onThenChange,
  onThenRemove,
  onMove,
  onRemove,
}: {
  rule: UsageLimitFallback;
  index: number;
  total: number;
  hasDuplicateFrom: (rawFrom: string) => boolean;
  hasServerTargets: boolean;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  environmentId: ReturnType<typeof useAtMentionPickerContext>["environmentId"];
  providers: ReturnType<typeof useAtMentionPickerContext>["providers"];
  settings: UnifiedSettings;
  fallbackModel: AtMentionModel | null;
  modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  onFromCommit: (nextFrom: string, onFailed: () => void) => void;
  onToChange: (nextTo: AtMentionModel) => void;
  onAddThen: (model: AtMentionModel) => void;
  onThenChange: (thenIndex: number, nextModel: AtMentionModel) => void;
  onThenRemove: (thenIndex: number) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [fromDraft, setFromDraft] = useState(rule.from);
  const [syncedFrom, setSyncedFrom] = useState(rule.from);
  if (syncedFrom !== rule.from) {
    setSyncedFrom(rule.from);
    setFromDraft(rule.from);
  }
  const thenList = rule.then ?? [];
  const thenKeys = useStableListKeys(thenList);
  const nextBackupModel = nextAtMentionModelFromEntries(
    entries,
    [rule.to, ...thenList],
    settings.defaultModelSelection,
    settings.providerModelPreferences,
  );
  const ruleNumber = index + 1;
  const fromDuplicate = fromDraft.trim() !== rule.from && hasDuplicateFrom(fromDraft);

  const commitFrom = () => {
    const trimmed = fromDraft.trim();
    if (trimmed.length === 0 || hasDuplicateFrom(trimmed)) {
      setFromDraft(rule.from);
      return;
    }
    setFromDraft(trimmed);
    if (trimmed !== rule.from) {
      onFromCommit(trimmed, () => setFromDraft(rule.from));
    }
  };

  return (
    <div
      role="group"
      aria-label={gt`Fallback rule ${{ number: ruleNumber }}`}
      className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {gt({ context: "fallback rule condition" })`When`}
          </span>
          <Input
            size="sm"
            font="mono"
            className="w-48 sm:w-56"
            value={fromDraft}
            aria-invalid={fromDuplicate || undefined}
            placeholder="antigravity:claude-*"
            aria-label={gt`Fallback rule ${{ number: ruleNumber }} source pattern`}
            onChange={(event) => setFromDraft(event.target.value)}
            onBlur={commitFrom}
            onKeyDown={(event) => {
              if (isImeComposing(event)) {
                if (event.key === "Escape") event.stopPropagation();
                return;
              }
              if (event.key === "Escape" && fromDraft !== rule.from) {
                event.preventDefault();
                event.stopPropagation();
                setFromDraft(rule.from);
                return;
              }
              if (event.key === "Enter") {
                commitFrom();
              }
            }}
          />
          <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">
            →
          </span>
          <AtMentionModelPickerControls
            value={rule.to}
            ariaLabel={gt`Fallback rule ${{ number: ruleNumber }} primary model`}
            hasServerTargets={hasServerTargets}
            entries={entries}
            environmentId={environmentId}
            providers={providers}
            settings={settings}
            fallbackModel={fallbackModel}
            modelDisabledReason={modelDisabledReason}
            showInlineStatus
            onChange={onToChange}
          />
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={index === 0}
            aria-label={gt`Move fallback rule ${{ number: ruleNumber }} up`}
            onClick={() => onMove(-1)}
          >
            <ArrowUpIcon className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={index === total - 1}
            aria-label={gt`Move fallback rule ${{ number: ruleNumber }} down`}
            onClick={() => onMove(1)}
          >
            <ArrowDownIcon className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Remove fallback rule ${{ number: ruleNumber }}`}
            onClick={onRemove}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      </div>

      {fromDuplicate ? (
        <p className="text-xs text-destructive-foreground">
          {gt`Another fallback rule already uses this pattern.`}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-border/40 pt-2">
        <span className="text-xs text-muted-foreground">
          {gt({ context: "fallback chain next model" })`Then`}
        </span>
        {thenList.map((backup, thenIndex) => (
          <div key={thenKeys.keys[thenIndex]} className="flex flex-wrap items-center gap-1">
            {thenIndex > 0 ? (
              <span aria-hidden="true" className="text-xs text-muted-foreground">
                →
              </span>
            ) : null}
            <AtMentionModelPickerControls
              value={backup}
              ariaLabel={gt`Backup fallback model ${{ number: thenIndex + 1 }}`}
              hasServerTargets={hasServerTargets}
              entries={entries}
              environmentId={environmentId}
              providers={providers}
              settings={settings}
              fallbackModel={fallbackModel}
              modelDisabledReason={modelDisabledReason}
              showInlineStatus
              onChange={(next) => {
                const updatedThen = thenList.map((item, idx) => (idx === thenIndex ? next : item));
                thenKeys.onReplace(updatedThen);
                onThenChange(thenIndex, next);
              }}
              onClear={() => {
                const nextThen = thenList.filter((_, idx) => idx !== thenIndex);
                thenKeys.onRemove(thenIndex, nextThen);
                onThenRemove(thenIndex);
              }}
            />
          </div>
        ))}
        <Button
          size="xs"
          variant="ghost"
          disabled={nextBackupModel === null}
          onClick={() => {
            if (!nextBackupModel) return;
            thenKeys.onAppend([...thenList, nextBackupModel]);
            onAddThen(nextBackupModel);
          }}
        >
          <PlusIcon className="size-3" />
          {gt`Add backup`}
        </Button>
      </div>
    </div>
  );
}

function BudgetNumberField({
  label,
  ariaLabel,
  value,
  mixed,
  min,
  max,
  widthClassName,
  onCommit,
}: {
  label: string;
  ariaLabel: string;
  value: number;
  mixed: boolean;
  min: number;
  max: number;
  widthClassName: string;
  onCommit: (next: number) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<number | null>(mixed ? null : value);
  const [synced, setSynced] = useState({ value, mixed });
  const [edited, setEdited] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const editedRef = useRef(false);
  const committedInBlurRef = useRef(false);

  if (synced.value !== value || synced.mixed !== mixed) {
    setSynced({ value, mixed });
    setDraft(mixed ? null : value);
    setEdited(false);
  }

  return (
    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span>{label}</span>
      <div className={widthClassName}>
        <NumberField
          key={resetKey}
          value={draft}
          min={min}
          max={max}
          step={1}
          format={NO_GROUPING}
          size="sm"
          onValueChange={(next) => {
            committedInBlurRef.current = false;
            editedRef.current = true;
            setEdited(true);
            setDraft(next);
          }}
          onValueCommitted={(next) => {
            committedInBlurRef.current = true;
            editedRef.current = false;
            setEdited(false);
            if (next === null || !Number.isInteger(next)) {
              setDraft(mixed ? null : value);
              setResetKey((current) => current + 1);
              return;
            }
            const clamped = Math.min(max, Math.max(min, next));
            setDraft(clamped);
            if (!mixed && clamped === value) return;
            onCommit(clamped);
          }}
        >
          <NumberFieldGroup>
            <NumberFieldInput
              aria-label={ariaLabel}
              placeholder={
                mixed ? gt({ context: "values differ across targets" })`Mixed` : undefined
              }
              onFocus={() => {
                editedRef.current = false;
                committedInBlurRef.current = false;
              }}
              onChange={() => {
                committedInBlurRef.current = false;
                editedRef.current = true;
                setEdited(true);
              }}
              onBlur={() => {
                const wasEdited = editedRef.current;
                // Base UI's mergeProps runs elementProps.onBlur before its own onBlur/onValueCommitted.
                queueMicrotask(() => {
                  const committed = committedInBlurRef.current;
                  committedInBlurRef.current = false;
                  if (!committed && wasEdited) {
                    editedRef.current = false;
                    setEdited(false);
                    setDraft(mixed ? null : value);
                    setResetKey((current) => current + 1);
                  }
                });
              }}
              onKeyDown={(event) => {
                if (isImeComposing(event)) {
                  if (event.key === "Escape") event.stopPropagation();
                  return;
                }
                if (
                  event.key === "Escape" &&
                  (edited || editedRef.current || draft !== (mixed ? null : value))
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  editedRef.current = false;
                  committedInBlurRef.current = false;
                  setEdited(false);
                  setDraft(mixed ? null : value);
                  setResetKey((current) => current + 1);
                  return;
                }
                commitNumberFieldOnEnter(event);
              }}
            />
          </NumberFieldGroup>
        </NumberField>
      </div>
    </label>
  );
}

/** Mounted inside the Usage limits section of Threads settings. */
export function UsageLimitFallbacksRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["usageLimitFallbacks"]);
  const {
    environmentId,
    hasServerTargets,
    settings,
    providers,
    entries,
    fallbackModel,
    modelDisabledReason,
  } = useAtMentionPickerContext();
  const rules = settings.usageLimitFallbacks;
  const ruleKeys = useStableListKeys(rules);
  const [newFrom, setNewFrom] = useState("");
  const isDuplicateNewFrom = hasDuplicateUsageLimitFallbackFrom(rules, newFrom);
  const canAddRule = newFrom.trim().length > 0 && !isDuplicateNewFrom && fallbackModel !== null;

  const saveRules = (
    next: ReadonlyArray<UsageLimitFallback>,
    options?: { readonly onFailed?: () => void },
  ) => {
    updateSettings({ usageLimitFallbacks: next }, options);
  };

  const handleAddRule = () => {
    if (!canAddRule || !fallbackModel) return;
    const next = addUsageLimitFallback(rules, newFrom, fallbackModel);
    if (next === rules) return;
    ruleKeys.onAppend(next);
    saveRules(next);
    setNewFrom("");
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["usageLimitFallbacks"]}
      mixed={mixed}
      {...setting("usage-limit-fallbacks")}
      description={gt`Switch a thread or @@ collaboration to the next available model when usage runs out or exceeds threshold. Match a provider id or provider:modelGlob (for example, antigravity:claude-*).`}
      status={
        mixed
          ? gt`Rules differ across selected environments. Select one environment to edit separately, or make a change to apply to all.`
          : null
      }
      resetAction={
        mixed || rules.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Clear usage limit fallback rules`}
            onClick={() => {
              ruleKeys.onReset([]);
              saveRules([]);
            }}
          />
        ) : null
      }
    >
      <div className="mt-2 mb-2 space-y-2">
        {rules.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt`No fallback rules configured. Threads wait for quota reset when a model runs out.`}
          </p>
        ) : (
          rules.map((rule, index) => (
            <UsageLimitFallbackRuleItem
              key={ruleKeys.keys[index]}
              rule={rule}
              index={index}
              total={rules.length}
              hasDuplicateFrom={(rawFrom) =>
                hasDuplicateUsageLimitFallbackFrom(rules, rawFrom, index)
              }
              hasServerTargets={hasServerTargets}
              entries={entries}
              environmentId={environmentId}
              providers={providers}
              settings={settings}
              fallbackModel={fallbackModel}
              modelDisabledReason={modelDisabledReason}
              onFromCommit={(nextFrom, onFailed) => {
                const updated = updateUsageLimitFallbackFrom(rules, index, nextFrom);
                if (updated === rules) {
                  onFailed();
                  return;
                }
                ruleKeys.onReplace(updated);
                saveRules(updated, { onFailed });
              }}
              onToChange={(nextTo) => {
                const updated = updateUsageLimitFallbackTo(rules, index, nextTo);
                ruleKeys.onReplace(updated);
                saveRules(updated);
              }}
              onAddThen={(model) => {
                const updated = addUsageLimitFallbackThen(rules, index, model);
                ruleKeys.onReplace(updated);
                saveRules(updated);
              }}
              onThenChange={(thenIndex, nextModel) => {
                const updated = updateUsageLimitFallbackThen(rules, index, thenIndex, nextModel);
                ruleKeys.onReplace(updated);
                saveRules(updated);
              }}
              onThenRemove={(thenIndex) => {
                const updated = removeUsageLimitFallbackThen(rules, index, thenIndex);
                ruleKeys.onReplace(updated);
                saveRules(updated);
              }}
              onMove={(delta) => {
                const moved = moveUsageLimitFallback(rules, index, delta);
                ruleKeys.onMove(index, delta, moved);
                saveRules(moved);
              }}
              onRemove={() => {
                const removed = removeUsageLimitFallback(rules, index);
                ruleKeys.onRemove(index, removed);
                saveRules(removed);
              }}
            />
          ))
        )}

        <div className="space-y-1 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              font="mono"
              className="w-52 sm:w-64"
              value={newFrom}
              aria-invalid={isDuplicateNewFrom || undefined}
              placeholder="antigravity:claude-*"
              aria-label={gt`New fallback source pattern`}
              onChange={(event) => setNewFrom(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Enter" && canAddRule) {
                  handleAddRule();
                }
              }}
            />
            <Button size="xs" variant="outline" disabled={!canAddRule} onClick={handleAddRule}>
              <PlusIcon className="size-3.5" />
              {gt`Add fallback rule`}
            </Button>
          </div>
          {isDuplicateNewFrom ? (
            <p className="text-xs text-destructive-foreground">
              {gt`A fallback rule already exists for this pattern.`}
            </p>
          ) : null}
        </div>
      </div>
    </SettingsRow>
  );
}

/** Mounted in Threads settings to configure `@` fan-out and `@@` multi-agent collaborations. */
export function AtMentionSettingsSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const mixedAtMention = useScopedSettingsMixed(["atMention"]);
  const {
    environmentId,
    hasServerTargets,
    targets,
    settings,
    providers,
    entries,
    fallbackModel,
    modelDisabledReason,
  } = useAtMentionPickerContext();
  const atMention = settings.atMention;
  const updateAtMention = useAtMentionFieldUpdater(atMention, targets, mixedAtMention);

  const [scarceDraft, setScarceDraft] = useState("");
  const [aliasNameDraft, setAliasNameDraft] = useState("");
  const [aliasTargetDraft, setAliasTargetDraft] = useState("");

  const mixedEnabled = isAtMentionFieldMixed(targets, "enabled");
  const mixedDefaultLead = isAtMentionFieldMixed(targets, "defaultLead");
  const mixedDefaultCoordinator = isAtMentionFieldMixed(targets, "defaultCoordinator");
  const mixedDefaultWorkers = isAtMentionFieldMixed(targets, "defaultWorkers");
  const mixedComplexWorker = isAtMentionFieldMixed(targets, "complexWorker");
  const mixedDefaultReviewer = isAtMentionFieldMixed(targets, "defaultReviewer");
  const mixedReviewerCandidates = isAtMentionFieldMixed(targets, "reviewerCandidates");
  const mixedBudget = isAtMentionFieldMixed(targets, "budget");
  const mixedMaxWorkers = isAtMentionBudgetFieldMixed(targets, "maxWorkers");
  const mixedMaxReviewRounds = isAtMentionBudgetFieldMixed(targets, "maxReviewRounds");
  const mixedMaxWallClockMinutes = isAtMentionBudgetFieldMixed(targets, "maxWallClockMinutes");
  const mixedScarceModels = isAtMentionFieldMixed(targets, "scarceModels");
  const mixedAliases = isAtMentionFieldMixed(targets, "aliases");

  const setOptionalRole = (key: OptionalAtMentionModelKey, next: AtMentionModel | undefined) => {
    updateAtMention((current) => setAtMentionOptionalModel(current, key, next));
  };

  const budget = atMention.budget;
  const isBudgetCustom = !Equal.equals(budget, DEFAULT_AT_MENTION_BUDGET);
  const aliasEntries = Object.entries(atMention.aliases);
  const scarceKeys = buildSafeOccurrenceKeys(atMention.scarceModels);
  const normalizedAliasName = normalizeAtMentionAliasName(aliasNameDraft);
  const isAliasNameInvalid = aliasNameDraft.trim().length > 0 && normalizedAliasName === null;
  const canAddAlias = normalizedAliasName !== null && aliasTargetDraft.trim().length > 0;
  const canAddScarce =
    scarceDraft.trim().length > 0 && !atMention.scarceModels.includes(scarceDraft.trim());

  const mixedListNotice = gt`Values differ across selected environments. Select one environment to edit separately, or make a change to apply to all.`;
  const roleStatus = (model: AtMentionModel | undefined, mixed: boolean) =>
    mixed
      ? gt`Defaults differ across selected environments. Select one environment or choose a shared model to edit effort.`
      : hasServerTargets
        ? getAtMentionModelStatusNote(model, entries, modelDisabledReason, gt)
        : null;

  const handleAddScarce = () => {
    if (!canAddScarce) return;
    const raw = scarceDraft;
    updateAtMention((current) => ({
      ...current,
      scarceModels: addScarceModelPattern(current.scarceModels, raw),
    }));
    setScarceDraft("");
  };

  const handleAddAlias = () => {
    if (!canAddAlias) return;
    const rawName = aliasNameDraft;
    const rawTarget = aliasTargetDraft;
    updateAtMention((current) => ({
      ...current,
      aliases: setAtMentionAlias(current.aliases, rawName, rawTarget),
    }));
    setAliasNameDraft("");
    setAliasTargetDraft("");
  };

  return (
    <SettingsSection id="at-mention" title={gt`Multi-agent (@ / @@)`}>
      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="enabled"
        mixed={mixedEnabled}
        {...setting("at-mention-enabled")}
        description={gt`Parse leading @ mentions as parallel threads and @@ as a planned multi-agent collaboration. Turn off to treat leading @ and @@ as plain text.`}
        resetAction={
          mixedEnabled || atMention.enabled !== DEFAULT_SERVER_SETTINGS.atMention.enabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset @ and @@ mentions to default`}
              onClick={() =>
                updateAtMention((current) => ({
                  ...current,
                  enabled: DEFAULT_SERVER_SETTINGS.atMention.enabled,
                }))
              }
            />
          ) : null
        }
        control={
          <Switch
            mixed={mixedEnabled}
            checked={mixedEnabled ? false : atMention.enabled}
            onCheckedChange={(checked) =>
              updateAtMention((current) => ({ ...current, enabled: Boolean(checked) }))
            }
            aria-label={gt`Enable @ and @@ mentions`}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="defaultLead"
        mixed={mixedDefaultLead}
        {...setting("at-mention-roles")}
        description={gt`Runs triage, asks clarifying questions, writes the plan, and delegates work.`}
        status={roleStatus(atMention.defaultLead, mixedDefaultLead)}
        control={
          <AtMentionModelPickerControls
            value={atMention.defaultLead}
            mixed={mixedDefaultLead}
            ariaLabel={gt`Lead model`}
            hasServerTargets={hasServerTargets}
            entries={entries}
            environmentId={environmentId}
            providers={providers}
            settings={settings}
            fallbackModel={fallbackModel}
            modelDisabledReason={modelDisabledReason}
            onChange={(next) => setOptionalRole("defaultLead", next)}
            onClear={() => setOptionalRole("defaultLead", undefined)}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="defaultCoordinator"
        mixed={mixedDefaultCoordinator}
        title={gt`Coordinator model`}
        description={gt`Takes over execution after a scarce lead writes the plan and the user approves it.`}
        status={roleStatus(atMention.defaultCoordinator, mixedDefaultCoordinator)}
        control={
          <AtMentionModelPickerControls
            value={atMention.defaultCoordinator}
            mixed={mixedDefaultCoordinator}
            ariaLabel={gt`Coordinator model`}
            hasServerTargets={hasServerTargets}
            entries={entries}
            environmentId={environmentId}
            providers={providers}
            settings={settings}
            fallbackModel={fallbackModel}
            modelDisabledReason={modelDisabledReason}
            onChange={(next) => setOptionalRole("defaultCoordinator", next)}
            onClear={() => setOptionalRole("defaultCoordinator", undefined)}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="defaultWorkers"
        mixed={mixedDefaultWorkers}
        title={gt`Default workers`}
        description={gt`Implementation models the lead chooses from for each task.`}
        status={mixedDefaultWorkers ? mixedListNotice : null}
      >
        <AtMentionModelListEditor
          models={atMention.defaultWorkers}
          getItemAriaLabel={(number) => gt`Worker ${{ number }}`}
          addLabel={gt`Add worker`}
          emptyLabel={gt`No default workers set. Name models directly in the @@ message or add defaults here.`}
          hasServerTargets={hasServerTargets}
          entries={entries}
          environmentId={environmentId}
          providers={providers}
          settings={settings}
          fallbackModel={fallbackModel}
          modelDisabledReason={modelDisabledReason}
          onChange={(next) => updateAtMention((current) => ({ ...current, defaultWorkers: next }))}
        />
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="complexWorker"
        mixed={mixedComplexWorker}
        title={gt`Complex task worker (L)`}
        description={gt`Preferred worker model when the lead triages a collaboration as complex (L).`}
        status={roleStatus(atMention.complexWorker, mixedComplexWorker)}
        control={
          <AtMentionModelPickerControls
            value={atMention.complexWorker}
            mixed={mixedComplexWorker}
            ariaLabel={gt`Complex task worker`}
            hasServerTargets={hasServerTargets}
            entries={entries}
            environmentId={environmentId}
            providers={providers}
            settings={settings}
            fallbackModel={fallbackModel}
            modelDisabledReason={modelDisabledReason}
            onChange={(next) => setOptionalRole("complexWorker", next)}
            onClear={() => setOptionalRole("complexWorker", undefined)}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="defaultReviewer"
        mixed={mixedDefaultReviewer}
        title={gt`Default reviewer`}
        description={gt`Independent model that reviews completed worker changes.`}
        status={roleStatus(atMention.defaultReviewer, mixedDefaultReviewer)}
        control={
          <AtMentionModelPickerControls
            value={atMention.defaultReviewer}
            mixed={mixedDefaultReviewer}
            ariaLabel={gt`Default reviewer`}
            hasServerTargets={hasServerTargets}
            entries={entries}
            environmentId={environmentId}
            providers={providers}
            settings={settings}
            fallbackModel={fallbackModel}
            modelDisabledReason={modelDisabledReason}
            onChange={(next) => setOptionalRole("defaultReviewer", next)}
            onClear={() => setOptionalRole("defaultReviewer", undefined)}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="reviewerCandidates"
        mixed={mixedReviewerCandidates}
        title={gt`Backup reviewers`}
        description={gt`Used in order when the default reviewer matches a worker's model. Empty lets the lead review itself.`}
        status={mixedReviewerCandidates ? mixedListNotice : null}
      >
        <AtMentionModelListEditor
          models={atMention.reviewerCandidates}
          getItemAriaLabel={(number) => gt`Backup reviewer ${{ number }}`}
          addLabel={gt`Add backup reviewer`}
          emptyLabel={gt`No backup reviewers configured.`}
          hasServerTargets={hasServerTargets}
          entries={entries}
          environmentId={environmentId}
          providers={providers}
          settings={settings}
          fallbackModel={fallbackModel}
          modelDisabledReason={modelDisabledReason}
          onChange={(next) =>
            updateAtMention((current) => ({ ...current, reviewerCandidates: next }))
          }
        />
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="budget"
        mixed={mixedBudget}
        {...setting("at-mention-budget")}
        description={gt`Limits enforced on each @@ collaboration: max workers started, max review rounds, and wall-clock guidance in minutes.`}
        resetAction={
          mixedBudget || isBudgetCustom ? (
            <SettingResetButton
              ariaLabel={gt`Reset collaboration budget to default`}
              onClick={() =>
                updateAtMention((current) => ({ ...current, budget: DEFAULT_AT_MENTION_BUDGET }))
              }
            />
          ) : null
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-3">
            <BudgetNumberField
              label={gt`Workers`}
              ariaLabel={gt`Max workers`}
              value={budget.maxWorkers}
              mixed={mixedMaxWorkers}
              min={1}
              max={20}
              widthClassName="w-18"
              onCommit={(value) =>
                updateAtMention((current) => ({
                  ...current,
                  budget: { ...current.budget, maxWorkers: value },
                }))
              }
            />
            <BudgetNumberField
              label={gt`Reviews`}
              ariaLabel={gt`Max review rounds`}
              value={budget.maxReviewRounds}
              mixed={mixedMaxReviewRounds}
              min={0}
              max={10}
              widthClassName="w-18"
              onCommit={(value) =>
                updateAtMention((current) => ({
                  ...current,
                  budget: { ...current.budget, maxReviewRounds: value },
                }))
              }
            />
            <BudgetNumberField
              label={gt`Minutes`}
              ariaLabel={gt`Max wall-clock minutes`}
              value={budget.maxWallClockMinutes}
              mixed={mixedMaxWallClockMinutes}
              min={5}
              max={480}
              widthClassName="w-20"
              onCommit={(value) =>
                updateAtMention((current) => ({
                  ...current,
                  budget: { ...current.budget, maxWallClockMinutes: value },
                }))
              }
            />
          </div>
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="scarceModels"
        mixed={mixedScarceModels}
        title={gt`Scarce models (plan-only leads)`}
        description={gt`Leads matching these patterns only triage, ask questions, and write the plan, then hand execution to the coordinator.`}
        status={mixedScarceModels ? mixedListNotice : null}
      >
        <div className="mt-2 mb-2 space-y-2">
          {atMention.scarceModels.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {atMention.scarceModels.map((pattern, index) => (
                <Badge key={scarceKeys[index]} variant="secondary">
                  <span className="font-mono">{pattern}</span>
                  <button
                    type="button"
                    className="ms-1 rounded-xs opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    aria-label={gt`Remove scarce model pattern ${{ pattern }}`}
                    onClick={() =>
                      updateAtMention((current) => ({
                        ...current,
                        scarceModels: mixedScarceModels
                          ? removeScarceModelPatternByValue(current.scarceModels, pattern)
                          : removeScarceModelPattern(current.scarceModels, index),
                      }))
                    }
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              font="mono"
              className="w-52 sm:w-64"
              value={scarceDraft}
              placeholder="antigravity:claude-*"
              aria-label={gt`Scarce model pattern`}
              onChange={(event) => setScarceDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Enter" && canAddScarce) {
                  handleAddScarce();
                }
              }}
            />
            <Button size="xs" variant="outline" disabled={!canAddScarce} onClick={handleAddScarce}>
              <PlusIcon className="size-3.5" />
              {gt`Add pattern`}
            </Button>
          </div>
        </div>
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["atMention"]}
        settingField="aliases"
        mixed={mixedAliases}
        {...setting("at-mention-aliases")}
        description={gt`Extra @word aliases merged on top of built-ins (gemini, claude, opus, sonnet, codex, gpt, cursor, opencode). Target is a provider id or provider:modelGlob.`}
        status={mixedAliases ? mixedListNotice : null}
      >
        <div className="mt-2 mb-2 space-y-2">
          {aliasEntries.length > 0 ? (
            <div className="space-y-1.5">
              {aliasEntries.map(([name, target]) => (
                <div
                  key={name}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5 font-mono text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-medium text-foreground">@{name}</span>
                    <span aria-hidden="true" className="text-muted-foreground">
                      →
                    </span>
                    <span className="truncate text-muted-foreground">{target}</span>
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove alias ${{ name }}`}
                    onClick={() =>
                      updateAtMention((current) => ({
                        ...current,
                        aliases: removeAtMentionAlias(current.aliases, name),
                      }))
                    }
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                size="sm"
                font="mono"
                className="w-32"
                value={aliasNameDraft}
                aria-invalid={isAliasNameInvalid || undefined}
                placeholder="fast"
                aria-label={gt`Alias word`}
                onChange={(event) => setAliasNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" && canAddAlias) {
                    handleAddAlias();
                  }
                }}
              />
              <span aria-hidden="true" className="text-xs text-muted-foreground">
                →
              </span>
              <Input
                size="sm"
                font="mono"
                className="w-48 sm:w-56"
                value={aliasTargetDraft}
                placeholder="codex:gpt-*"
                aria-label={gt`Alias target provider or pattern`}
                onChange={(event) => setAliasTargetDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" && canAddAlias) {
                    handleAddAlias();
                  }
                }}
              />
              <Button size="xs" variant="outline" disabled={!canAddAlias} onClick={handleAddAlias}>
                <PlusIcon className="size-3.5" />
                {gt`Add alias`}
              </Button>
            </div>
            {isAliasNameInvalid ? (
              <p className="text-xs text-destructive-foreground">
                {gt`Alias names may only contain letters, numbers, dots, underscores, or hyphens.`}
              </p>
            ) : null}
          </div>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

import {
  DEFAULT_AT_MENTION_ALIASES,
  parseLeadingMentions,
  resolveLeadingMentions,
  resolveMention,
  toError,
  type AtMentionParseError,
  type MentionCandidate,
} from "@t3tools/shared/atMention";
import {
  CommandId,
  isProviderAvailable,
  MessageId,
  ProjectId,
  resolveProjectProviderInstanceEnabled,
  type AtMentionBudget,
  type AtMentionModel,
  type AtMentionSettings,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ProviderOptionSelections,
  type ServerProvider,
  type ServerSettings,
  type ThreadGroup,
  type UsageLimitFallback,
} from "@t3tools/contracts";
import {
  COLLAB_FOLDER,
  COLLAB_LEAD_TAG,
  COLLAB_SCARCE_LEAD_TAG,
  collabPreamble,
  coordinatorHandoffTask,
  scarceLeadPreamble,
  takeMainModelRequest,
} from "@t3tools/shared/atMentionCollab";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { fallbackFor, fallbackTargets, modelPatternMatches } from "./usageLimitFallback.ts";
import { spentUsageWindow } from "./usageBudget.ts";

/** A model a thread starts on, with the provider id a launch's `modelSelection` needs. */
export interface LaunchTarget {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** The model's options, such as its thinking effort. Absent leaves them to the model's default. */
  readonly options?: ProviderOptionSelections | undefined;
}

/** The server state the hook reads to turn a mention into a model. */
export interface AtMentionIntakeInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  /**
   * The instances with a V2 provider adapter, as `orchestrator_capabilities` requires. A caller
   * without the adapter registry omits it; a provider that has no adapter is then only refused
   * when its thread sends the message, with the error reported to the client.
   */
  readonly orchestrationCapableInstanceIds?: ReadonlySet<string>;
  /**
   * Server settings, for favorites, hidden models, per-project provider overrides and the
   * collaboration defaults. Absent when they could not be read: a mention then matches by
   * model name alone, and a `@@` message needs every role named in it.
   */
  readonly settings?:
    | Pick<
        ServerSettings,
        | "favorites"
        | "providerModelPreferences"
        | "providerInstances"
        | "projectSettingsOverrides"
        | "atMention"
        | "usageLimitFallbacks"
      >
    | undefined;
}

/** The leading mentions named no model that could be used, so nothing was launched. */
export class AtMentionResolveError extends Schema.TaggedError<AtMentionResolveError>()(
  "AtMentionResolveError",
  {
    commandId: CommandId,
    projectId: ProjectId,
    /** Why, in the user's terms: which mention failed and what it could have meant. */
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A mention candidate whose provider id is still branded, so a launch can use it as is. */
export type AtMentionCandidate = MentionCandidate & { readonly instanceId: ProviderInstanceId };

/**
 * The models a mention may resolve to: those the project enables, on a provider that has a
 * V2 adapter and is usable, which is also what `orchestrator_capabilities` lists.
 */
export function buildAtMentionCandidates(
  input: AtMentionIntakeInput,
  projectId: ProjectId,
): ReadonlyArray<AtMentionCandidate> {
  return input.providers.flatMap((provider) => {
    const capable = input.orchestrationCapableInstanceIds;
    if (capable !== undefined && !capable.has(provider.instanceId)) return [];
    const settings = input.settings;
    const preferences = settings?.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const favorites = settings?.favorites ?? [];
    const usable =
      provider.enabled &&
      isProviderAvailable(provider) &&
      provider.installed &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated";
    return provider.models
      .filter((model) => model.isCustom || !hidden.has(model.slug))
      .map((model) => ({
        instanceId: provider.instanceId,
        model: model.slug,
        label: model.name,
        providerDisplayName: provider.displayName ?? provider.instanceId,
        driverKind: provider.driver,
        favorite: favorites.some(
          (favorite) =>
            favorite.provider === provider.instanceId &&
            resolveModelFavoriteSlug([provider], favorite) === model.slug,
        ),
        enabled:
          usable &&
          (settings === undefined ||
            resolveProjectProviderInstanceEnabled(
              // Older or partial snapshots may omit either record; neither then overrides.
              {
                ...settings,
                providerInstances: settings.providerInstances ?? {},
                projectSettingsOverrides: settings.projectSettingsOverrides ?? {},
              },
              projectId,
              provider.instanceId,
            )),
        canRunChildTask: true,
      }));
  });
}

/** The models one `@@` collaboration runs with. */
export interface CollabPlanRoles {
  readonly lead: LaunchTarget;
  /** Each worker model with why it is not to be used now, when its usage is spent. */
  readonly workers: ReadonlyArray<{
    readonly target: LaunchTarget;
    readonly unavailable?: string | undefined;
  }>;
  /** Absent when no enabled model differs from every worker's. */
  readonly reviewer: LaunchTarget | undefined;
  /** Does the main work when the lead judges the task complex. Absent leaves it to the workers. */
  readonly complexWorker?: LaunchTarget | undefined;
}

export type AtMentionPlan =
  /** The message names no model; the launch goes on as it was. */
  | { readonly _tag: "passthrough" }
  /** One launch per resolved model, each sent the prompt with its mentions removed. */
  | {
      readonly _tag: "fanout";
      readonly targets: ReadonlyArray<LaunchTarget>;
      readonly prompt: string;
    }
  /**
   * One lead thread, started on the lead model with the collaboration preamble. `handsOff` is
   * set when the lead's model is a scarce one and a coordinator is configured: the lead then
   * only plans and hands the rest to that model.
   */
  | {
      readonly _tag: "collab";
      readonly roles: CollabPlanRoles;
      readonly prompt: string;
      readonly budget: AtMentionBudget;
      readonly handsOff?: { readonly coordinator: LaunchTarget } | undefined;
    }
  /** A mention did not resolve to exactly one model. Nothing is launched. */
  | { readonly _tag: "rejected"; readonly message: string };

/**
 * Reads the leading `@` mentions of a first message and resolves them against the candidates.
 * In collab mode the first mention is the lead and the rest its workers; roles the message
 * leaves out come from the collaboration settings.
 */
export function planAtMentionLaunch(
  text: string,
  candidates: ReadonlyArray<AtMentionCandidate>,
  collab?: AtMentionSettings | undefined,
  /** The providers with their usage, by which a spent model is left for its fallback. */
  usage?: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly fallbacks: ReadonlyArray<UsageLimitFallback>;
    readonly now?: number;
  },
): AtMentionPlan {
  // With the feature off, a leading `@` or `@@` is the user's text, as it was before.
  if (collab?.enabled === false) return { _tag: "passthrough" };
  // The user's aliases are added to the built-in ones, and one of the same name replaces it.
  const aliases: Record<string, string> = { ...DEFAULT_AT_MENTION_ALIASES, ...collab?.aliases };
  // A request for the main model (e.g. `main model: <name>`) is read in a collaboration only,
  // where it names the workers the message names none of. In any other message it is the
  // user's text and stays. Its words are taken out of a collaboration so they are not read
  // as part of the task.
  const isCollab = parseLeadingMentions(text).mode === "collab";
  const textWithoutRequest = takeMainModelRequest(text);
  const requested = isCollab
    ? requestedWorker(textWithoutRequest.model, candidates, aliases, collab)
    : ({ _tag: "none" } as const);
  if (requested._tag === "rejected") return requested.plan;
  const parsed = parseLeadingMentions(isCollab ? textWithoutRequest.text : text);
  if (parsed.mode === "none") return { _tag: "passthrough" };
  const resolved = resolveLeadingMentions(parsed, candidates, { aliases });
  // Every mention must resolve: running fewer threads than asked would hide the failures.
  if (resolved.errors.length > 0) {
    return { _tag: "rejected", message: describeResolveErrors(resolved.errors) };
  }
  // A resolved mention carries plain strings; the candidate holds the provider's branded id.
  const byKey = new Map(
    candidates.map((candidate) => [candidateKey(candidate.instanceId, candidate.model), candidate]),
  );
  const providersById = new Map(
    (usage?.providers ?? []).map((provider) => [provider.instanceId, provider]),
  );
  const configuredModels = namedModels(collab);
  const targetOf = (mention: {
    readonly instanceId: string;
    readonly model: string;
    readonly effort?: string | undefined;
  }): LaunchTarget | undefined => {
    const candidate = byKey.get(candidateKey(mention.instanceId, mention.model));
    if (candidate === undefined) return undefined;
    const configured = configuredModels.find(
      (entry) => entry.provider === candidate.instanceId && entry.model === candidate.model,
    );
    const effortOption =
      mention.effort === undefined
        ? undefined
        : effortOptionFor(providersById.get(candidate.instanceId), candidate.model, mention.effort);
    const options = mergeOptions(configured?.options, effortOption);
    return {
      instanceId: candidate.instanceId,
      model: candidate.model,
      ...(options === undefined ? {} : { options }),
    };
  };
  if (parsed.mode === "collab") {
    // `@@claude @codex task` names the lead in the marker's own token; `@@ @claude @codex task` names it
    // as the first mention after the marker.
    const glued = resolved.lead?._tag === "ok" ? targetOf(resolved.lead) : undefined;
    const named = resolved.resolved.flatMap((mention) => {
      const target = mention._tag === "ok" ? targetOf(mention) : undefined;
      return target === undefined ? [] : [target];
    });
    const lead = glued ?? named[0];
    return planCollab(
      {
        lead,
        workers: glued === undefined ? named.slice(1) : named,
        ...(requested._tag === "worker" ? { requestedWorker: requested.target } : {}),
      },
      candidates,
      usage?.providers ?? [],
      usage?.fallbacks ?? [],
      collab,
      resolved.prompt,
      usage?.now ?? 0,
    );
  }
  const targets = dedupe(
    resolved.resolved.flatMap((mention) => {
      const target = mention._tag === "ok" ? targetOf(mention) : undefined;
      return target === undefined ? [] : [target];
    }),
  );
  if (targets.length === 0) {
    return { _tag: "rejected", message: "The mention matched no enabled model." };
  }
  return { _tag: "fanout", targets, prompt: resolved.prompt };
}

function candidateKey(instanceId: string, model: string): string {
  return `${instanceId}\u0000${model}`;
}

function dedupe(targets: ReadonlyArray<LaunchTarget>): ReadonlyArray<LaunchTarget> {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = candidateKey(target.instanceId, target.model);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a request for the main model comes to: a model to start workers on, or a refusal. */
type RequestedWorker =
  | { readonly _tag: "none" }
  | { readonly _tag: "worker"; readonly target: LaunchTarget }
  | {
      readonly _tag: "rejected";
      readonly plan: Extract<AtMentionPlan, { readonly _tag: "rejected" }>;
    };

/**
 * The model a request for the main model names, read as the words of an `@` mention. It runs
 * with the options the settings give that model where they name it, and with its own default
 * where they do not. A name that matches no enabled model refuses the launch.
 */
function requestedWorker(
  model: string | undefined,
  candidates: ReadonlyArray<AtMentionCandidate>,
  aliases: Record<string, string>,
  settings: AtMentionSettings | undefined,
): RequestedWorker {
  if (model === undefined) return { _tag: "none" };
  // A person may write a model's name as one word (`model5.4`) where the catalog lists it with
  // a space (`Model 5.4`), and search cannot match across that space. So the name is tried as
  // written, and again with a space inserted between letters and digits.
  const spellings = [model, model.replace(/([A-Za-z])([0-9])/gu, "$1 $2")];
  const distinct = spellings.filter((spelling, index) => spellings.indexOf(spelling) === index);
  let rejection: RequestedWorker | undefined;
  for (const spelling of distinct) {
    // Read as the mention `@<spelling>`.
    const parsed = parseLeadingMentions(`@${spelling}`);
    if (parsed.mode !== "fanout") continue;
    const mention = parsed.mentions[0];
    if (mention === undefined) continue;
    const resolved = resolveMention(mention, candidates, { aliases });
    if (resolved._tag !== "ok") {
      rejection ??= {
        _tag: "rejected",
        plan: { _tag: "rejected", message: describeResolveErrors([toError(mention, resolved)]) },
      };
      continue;
    }
    const candidate = candidates.find(
      (entry) =>
        entry.enabled && entry.instanceId === resolved.instanceId && entry.model === resolved.model,
    );
    if (candidate !== undefined) {
      // The settings name a model with the options it is to run with, such as its thinking
      // effort. The requested model keeps what they set for it wherever they name it.
      const named = namedModels(settings).find(
        (entry) => entry.provider === candidate.instanceId && entry.model === candidate.model,
      );
      return {
        _tag: "worker",
        target: {
          instanceId: candidate.instanceId,
          model: candidate.model,
          ...(named?.options === undefined ? {} : { options: named.options }),
        },
      };
    }
  }
  return rejection ?? { _tag: "none" };
}

/** Every model the collaboration settings name, in any role. */
function namedModels(settings: AtMentionSettings | undefined): ReadonlyArray<AtMentionModel> {
  return [
    settings?.defaultLead,
    settings?.defaultCoordinator,
    settings?.defaultReviewer,
    settings?.complexWorker,
    ...(settings?.defaultWorkers ?? []),
    ...(settings?.reviewerCandidates ?? []),
  ].filter((model): model is AtMentionModel => model !== undefined);
}

function effortOptionFor(
  provider: ServerProvider | undefined,
  modelSlug: string,
  effort: string,
): ProviderOptionSelection | undefined {
  const descriptors = provider?.models.find((entry) => entry.slug === modelSlug)?.capabilities
    ?.optionDescriptors;
  if (descriptors === undefined) return undefined;
  const lowerEffort = effort.toLowerCase();
  const reasoning =
    descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        (descriptor.role === "reasoning" ||
          descriptor.id === "effort" ||
          descriptor.id === "reasoningEffort" ||
          descriptor.id === "thought"),
    ) ??
    descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        descriptor.options.some((choice) => choice.id.toLowerCase() === lowerEffort),
    );
  if (reasoning?.type !== "select") return undefined;
  const choice = reasoning.options.find((option) => option.id.toLowerCase() === lowerEffort);
  return choice === undefined ? undefined : { id: reasoning.id, value: choice.id };
}

function mergeOptions(
  base: ProviderOptionSelections | undefined,
  override: ProviderOptionSelection | undefined,
): ProviderOptionSelections | undefined {
  if (override === undefined) return base;
  return [...(base ?? []).filter((entry) => entry.id !== override.id), override];
}

/**
 * A target as a launch's `modelSelection` takes it. A launch will not take an `options` field
 * that is present but empty of a value, so one without a value is left out, and the model then
 * runs with its own default options.
 */
function selectionOf(target: LaunchTarget): ModelSelection {
  return target.options === undefined
    ? { instanceId: target.instanceId, model: target.model }
    : { instanceId: target.instanceId, model: target.model, options: target.options };
}

/** A collaboration's roles as the message named them, before the settings fill any gap. */
interface NamedRoles {
  readonly lead: LaunchTarget | undefined;
  readonly workers: ReadonlyArray<LaunchTarget>;
  /** The model an inline main-model request named, which the settings' workers give way to. */
  readonly requestedWorker?: LaunchTarget | undefined;
}

/** Picks the first enabled model in `first`'s fallback chain under its usage threshold. */
function byUsage(
  first: AtMentionModel | undefined,
  fallbacks: ReadonlyArray<UsageLimitFallback>,
  providers: ReadonlyArray<ServerProvider>,
  candidates: ReadonlyArray<AtMentionCandidate>,
  now: number,
): AtMentionModel | undefined {
  if (first === undefined) return undefined;
  const rule = fallbackFor({ instanceId: first.provider, model: first.model }, fallbacks);
  const chain = rule === undefined ? [first] : fallbackTargets(rule);
  const match = (a: AtMentionModel, b: AtMentionModel) =>
    a.provider === b.provider && a.model === b.model;
  const ordered = match(chain[0]!, first)
    ? chain
    : [first, ...chain.filter((m) => !match(m, first))];
  const enabledKeys = new Set(
    candidates.filter((c) => c.enabled).map((c) => candidateKey(c.instanceId, c.model)),
  );
  const enabledOrdered = ordered.filter((model) =>
    enabledKeys.has(candidateKey(model.provider, model.model)),
  );
  if (enabledOrdered.length === 0) return first;
  return (
    enabledOrdered.find(
      (model) =>
        spentUsageWindow(
          providers.find((provider) => provider.instanceId === model.provider),
          now,
          model.model,
        ) === undefined,
    ) ?? enabledOrdered[0]
  );
}

/** Fills the roles the message left out from the settings, and picks a reviewer no worker wrote on. */
function planCollab(
  named: NamedRoles,
  candidates: ReadonlyArray<AtMentionCandidate>,
  providers: ReadonlyArray<ServerProvider>,
  fallbacks: ReadonlyArray<UsageLimitFallback>,
  configuredSettings: AtMentionSettings | undefined,
  prompt: string,
  now: number,
): AtMentionPlan {
  // Unreadable settings leave every role to the message and the budget at its default.
  const settings: AtMentionSettings = {
    enabled: true,
    aliases: {},
    defaultWorkers: [],
    reviewerCandidates: [],
    scarceModels: [],
    budget: { maxWorkers: 3, maxReviewRounds: 2, maxWallClockMinutes: 90 },
    ...configuredSettings,
  };
  const find = (model: AtMentionModel | undefined) =>
    model === undefined
      ? undefined
      : candidates.find(
          (candidate) =>
            candidate.enabled &&
            candidate.instanceId === model.provider &&
            candidate.model === model.model,
        );
  // A model the settings name, as the settings name it: what they set for it, such as its
  // thinking effort, is kept. The candidates only say whether the model can be used.
  const namedTarget = (model: AtMentionModel | undefined): LaunchTarget | undefined => {
    if (find(model) === undefined || model === undefined) return undefined;
    return {
      instanceId: model.provider,
      model: model.model,
      ...(model.options === undefined ? {} : { options: model.options }),
    };
  };
  // The lead and the complex-task model follow their fallback rules by the usage each model
  // has left, as a thread that ran out would.
  const providersNow = providers;
  const leadModel = byUsage(settings.defaultLead, fallbacks, providersNow, candidates, now);
  const lead = named.lead ?? namedTarget(leadModel);
  if (lead === undefined) {
    return {
      _tag: "rejected",
      message:
        "Name the collaboration's lead model after `@@`, as in `@@ @claude @codex task`, or set a default lead in the at-mention settings.",
    };
  }
  // An `@` mention names the workers first, then a request for the main model, then the settings.
  const workers =
    named.workers.length > 0
      ? named.workers
      : named.requestedWorker !== undefined
        ? [named.requestedWorker]
        : (settings.defaultWorkers ?? []).flatMap((model) => {
            const target = namedTarget(model);
            return target === undefined ? [] : [target];
          });
  if (workers.length === 0) {
    return {
      _tag: "rejected",
      message:
        "Name the collaboration's worker models after `@@`, as in `@@ @claude @codex task`, or set default workers in the at-mention settings.",
    };
  }
  // A reviewer that wrote the code would mark its own work, so it must differ from every
  // worker. The configured reviewer is used when it does. Otherwise only a model the user
  // listed as a reviewer candidate is picked, the first of another provider first: two versions
  // of one provider share their blind spots. With none free, the lead reviews the change itself.
  const differsFromWorkers = (target: { readonly instanceId: string; readonly model: string }) =>
    workers.every(
      (worker) => worker.instanceId !== target.instanceId || worker.model !== target.model,
    );
  const anotherProvider = (target: { readonly instanceId: string }) =>
    workers.every((worker) => worker.instanceId !== target.instanceId);
  const configured = namedTarget(settings.defaultReviewer);
  const candidatesForReview = settings.reviewerCandidates.flatMap((model) => {
    const target = namedTarget(model);
    return target === undefined ? [] : [target];
  });
  const reviewer =
    configured !== undefined && differsFromWorkers(configured)
      ? configured
      : (candidatesForReview.find(
          (candidate) => differsFromWorkers(candidate) && anotherProvider(candidate),
        ) ?? candidatesForReview.find((candidate) => differsFromWorkers(candidate)));
  // A lead on a scarce model only plans when a coordinator can take over from it: without one
  // the plan would be written and nothing would carry it out.
  const leadTarget: LaunchTarget = {
    instanceId: lead.instanceId,
    model: lead.model,
    ...(lead.options === undefined ? {} : { options: lead.options }),
  };
  const coordinator = namedTarget(settings.defaultCoordinator);
  const handsOff =
    settings.scarceModels.some((pattern) =>
      modelPatternMatches(pattern, {
        instanceId: leadTarget.instanceId,
        model: leadTarget.model,
      }),
    ) &&
    coordinator !== undefined &&
    (coordinator.instanceId !== leadTarget.instanceId || coordinator.model !== leadTarget.model)
      ? { coordinator }
      : undefined;
  // The model for complex tasks, as the settings name it; it keeps the options they give it.
  const complexWorker = namedTarget(
    byUsage(settings.complexWorker, fallbacks, providersNow, candidates, now) ??
      settings.complexWorker,
  );
  return {
    _tag: "collab",
    roles: {
      lead: leadTarget,
      // A worker whose usage is past its threshold is listed with why, so the lead leaves it
      // out while it has allowance elsewhere to use.
      workers: workers.slice(0, settings.budget.maxWorkers).map((worker) => {
        const spent = spentUsageWindow(
          providers.find((provider) => provider.instanceId === worker.instanceId),
          now,
          worker.model,
        );
        return {
          target: { ...worker },
          ...(spent === undefined
            ? {}
            : { unavailable: `usage ${spent.usedPercent}% in ${spent.label}` }),
        };
      }),
      // The reviewer keeps what the settings set for it, such as its thinking effort.
      reviewer:
        reviewer === undefined
          ? undefined
          : {
              instanceId: reviewer.instanceId,
              model: reviewer.model,
              ...(reviewer.options === undefined ? {} : { options: reviewer.options }),
            },
      // A model the settings do not name, or that is not enabled, is left out.
      ...(complexWorker === undefined ? {} : { complexWorker }),
    },
    prompt,
    budget: {
      maxWorkers: settings.budget.maxWorkers,
      maxReviewRounds: settings.budget.maxReviewRounds,
      maxWallClockMinutes: settings.budget.maxWallClockMinutes,
    },
    ...(handsOff === undefined ? {} : { handsOff }),
  };
}

function describeResolveErrors(errors: ReadonlyArray<AtMentionParseError>): string {
  return errors
    .map((error) =>
      error.reason === "ambiguous"
        ? `"${error.raw}" is ambiguous: ${error.candidates.join(", ")}.`
        : `"${error.raw}" matched no enabled model.`,
    )
    .join(" ");
}

function shortCommandHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** A group id may only hold `[a-zA-Z0-9_-]`, so a client's command id is washed first. */
function groupIdFrom(commandId: string, kind: string): string {
  const washed = commandId.replace(/[^a-zA-Z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  if (washed.length === 0) return `${kind}-${shortCommandHash(commandId)}`;
  if (washed.length <= 48) return `${kind}-${washed}`;
  return `${kind}-${washed.slice(0, 39)}-${shortCommandHash(commandId)}`;
}

/** What the hook needs to start a thread; the intake's `launchThread`, or a test's stand-in. */
export type AtMentionLaunch<E, R> = (
  input: ThreadLaunch.ThreadLaunchInput,
) => Effect.Effect<ThreadLaunch.ThreadLaunchResult, E, R>;

/**
 * Carries out a launch's leading `@` mentions: one thread per model for `@a @b task`, one lead
 * thread for `@@ task`, or the launch itself when the message names no model. Only the first
 * thread may carry the client's thread id, so a retry of the command replays the others by
 * their derived command ids instead.
 */
export const handleLaunch = Effect.fn("AtMentionIntake.handleLaunch")(function* <E, R>(
  input: ThreadLaunch.ThreadLaunchInput,
  mention: AtMentionIntakeInput,
  launch: AtMentionLaunch<E, R>,
) {
  if (input.initialMessage === undefined) return yield* launch(input);
  const now = yield* Clock.currentTimeMillis;
  const plan = planAtMentionLaunch(
    input.initialMessage.text,
    buildAtMentionCandidates(mention, input.projectId),
    mention.settings?.atMention,
    {
      providers: mention.providers,
      fallbacks: mention.settings?.usageLimitFallbacks ?? [],
      now,
    },
  );
  if (plan._tag === "rejected") {
    return yield* new AtMentionResolveError({
      commandId: input.commandId,
      projectId: input.projectId,
      reason: plan.message,
    });
  }
  if (plan._tag === "passthrough") return yield* launch(input);
  // Only the first launch may carry the client's thread id; a second would claim the same thread.
  const { threadId, reuseExistingThread, ...rest } = input;
  if (plan._tag === "collab") {
    // The lead starts the workers itself with `delegate_task`, so only its thread is
    // launched here; the preamble tells it which models to start them on.
    const handsOff = plan.handsOff;
    // A scarce lead only plans and hands over, so its first message also carries the task it
    // hands to the coordinator. Both are told one plan folder, fixed here, so they meet.
    const planFolder = `${COLLAB_FOLDER}/${groupIdFrom(input.commandId, "plan")}`;
    const firstMessage =
      handsOff === undefined
        ? collabPreamble(plan.roles, plan.budget)
        : `${scarceLeadPreamble(handsOff.coordinator, plan.budget, planFolder)}

## The task text to hand over
${coordinatorHandoffTask(plan.roles, plan.budget, planFolder)}`;
    return yield* launch({
      ...rest,
      commandId: input.commandId,
      ...(threadId === undefined ? {} : { threadId }),
      ...(reuseExistingThread === undefined ? {} : { reuseExistingThread }),
      modelSelection: selectionOf(plan.roles.lead),
      // The tag lets the server hold the lead (or scarce lead) to its collaboration gate.
      tags: [handsOff === undefined ? COLLAB_LEAD_TAG : COLLAB_SCARCE_LEAD_TAG],
      group: input.group ?? {
        id: groupIdFrom(input.commandId, "collab"),
        name: `Collab: ${input.title}`.slice(0, 80),
      },
      initialMessage: {
        ...input.initialMessage,
        text: `${firstMessage}\n${plan.prompt}`,
      },
    });
  }
  if (
    plan.targets.length > 1 &&
    input.initialMessage.attachments.some(AttachmentClaims.attachmentIsPendingUpload)
  ) {
    return yield* new AtMentionResolveError({
      commandId: input.commandId,
      projectId: input.projectId,
      reason:
        "Uploaded attachments cannot be fanned out to multiple @-mentioned models at once. Mention one model or use @@ collaboration instead.",
    });
  }
  const group: ThreadGroup = input.group ?? {
    id: groupIdFrom(input.commandId, "at"),
    name: input.title.length > 0 ? input.title.slice(0, 80) : "At-mention threads",
  };
  const results: ThreadLaunch.ThreadLaunchResult[] = [];
  for (const [index, target] of plan.targets.entries()) {
    const first = index === 0;
    const { messageId: initialMessageId, ...initialMessageRest } = input.initialMessage;
    const derivedMessageId =
      initialMessageId === undefined
        ? undefined
        : first
          ? initialMessageId
          : MessageId.make(`${initialMessageId}:at:${index}`);
    const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy =
      !first &&
      rest.workspaceStrategy.type === "worktree" &&
      rest.workspaceStrategy.branch !== undefined
        ? { ...rest.workspaceStrategy, branch: `${rest.workspaceStrategy.branch}-at-${index}` }
        : rest.workspaceStrategy;
    const result = yield* launch({
      ...rest,
      workspaceStrategy,
      commandId: first ? input.commandId : CommandId.make(`${input.commandId}:at:${index}`),
      ...(first && threadId !== undefined ? { threadId } : {}),
      ...(first && reuseExistingThread !== undefined ? { reuseExistingThread } : {}),
      modelSelection: selectionOf(target),
      group,
      initialMessage: {
        ...initialMessageRest,
        ...(derivedMessageId === undefined ? {} : { messageId: derivedMessageId }),
        text: plan.prompt,
      },
    });
    results.push(result);
  }
  return results[0]!;
});

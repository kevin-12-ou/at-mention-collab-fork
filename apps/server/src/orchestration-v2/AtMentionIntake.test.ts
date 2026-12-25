import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ChatAttachment,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as AtMentionIntake from "./AtMentionIntake.ts";
import type * as ThreadLaunch from "./ThreadLaunchService.ts";

// The user's real registry, as read from settings.json. Only ever hardcoded here.
const provider = (instanceId: string, models: ReadonlyArray<[slug: string, name: string]>) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: "acpRegistry",
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
  }) as unknown as ServerProvider;

const providers = [
  provider("dsh", [
    ['["my","cn:deepseek-v4.1-flash"]', "DeepSeek-V4.1-Flash"],
    ['["my","cn:deepseek-v4.1-pro"]', "DeepSeek-V4.1-Pro"],
  ]),
  provider("acpRegistry_kimi_code", [
    ["myself/cn:kimi-k3.1-pro", "Kimi-K3.1-Pro"],
    ["myself/cn:kimi-k3", "Kimi-K3"],
  ]),
  provider("zcode", [
    ["new-provider-2\\glm5.4", "GLM 5.4"],
    ["new-provider-2\\GLM-5.3-Flash", "GLM-5.3-Flash"],
  ]),
];
const favorites = [
  { provider: "dsh", model: "deepseek-v4.1-flash" },
  { provider: "acpRegistry_kimi_code", model: "kimi-k3.1-pro" },
  { provider: "zcode", model: "glm5.4" },
];
// Each provider is configured in settings, as the user's registry is; an unconfigured instance
// that is not a default one reads as disabled.
const configured = (instanceIds: ReadonlyArray<string>) =>
  Object.fromEntries(
    instanceIds.map((instanceId) => [
      ProviderInstanceId.make(instanceId),
      { driver: ProviderDriverKind.make("acpRegistry"), enabled: true },
    ]),
  );
const testAliases: Readonly<Record<string, string>> = {
  kimi: "acpRegistry_kimi_code",
  km: "acpRegistry_kimi_code",
  glm: "zcode",
  zcode: "zcode",
  zc: "zcode",
  ds: "dsh",
  deepseek: "dsh",
  dsh: "dsh",
  claude: "antigravity:claude-*",
  cc: "antigravity:claude-*",
  opus: "antigravity:claude-opus-*",
  sonnet: "antigravity:claude-sonnet-*",
};
const settings = {
  favorites,
  providerModelPreferences: null,
  providerInstances: configured(providers.map((entry) => entry.instanceId)),
  projectSettingsOverrides: {},
  atMention: { enabled: true, aliases: testAliases },
} as unknown as NonNullable<AtMentionIntake.AtMentionIntakeInput["settings"]>;
const mention: AtMentionIntake.AtMentionIntakeInput = { providers, settings };
const projectId = ProjectId.make("project-at");

interface Launched {
  readonly commandId: string;
  readonly threadId: string | undefined;
  readonly messageId: string | undefined;
  readonly modelSelection: {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  };
  readonly workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
  readonly text: string;
  readonly group: { readonly id: string; readonly name: string } | undefined;
  readonly tags: ReadonlyArray<string> | undefined;
}

/** Records each launch and answers with a thread id derived from the command id. */
const recordingLaunch = (launched: Launched[]): AtMentionIntake.AtMentionLaunch<never, never> =>
  ((input: ThreadLaunch.ThreadLaunchInput) => {
    launched.push({
      commandId: input.commandId,
      threadId: input.threadId,
      messageId: input.initialMessage?.messageId,
      modelSelection: input.modelSelection,
      workspaceStrategy: input.workspaceStrategy,
      text: input.initialMessage?.text ?? "",
      group: input.group,
      tags: input.tags,
    });
    return Effect.succeed({
      threadId: input.threadId ?? `server-${launched.length}`,
      projection: { thread: { id: input.threadId ?? `server-${launched.length}` } },
      resumed: false,
    } as unknown as ThreadLaunch.ThreadLaunchResult);
  }) as AtMentionIntake.AtMentionLaunch<never, never>;

const launchInput = (
  text: string,
  extra: {
    commandId?: string;
    threadId?: string;
    messageId?: string;
    group?: Launched["group"];
    attachments?: ReadonlyArray<ChatAttachment>;
    workspaceStrategy?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
  } = {},
) =>
  ({
    commandId: CommandId.make(extra.commandId ?? "cmd-1"),
    ...(extra.threadId === undefined ? {} : { threadId: extra.threadId as never }),
    projectId,
    title: "At-mention test",
    modelSelection: { instanceId: "dsh", model: "deepseek-v4.1-flash" },
    runtimeMode: "auto",
    interactionMode: "default",
    workspaceStrategy: extra.workspaceStrategy ?? { type: "root" },
    ...(extra.group === undefined ? {} : { group: extra.group }),
    initialMessage: {
      ...(extra.messageId === undefined ? {} : { messageId: MessageId.make(extra.messageId) }),
      text,
      attachments: extra.attachments ?? ([] as ReadonlyArray<ChatAttachment>),
    },
    createdBy: "user",
    creationSource: "mobile",
  }) as unknown as ThreadLaunch.ThreadLaunchInput;

it.effect("a message without a leading mention launches once, unchanged", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("Please review the diff"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched).toEqual([
      {
        commandId: "cmd-1",
        threadId: undefined,
        messageId: undefined,
        modelSelection: { instanceId: "dsh", model: "deepseek-v4.1-flash" },
        workspaceStrategy: { type: "root" },
        text: "Please review the diff",
        group: undefined,
        tags: undefined,
      },
    ]);
    expect(result.threadId).toBe("server-1");
  }),
);

it.effect("`@kimi k3.1` takes the offered word and starts Kimi K3.1-Pro", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi k3.1 Summarize the spec"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]!.modelSelection).toEqual({
      instanceId: "acpRegistry_kimi_code",
      model: "myself/cn:kimi-k3.1-pro",
    });
    expect(launched[0]!.text).toBe("Summarize the spec");
  }),
);

it.effect("`@kimi k3.1 pro` takes the whole model name and leaves the task intact", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi k3.1 pro Reply with one line: which model are you?"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection.model).toBe("myself/cn:kimi-k3.1-pro");
    expect(launched[0]!.text).toBe("Reply with one line: which model are you?");
  }),
);

it.effect("an `@` inside the task text does not start a second thread", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi please refactor @ds and keep the name"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]!.text).toBe("please refactor @ds and keep the name");
  }),
);

it.effect("`@kimi @ds task` starts one thread per model, with the mentions removed", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds Review the auth flow", { threadId: "phone-thread-1" }),
      mention,
      recordingLaunch(launched),
    );
    expect(launched.map((entry) => entry.modelSelection)).toEqual([
      { instanceId: "acpRegistry_kimi_code", model: "myself/cn:kimi-k3.1-pro" },
      { instanceId: "dsh", model: '["my","cn:deepseek-v4.1-flash"]' },
    ]);
    expect(launched.map((entry) => entry.text)).toEqual([
      "Review the auth flow",
      "Review the auth flow",
    ]);
    // The client's thread id belongs to the first thread only; the rest get server ids.
    expect(launched.map((entry) => entry.threadId)).toEqual(["phone-thread-1", undefined]);
    // Each retry of the client's command replays every launch of the fan-out.
    expect(launched.map((entry) => entry.commandId)).toEqual(["cmd-1", "cmd-1:at:1"]);
    // The result is the first thread's, which is the one the client opens.
    expect(result.threadId).toBe("phone-thread-1");
  }),
);

it.effect("every thread of a fan-out joins one group", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds task"),
      mention,
      recordingLaunch(launched),
    );
    const groups = new Set(launched.map((entry) => entry.group?.id));
    expect(groups.size).toBe(1);
    expect(launched[0]!.group?.name).toBe("At-mention test");
  }),
);

it.effect("a client's group is kept", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const group = { id: "draft-group", name: "Draft" };
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds task", { group }),
      mention,
      recordingLaunch(launched),
    );
    expect(launched.map((entry) => entry.group)).toEqual([group, group]);
  }),
);

it.effect("the same model mentioned twice starts one thread", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @kimi task"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
  }),
);

it.effect("`@ds` alone picks the provider's favorite", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@ds task"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection).toEqual({
      instanceId: "dsh",
      model: '["my","cn:deepseek-v4.1-flash"]',
    });
  }),
);

it.effect("a mention that matches nothing launches nothing and names it", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@nosuchmodel task"),
      mention,
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
    expect(result.message).toBe('"nosuchmodel" matched no enabled model.');
  }),
);

it.effect("an ambiguous mention names the candidates instead of guessing", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // Two models of one name, neither a favorite: the mention cannot choose between them.
    const tied = [
      provider("dsh", [
        ["flash-a", "DeepSeek-Flash"],
        ["flash-b", "DeepSeek-Flash"],
      ]),
    ];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@deepseek-flash task"),
      {
        providers: tied,
        settings: {
          ...settings,
          favorites: [],
          providerInstances: configured(["dsh"]),
        },
      },
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
    expect(result.message).toBe(
      '"deepseek-flash" is ambiguous: dsh/DeepSeek-Flash, dsh/DeepSeek-Flash.',
    );
  }),
);

// The collaboration defaults the settings would hold for this registry.
const kimiLead = "myself/cn:kimi-k3.1-pro";
const glmWorker = "new-provider-2\\glm5.4";
const collabSettings = (override: Record<string, unknown> = {}) => {
  const { aliases: overrideAliases, ...restOverride } = override;
  return {
    ...settings,
    atMention: {
      defaultLead: { provider: "acpRegistry_kimi_code", model: kimiLead },
      defaultWorkers: [{ provider: "zcode", model: glmWorker }],
      defaultReviewer: { provider: "dsh", model: '["my","cn:deepseek-v4.1-flash"]' },
      reviewerCandidates: [{ provider: "zcode", model: glmWorker }],
      scarceModels: [],
      budget: { maxWorkers: 3, maxReviewRounds: 2, maxWallClockMinutes: 90 },
      aliases: {
        ...testAliases,
        ...(typeof overrideAliases === "object" && overrideAliases !== null
          ? (overrideAliases as Record<string, string>)
          : {}),
      },
      ...restOverride,
    },
  } as unknown as typeof settings;
};

const firstLaunch = (launched: Launched[]) => {
  expect(launched).toHaveLength(1);
  return launched[0]!;
};
/** The preamble is wrapped at a fixed width, so a test reads it with its line breaks collapsed. */
const unwrapped = (text: string) => text.replace(/\s+/gu, " ");

/**
 * How the preamble names a model the lead is to start a worker on, one line per model. It is
 * built the way the preamble builds it, so a model id's backslashes and quotes come out alike.
 */
const workerLine = (instanceId: string, model: string) =>
  `- { providerInstanceId: ${JSON.stringify(instanceId)}, model: ${JSON.stringify(model)}, options: `;

it.effect("`@@ @kimi @ds task` starts one lead thread on the first model, with the rules", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi @ds Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    const lead = firstLaunch(launched);
    expect(lead.modelSelection).toEqual({
      instanceId: "acpRegistry_kimi_code",
      model: kimiLead,
    });
    // The lead is told which models to start workers on, and gets the task with its mentions off.
    expect(lead.text).toContain(workerLine("dsh", '["my","cn:deepseek-v4.1-flash"]'));
    expect(lead.text).toContain("TRIAGE:");
    expect(lead.text.endsWith("\nAdd a logout button")).toBe(true);
    expect(lead.group?.id).toMatch(/^collab-/);
  }),
);

it.effect("a collaboration's lead thread carries the tag the server limits workers by", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    // The server counts the tasks started under the tagged lead against the budget.
    expect(launched[0]?.tags).toEqual(["atMention.collab"]);
  }),
);

it.effect("an `@` fan-out thread is left untagged, as the limit is a collaboration's", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@glm @dsh Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    // Only a collaboration lead is held to the budget; a fan-out thread starts no workers.
    expect(launched.map((entry) => entry.tags)).toEqual([undefined, undefined]);
  }),
);

it.effect("`@@ task` takes the lead and the workers from the settings", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    const lead = firstLaunch(launched);
    expect(lead.modelSelection.model).toBe(kimiLead);
    expect(lead.text).toContain(workerLine("zcode", glmWorker));
    expect(lead.text.endsWith("\nAdd a logout button")).toBe(true);
  }),
);

it.effect("`@@ @ds task` keeps the named lead and fills the workers from the settings", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @ds Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    const lead = firstLaunch(launched);
    expect(lead.modelSelection.instanceId).toBe("dsh");
    expect(lead.text).toContain(workerLine("zcode", glmWorker));
  }),
);

it.effect("`@@glm @ds task` names the lead in the marker's own token", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@glm @ds Add a logout button"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    const lead = firstLaunch(launched);
    expect(lead.modelSelection).toEqual({ instanceId: "zcode", model: glmWorker });
    expect(lead.text).toContain(workerLine("dsh", '["my","cn:deepseek-v4.1-flash"]'));
  }),
);

it.effect("the budget reaches the lead's rules", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi @ds task"),
      {
        providers,
        settings: collabSettings({
          budget: { maxWorkers: 1, maxReviewRounds: 0, maxWallClockMinutes: 20 },
        }),
      },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).toContain("Start at most 1 workers in the whole collaboration");
    expect(text).toContain("for at most 0 rounds");
    expect(text).toContain("run for 20 minutes");
  }),
);

it.effect("the lead names the reviewer, a model no worker wrote on", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      // The configured reviewer (DeepSeek) is also a worker here, so a listed candidate reviews.
      launchInput("@@ @kimi @ds task"),
      { providers, settings: collabSettings() },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    // The review names its model between two fixed sentences. It is the first listed
    // candidate, GLM, and not DeepSeek, which is a worker here.
    const from = text.indexOf("- M: have the change reviewed");
    const review = text.slice(from, text.indexOf("- L: have every part reviewed"));
    expect(from).toBeGreaterThan(0);
    expect(review).toContain(`Reviewer: { ${workerLine("zcode", glmWorker).slice(4)}`);
    expect(review).not.toContain("DeepSeek");
    expect(review).not.toContain('"dsh"');
  }),
);

it.effect("a model that is not a reviewer candidate never reviews by default", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      // The configured reviewer is a worker, and no model is listed as a candidate, although
      // Kimi and GLM here are enabled and differ from the worker.
      launchInput("@@ @kimi @ds task"),
      { providers, settings: collabSettings({ reviewerCandidates: [] }) },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).toContain("Review it yourself");
    expect(text).not.toContain("start the review with `delegate_task`");
  }),
);

it.effect("a listed candidate that is not enabled is skipped", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi @ds task"),
      {
        providers,
        settings: collabSettings({
          reviewerCandidates: [
            { provider: "cursor", model: "some-model" },
            { provider: "zcode", model: glmWorker },
          ],
        }),
      },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    // The review names its model between two fixed sentences: the second listed candidate,
    // GLM, because the first, Cursor, is not enabled.
    const from = text.indexOf("- M: have the change reviewed");
    const review = text.slice(from, text.indexOf("- L: have every part reviewed"));
    expect(from).toBeGreaterThan(0);
    expect(review).toContain(`Reviewer: { ${workerLine("zcode", glmWorker).slice(4)}`);
    expect(review).not.toContain("cursor");
  }),
);

it.effect("with no model a worker did not use, the lead reviews the changes itself", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // One provider with one model: whoever reviews wrote the change.
    const solo = provider("solo", [["only-model", "Only Model"]]);
    yield* AtMentionIntake.handleLaunch(
      // The same model leads and writes: there is no other model to review.
      launchInput("@@ @only-model @only-model task"),
      {
        providers: [solo],
        settings: {
          ...collabSettings({ defaultReviewer: { provider: "solo", model: "only-model" } }),
          providerInstances: configured(["solo"]),
        },
      },
      recordingLaunch(launched),
    );
    expect(firstLaunch(launched).text).toContain("Review it yourself");
  }),
);

it.effect("a `@@` message with no lead to use launches nothing and says how to name one", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // Unreadable settings leave no default lead to fall back on.
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers, settings: undefined },
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
    expect(result.message).toContain("default lead");
  }),
);

it.effect("a default lead that is not enabled is not used", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers, settings: collabSettings({ defaultLead: { provider: "cursor", model: "m" } }) },
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
  }),
);

it.effect("a `model:` token from the composer menu resolves to that exact model", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("model:acpRegistry_kimi_code/myself/cn:kimi-k3.1-pro Summarize the spec"),
      mention,
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection).toEqual({
      instanceId: "acpRegistry_kimi_code",
      model: "myself/cn:kimi-k3.1-pro",
    });
    expect(launched[0]!.text).toBe("Summarize the spec");
  }),
);

it.effect("a disabled provider is not a candidate", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const disabled = {
      ...mention,
      providers: providers.map((entry) =>
        entry.instanceId === "dsh" ? { ...entry, enabled: false } : entry,
      ),
    };
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@ds task"),
      disabled,
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
  }),
);

it.effect("a lead whose usage is spent starts on its fallback instead", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // The lead's 5-hour window is past 75%, and its rule names another model to go to.
    const spent = providers.map((entry) =>
      entry.instanceId === "acpRegistry_kimi_code"
        ? {
            ...entry,
            usageLimits: {
              checkedAt: "2026-12-20T03:55:00.000Z",
              windows: [
                {
                  id: "primary",
                  kind: "session" as const,
                  label: "5 hour limit",
                  usedPercent: 80,
                  windowDurationMins: 300,
                  resetsAt: "2999-01-01T06:00:00.000Z",
                },
              ],
            },
          }
        : entry,
    );
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      {
        providers: spent,
        settings: {
          ...collabSettings(),
          usageLimitFallbacks: [
            { from: "acpRegistry_kimi_code", to: { provider: "zcode", model: glmWorker } },
          ],
        } as never,
      },
      recordingLaunch(launched),
    );
    // The collaboration starts on the model with allowance left, not on the spent first choice.
    expect(launched[0]!.modelSelection).toEqual({ instanceId: "zcode", model: glmWorker });
  }),
);

it.effect("a worker whose usage is spent is listed with why, for the lead to leave out", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const spent = providers.map((entry) =>
      entry.instanceId === "zcode"
        ? {
            ...entry,
            usageLimits: {
              checkedAt: "2026-12-20T03:55:00.000Z",
              windows: [
                {
                  id: "primary",
                  kind: "session" as const,
                  label: "5 hour limit",
                  usedPercent: 80,
                  windowDurationMins: 300,
                  resetsAt: "2999-01-01T06:00:00.000Z",
                },
              ],
            },
          }
        : entry,
    );
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers: spent, settings: collabSettings() },
      recordingLaunch(launched),
    );
    // The model stays in the preamble with its reason, so the lead does not start work on it.
    expect(launched[0]!.text).toContain("- not now: usage 80% in 5 hour limit");
  }),
);

it.effect("unreadable settings only cost the favorites", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi k3.1 task"),
      { providers, settings: undefined },
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection.model).toBe("myself/cn:kimi-k3.1-pro");
  }),
);

// A scarce model: Antigravity's Claude. The tests below give it Kimi as the coordinator.
const scarceProviders = [
  ...providers,
  provider("antigravity", [
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["gemini-4-neon", "Gemini 4 Neon"],
  ]),
];
const scarceSettings = (override: Record<string, unknown> = {}) =>
  ({
    ...collabSettings({
      scarceModels: ["antigravity:claude-*"],
      defaultCoordinator: { provider: "acpRegistry_kimi_code", model: kimiLead },
      ...override,
    }),
    // The Antigravity provider has to be configured, or it reads as disabled.
    providerInstances: configured([...providers.map((entry) => entry.instanceId), "antigravity"]),
  }) as unknown as typeof settings;
const scarceMention = (override: Record<string, unknown> = {}) => ({
  providers: scarceProviders,
  settings: scarceSettings(override),
});

it.effect("a scarce lead only plans and is handed the task for the coordinator", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention(),
      recordingLaunch(launched),
    );
    const lead = firstLaunch(launched);
    // The scarce model is still the lead: it is spent on the plan only.
    expect(lead.modelSelection).toEqual({ instanceId: "antigravity", model: "claude-opus-5-5" });
    const text = unwrapped(lead.text);
    expect(text).toContain("on a model with a small allowance, so you only plan");
    expect(text).toContain("start exactly one task with `delegate_task`");
    expect(text).toContain("After the user has approved the plan");
    // The message carries the task the lead hands over, addressed to the coordinator.
    expect(text).toContain("## The task text to hand over");
    expect(text).toContain("You are the coordinator of a collaboration that another model planned");
    expect(text).toContain(workerLine("acpRegistry_kimi_code", kimiLead).slice(4));
  }),
);

it.effect("the scarce lead and the coordinator are told one and the same plan folder", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention(),
      recordingLaunch(launched),
    );
    const text = firstLaunch(launched).text;
    // Where the lead writes the plan, and where the coordinator is told to read it from.
    const writes = /Write the plan into `([^`]+)\/PLAN\.md`/u.exec(text);
    const reads = /First read the plan in full: `([^`]+)\/PLAN\.md`/u.exec(text);
    expect(writes).not.toBeNull();
    expect(reads).not.toBeNull();
    expect(reads![1]).toBe(writes![1]);
    expect(writes![1]).toMatch(/^~\/\.t3\/collab\/plan-[a-z0-9-]+$/u);
  }),
);

it.effect("a lead whose model is not scarce runs the collaboration itself", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi Add a logout button"),
      scarceMention(),
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).toContain("You plan, delegate, verify and");
    expect(text).not.toContain("so you only plan");
    expect(text).not.toContain("## The task text to hand over");
  }),
);

it.effect("a scarce model that is not the lead does not make the lead plan only", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // Antigravity's Gemini is not in the scarce list, and Claude is a worker here.
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi @claude Add a logout button"),
      scarceMention(),
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).toContain("You plan, delegate, verify and");
    expect(text).not.toContain("so you only plan");
  }),
);

it.effect("a scarce lead runs the collaboration itself when no coordinator is set", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // A plan with nobody to carry it out would leave the task undone, so the lead is not
    // told to plan only.
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention({ defaultCoordinator: undefined }),
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).toContain("You plan, delegate, verify and");
    expect(text).not.toContain("so you only plan");
  }),
);

it.effect("a coordinator that is the lead's own model does not take over", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention({ defaultCoordinator: { provider: "antigravity", model: "claude-opus-5-5" } }),
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).not.toContain("so you only plan");
  }),
);

it.effect("a coordinator that is not enabled does not take over", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention({ defaultCoordinator: { provider: "cursor", model: "some-model" } }),
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    expect(text).not.toContain("so you only plan");
  }),
);

it.effect("with the feature off, a leading `@` is sent as plain text", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds Add a logout button"),
      { providers, settings: collabSettings({ enabled: false }) },
      recordingLaunch(launched),
    );
    // One thread, on the model the client chose, with the message as it was typed.
    expect(launched).toHaveLength(1);
    expect(launched[0]!.modelSelection).toEqual({
      instanceId: "dsh",
      model: "deepseek-v4.1-flash",
    });
    expect(launched[0]!.text).toBe("@kimi @ds Add a logout button");
    expect(launched[0]!.group).toBeUndefined();
  }),
);

it.effect("with the feature off, `@@` is sent as plain text", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      { providers, settings: collabSettings({ enabled: false }) },
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]!.text).toBe("@@ Add a logout button");
  }),
);

it.effect("an alias of the user's own names a model the built-in ones do not", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      // `xiaomi` is not a built-in alias; the user's table adds it for a provider.
      launchInput("@xiaomi Add a logout button"),
      { providers, settings: collabSettings({ aliases: { xiaomi: "dsh" } }) },
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]!.modelSelection.instanceId).toBe("dsh");
    expect(launched[0]!.text).toBe("Add a logout button");
  }),
);

it.effect("an alias of the user's that has a built-in name replaces it", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      // Built in, `ds` is DeepSeek; the user's table points it at Kimi instead.
      launchInput("@ds Add a logout button"),
      { providers, settings: collabSettings({ aliases: { ds: "acpRegistry_kimi_code" } }) },
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection.instanceId).toBe("acpRegistry_kimi_code");
  }),
);

it.effect("the built-in aliases stay when the user's table names other words", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@ds Add a logout button"),
      { providers, settings: collabSettings({ aliases: { xiaomi: "dsh" } }) },
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection.instanceId).toBe("dsh");
  }),
);

// The user's arrangement: the main coding runs on GLM-5.3-Flash until a message names GLM 5.4.
const glmFlash = "new-provider-2\\GLM-5.3-Flash";
const flashSettings = (override: Record<string, unknown> = {}) =>
  collabSettings({
    defaultWorkers: [{ provider: "zcode", model: glmFlash }],
    ...override,
  });

it.effect("a request for the main model names the workers where the message names none", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 主力模型用 glm5.4 帮我加一个登出按钮"),
      { providers, settings: flashSettings() },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    // GLM 5.4 is the worker, not the default GLM-5.3-Flash.
    expect(text).toContain(workerLine("zcode", glmWorker));
    expect(text).not.toContain(workerLine("zcode", glmFlash));
    // The request's words are not part of the task the lead reads.
    expect(text.endsWith("帮我加一个登出按钮")).toBe(true);
    expect(text).not.toContain("主力模型用");
  }),
);

it.effect("without a request the workers are the ones the settings name", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 帮我加一个登出按钮"),
      { providers, settings: flashSettings() },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    // Only the worker list is read, as GLM 5.4 may be named elsewhere as a reviewer candidate.
    const workersList = text.slice(
      text.indexOf("## 4. Delegate"),
      text.indexOf("## 5. What to do after the workers finish"),
    );
    expect(workersList).toContain(workerLine("zcode", glmFlash));
    expect(workersList).not.toContain(workerLine("zcode", glmWorker));
  }),
);

it.effect("an `@` mention of a worker comes before a request for the main model", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @kimi @ds 主力模型用 glm5.4 帮我加一个登出按钮"),
      { providers, settings: flashSettings() },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    // Only the worker list is read here: GLM 5.4 is also a reviewer candidate in these settings,
    // so it may be named under the review without being a worker.
    const workersList = text.slice(
      text.indexOf("## 4. Delegate"),
      text.indexOf("## 5. What to do after the workers finish"),
    );
    expect(workersList).toContain(workerLine("dsh", '["my","cn:deepseek-v4.1-flash"]'));
    expect(workersList).not.toContain(workerLine("zcode", glmWorker));
  }),
);

it.effect("a request that names no enabled model launches nothing and says so", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const result = yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 主力模型用 nosuchmodel 帮我加一个登出按钮"),
      { providers, settings: flashSettings() },
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(result._tag).toBe("AtMentionResolveError");
    expect(result.message).toContain("nosuchmodel");
  }),
);

it.effect("a request on a plain `@` message changes nothing", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    // The request is read for a collaboration only; on a fan-out it stays part of the text.
    yield* AtMentionIntake.handleLaunch(
      launchInput("@ds 主力模型用 glm5.4 帮我加一个登出按钮"),
      { providers, settings: flashSettings() },
      recordingLaunch(launched),
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]!.modelSelection.instanceId).toBe("dsh");
    expect(launched[0]!.text).toBe("主力模型用 glm5.4 帮我加一个登出按钮");
  }),
);

// The user's settings: GLM 5.4 is named as a reviewer candidate with its thinking effort set.
const high = { id: "thought", value: "high" };
const settingsNamingGlm54 = flashSettings({
  reviewerCandidates: [{ provider: "zcode", model: glmWorker, options: [high] }],
});

it.effect("a requested model runs with the options the settings set for it", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 主力模型用 glm5.4 帮我加一个登出按钮"),
      { providers, settings: settingsNamingGlm54 },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    const workersList = text.slice(
      text.indexOf("## 4. Delegate"),
      text.indexOf("## 5. What to do after the workers finish"),
    );
    // The worker is GLM 5.4, and it keeps the effort set for it instead of the model's default.
    expect(workersList).toContain(
      `model: ${JSON.stringify(glmWorker)}, options: ${JSON.stringify([high])}`,
    );
  }),
);

it.effect("a requested model the settings do not name runs with its own default", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 主力模型用 glm5.4 帮我加一个登出按钮"),
      // Here the settings name GLM 5.4 nowhere, so there are no options to keep.
      { providers, settings: flashSettings({ reviewerCandidates: [] }) },
      recordingLaunch(launched),
    );
    const text = unwrapped(firstLaunch(launched).text);
    const workersList = text.slice(
      text.indexOf("## 4. Delegate"),
      text.indexOf("## 5. What to do after the workers finish"),
    );
    expect(workersList).toContain(`model: ${JSON.stringify(glmWorker)}, options: []`);
  }),
);

it.effect("a scarce lead is tagged with COLLAB_SCARCE_LEAD_TAG instead of COLLAB_LEAD_TAG", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ @claude Add a logout button"),
      scarceMention(),
      recordingLaunch(launched),
    );
    expect(launched[0]!.tags).toEqual(["atMention.collab.scarce"]);
  }),
);

it.effect("fan-out derives distinct messageIds and worktree branch names for sibling threads", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds Review auth", {
        threadId: "client-thread-1",
        messageId: "msg-1",
        workspaceStrategy: { type: "worktree", baseRef: "main", branch: "feat/auth" },
      }),
      mention,
      recordingLaunch(launched),
    );
    expect(launched.map((entry) => entry.messageId)).toEqual(["msg-1", "msg-1:at:1"]);
    expect(launched.map((entry) => entry.workspaceStrategy)).toEqual([
      { type: "worktree", baseRef: "main", branch: "feat/auth" },
      { type: "worktree", baseRef: "main", branch: "feat/auth-at-1" },
    ]);
  }),
);

it.effect("fan-out rejects pending upload attachments cleanly before launching Thread 0", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const pendingAttachment: ChatAttachment = {
      type: "image",
      id: createPendingAttachmentId(),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };
    const error = yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds Describe this", {
        threadId: "client-thread-1",
        attachments: [pendingAttachment],
      }),
      mention,
      recordingLaunch(launched),
    ).pipe(Effect.flip);
    expect(launched).toEqual([]);
    expect(error._tag).toBe("AtMentionResolveError");
    expect(error.message).toContain("Uploaded attachments");
  }),
);

it.effect("long commandIds sharing a 48-char prefix produce distinct group ids", () =>
  Effect.gen(function* () {
    const prefix = "orchestration-launch-very-long-shared-client-prefix-00000";
    const first: Launched[] = [];
    const second: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds First", { commandId: `${prefix}-1` }),
      mention,
      recordingLaunch(first),
    );
    yield* AtMentionIntake.handleLaunch(
      launchInput("@kimi @ds Second", { commandId: `${prefix}-2` }),
      mention,
      recordingLaunch(second),
    );
    expect(first[0]!.group?.id).not.toBe(second[0]!.group?.id);
  }),
);

it.effect("byUsage skips disabled fallback providers instead of rejecting the collab launch", () =>
  Effect.gen(function* () {
    const launched: Launched[] = [];
    const spent = providers.map((entry) =>
      entry.instanceId === "acpRegistry_kimi_code"
        ? {
            ...entry,
            usageLimits: {
              checkedAt: "2026-12-20T03:55:00.000Z",
              windows: [
                {
                  id: "primary",
                  kind: "session" as const,
                  label: "5h",
                  usedPercent: 95,
                  windowDurationMins: 300,
                  resetsAt: "2999-01-01T06:00:00.000Z",
                },
              ],
            },
          }
        : entry,
    );
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ Add a logout button"),
      {
        providers: spent,
        settings: {
          ...collabSettings(),
          usageLimitFallbacks: [
            {
              from: "acpRegistry_kimi_code",
              to: { provider: "cursor", model: "disabled-model" },
              // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema uses `then` for chained fallbacks.
              then: [{ provider: "zcode", model: glmWorker }],
            },
          ],
        } as never,
      },
      recordingLaunch(launched),
    );
    expect(launched[0]!.modelSelection).toEqual({ instanceId: "zcode", model: glmWorker });
  }),
);

it.effect("preserves mention effort and complexWorker options", () =>
  Effect.gen(function* () {
    const providersWithDescriptors = providers.map((entry) =>
      entry.instanceId === "zcode"
        ? ({
            ...entry,
            models: entry.models.map((m) => ({
              ...m,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "thought",
                    label: "Thought",
                    type: "select",
                    role: "reasoning",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            })),
          } as unknown as ServerProvider)
        : entry,
    );
    const fanoutLaunched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@glm:high Audit this"),
      { providers: providersWithDescriptors, settings },
      recordingLaunch(fanoutLaunched),
    );
    expect(fanoutLaunched[0]!.modelSelection.options).toEqual([{ id: "thought", value: "high" }]);

    const complexLaunched: Launched[] = [];
    yield* AtMentionIntake.handleLaunch(
      launchInput("@@ 主力模型用 glm5.4 Audit this"),
      {
        providers,
        settings: flashSettings({
          reviewerCandidates: [],
          complexWorker: { provider: "zcode", model: glmWorker, options: [high] },
        }),
      },
      recordingLaunch(complexLaunched),
    );
    const workersList = unwrapped(complexLaunched[0]!.text).slice(
      unwrapped(complexLaunched[0]!.text).indexOf("## 4. Delegate"),
      unwrapped(complexLaunched[0]!.text).indexOf("## 5. What to do after the workers finish"),
    );
    expect(workersList).toContain(
      `model: ${JSON.stringify(glmWorker)}, options: ${JSON.stringify([high])}`,
    );
  }),
);

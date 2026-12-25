/** The models one `@@` collaboration runs with, each in the shape a launch's selection takes. */
import type { AtMentionTarget } from "./atMention.ts";

/**
 * How big a task is, as the lead judges it at triage. The tier decides which steps of a
 * collaboration happen at all, so a small task is not put through a large one's process.
 */
export type CollabTier = "S" | "M" | "L";

/**
 * One line a lead can copy into a delegated task's `target` for a model: its provider, its model
 * and the options the settings set for it, such as its thinking effort. The options are spelled
 * out even when there are none, so a model's default effort is never raised by accident.
 */
const targetOf = (target: AtMentionTarget): string =>
  `providerInstanceId: ${JSON.stringify(target.instanceId)}, model: ${JSON.stringify(target.model)}, options: ${JSON.stringify(target.options ?? [])}`;

/** A model workers may run on, and whether it is to be used in this collaboration. */
export interface WorkerChoice {
  readonly target: AtMentionTarget;
  /** Why the model is left out of this collaboration, such as its spent usage. */
  readonly unavailable?: string | undefined;
}

export interface CollabRoles {
  readonly lead: AtMentionTarget;
  /** The models the lead may start workers on, each with why it is not to be used now, if so. */
  readonly workers: ReadonlyArray<WorkerChoice>;
  /** Reviews every worker's change. `undefined` when no model differs from the workers'. */
  readonly reviewer: AtMentionTarget | undefined;
  /** Does the main work of a large task. Absent leaves it to the workers. */
  readonly complexWorker?: AtMentionTarget | undefined;
}

export interface CollabBudget {
  readonly maxWorkers: number;
  readonly maxReviewRounds: number;
  readonly maxWallClockMinutes: number;
}

/**
 * A collaboration's shared folder, where the lead's plan and the workers' decisions live. It is
 * relative to the user's home, never to the project, so a collaboration leaves no file in the
 * user's repository.
 */
export const COLLAB_FOLDER = "~/.t3/collab";

/**
 * Tags for `@@` collaboration threads. The server uses them to enforce plan approval, scarce-lead
 * single handoff, and worker budgets without leaking lead tags onto delegated workers.
 */
export const COLLAB_LEAD_TAG = "atMention.collab";
export const COLLAB_SCARCE_LEAD_TAG = "atMention.collab.scarce";
export const COLLAB_COORDINATOR_TAG = "atMention.collab.coordinator";
export const COLLAB_ALL_TAGS = [
  COLLAB_LEAD_TAG,
  COLLAB_SCARCE_LEAD_TAG,
  COLLAB_COORDINATOR_TAG,
] as const;

/** One line the lead is told to end its plan with, so the user knows a reply approves it. */
export const PLAN_PENDING_LINE =
  "The user approves the plan by replying to it. Until they reply, no task can be started.";

/** What each tier asks of the lead. */
const TIERS: ReadonlyArray<readonly [CollabTier, string]> = [
  ["S", "one small change with no design decision in it"],
  ["M", "the default when unsure: some design, or a few files"],
  ["L", "only when the work splits into parts that change no file in common"],
];

export function isCollabTier(value: unknown): value is CollabTier {
  return value === "S" || value === "M" || value === "L";
}

/** The first line a lead must answer with: the tier and one sentence on why. */
const TRIAGE_LINE =
  "Start with the first line of your reply in the form `TRIAGE: S`, `TRIAGE: M` or `TRIAGE: L`, then one sentence on why.";

/**
 * Reads the tier a lead answered with. The lead is told to start its reply with it, so only the
 * first line is read. Undefined when the reply does not start with a tier.
 */
export function readTriage(reply: string): CollabTier | undefined {
  const match = /^\s*(?:[`*_#]+\s*)?TRIAGE\s*[:：]\s*([SML])\b/iu.exec(reply);
  return match === null ? undefined : (match[1]!.toUpperCase() as CollabTier);
}

/**
 * The instructions put before the user's task in a collaboration lead's first message. They ask
 * the lead to judge the task's size first, and then to do only what that size needs.
 */
export function collabPreamble(roles: CollabRoles, budget: CollabBudget): string {
  const lines: string[] = [
    "You are the lead of a collaboration on the task below. You plan, delegate, verify and",
    "merge; you do not write the task's code yourself.",
    "",
    "## 1. Judge the task's size",
    ...TIERS.map(([tier, text]) => `- ${tier}: ${text}.`),
    "Do not split work whose parts share a file. Do not judge a task large to be safe: a task",
    "that turns out larger than you judged is raised to the next tier later.",
    TRIAGE_LINE,
    "",
    "## 2. Ask before you act",
    "Before any work starts, list every decision that is the user's to make and that you cannot",
    "make for them: a choice between ways of doing the task, a requirement the task leaves open,",
    "or a change to how something the user relies on already works. Ask all of them in one",
    "message, each with your recommended answer, and end your turn. If there is none, say so in",
    "one line and go on. Do not ask about what you can decide yourself.",
    "",
    "## 3. Plan",
    "Write the plan so the user can approve it. Keep it short: the goal, the files each part may",
    "change, and how the result is checked. Then show it to the user and end your turn. Start",
    `workers only after the user has approved it. ${PLAN_PENDING_LINE}`,
    `Write the plan to \`${COLLAB_FOLDER}/<id>/PLAN.md\`.`,
    "",
    ...workRules(roles, budget),
    "",
    "## The user's task",
  ];
  return lines.join("\n");
}

/**
 * The rules from delegating to the final report, for whoever starts the workers. The lead's
 * preamble carries them after its own sizing, asking and planning; the coordinator's task
 * carries them alone, as the plan it works from was already judged and approved.
 */
function workRules(
  roles: CollabRoles,
  budget: CollabBudget,
  runFolder: string = `${COLLAB_FOLDER}/<id>`,
): string[] {
  const reviewer = roles.reviewer === undefined ? undefined : `{ ${targetOf(roles.reviewer)} }`;
  return [
    "## 4. Delegate",
    "Give each worker its part by `delegate_task`. Its `task` is a spec: goal, why, allowed and",
    "forbidden files, the interfaces it depends on, what to accept as done and how to verify.",
    "Tell it to read the plan first.",
    "Pass each model as the task's `target` with its `providerInstanceId`, `model` and `options`",
    "exactly as given, so it keeps the thinking effort set for it.",
    "- Workers, for a task judged S or M. When more than one is listed, choose one for each",
    "part of the work by what the part needs, and give the others no part:",
    ...roles.workers.map((worker) =>
      worker.unavailable === undefined
        ? `  - { ${targetOf(worker.target)} }`
        : `  - { ${targetOf(worker.target)} } - not now: ${worker.unavailable}`,
    ),
    ...(roles.complexWorker === undefined
      ? []
      : [
          "- The model for a task judged L, or for one that grew larger than M:",
          `  - { ${targetOf(roles.complexWorker)} }`,
        ]),
    `Start at most ${budget.maxWorkers} workers in the whole collaboration.`,
    "`delegate_task` returns at once. End your turn after you start workers; each one wakes you",
    "when it finishes. Do not poll a running worker. On each wake, read the result, then stop and",
    "wait again unless every worker you started has finished.",
    "",
    "## 5. What to do after the workers finish",
    "The tier decides this. Do only what the tier asks.",
    "- S: check the change against what was asked. No reviewer is started.",
    ...(reviewer === undefined
      ? [
          "- M: no distinct reviewer model is available. Review it yourself, reporting only blocking",
          "  problems, each with `file:line` or the command output that shows it. A worker whose",
          `  change is sent back fixes it, for at most ${budget.maxReviewRounds} rounds.`,
        ]
      : [
          "- M: have the change reviewed by the reviewer below. It reports only blocking problems, each",
          "  with `file:line` or the command output that shows it. A worker whose change is sent back",
          `  fixes it, for at most ${budget.maxReviewRounds} rounds.`,
          `  Reviewer: ${reviewer}`,
        ]),
    "- L: have every part reviewed the same way, then merge the accepted parts one at a time, in",
    "  the order they depend on each other.",
    "Run the checks that suit the change: for a small change, the tests of what it touches; for a",
    "larger one, the project's type check, lint and tests.",
    "",
    "## 6. Report",
    "In your last reply, report what you were asked to decide, the tier and why, what each worker",
    "did, and anything left for the user. For a task judged L, also write that report to",
    `\`${runFolder}/RUN.md\`.`,
    `Stop and report to the user if the collaboration has run for ${budget.maxWallClockMinutes}`,
    "minutes, or if a part fails review at its round limit.",
  ];
}

/**
 * Instructions for a scarce lead: judge the task, ask user decisions, write the plan to
 * `planFolder`, and hand execution to `coordinator` once the user approves.
 */
export function scarceLeadPreamble(
  coordinator: AtMentionTarget,
  budget: CollabBudget,
  planFolder: string,
): string {
  const lines: string[] = [
    "You are the lead of a collaboration on the task below, on a model with a small allowance,",
    "so you only plan. You judge the task, ask the user what only they can decide, and write the",
    "plan; the user approves it, and another model then runs the collaboration.",
    "",
    "## 1. Judge the task's size",
    ...TIERS.map(([tier, text]) => `- ${tier}: ${text}.`),
    "Do not split work whose parts share a file.",
    TRIAGE_LINE,
    "",
    "## 2. Ask before you act",
    "Before any work starts, list every decision that is the user's to make and that you cannot",
    "make for them. Ask all of them in one message, each with your recommended answer, and end",
    "your turn. If there is none, say so in one line and go on.",
    "",
    "## 3. Plan",
    `Write the plan into \`${planFolder}/PLAN.md\`. Include the triage tier (S, M, or L), the goal,`,
    "the files each part may change, and how the result is checked. Keep it short. Show it to the",
    "user and end your turn.",
    PLAN_PENDING_LINE,
    "",
    "## 4. Hand over",
    "After the user has approved the plan, start exactly one task with `delegate_task`, on the",
    "model named below, with the task text given below. That model reads your plan and runs the",
    "rest of the collaboration. Then end your turn at once. You are not woken when it finishes;",
    "do not wait for it and do not check on it.",
    `Stop and report to the user if the plan cannot be written, or if you have used more than ${budget.maxWallClockMinutes} minutes.`,
    "",
    "## The model to hand over to",
    `Pass it as the task's \`target\`: { ${targetOf(coordinator)} }.`,
  ];
  return lines.join("\n");
}

/**
 * The task the scarce lead hands to the coordinator: it carries the collaboration's rules, so the
 * coordinator runs the rest of the collaboration the way a lead with a full allowance would.
 */
export function coordinatorHandoffTask(
  roles: CollabRoles,
  budget: CollabBudget,
  planFolder: string,
): string {
  return [
    "You are the coordinator of a collaboration that another model planned and the user",
    "approved. You run the rest of it as its lead would. You delegate, verify and merge; you do",
    "not write the task's code yourself.",
    `First read the plan in full: \`${planFolder}/PLAN.md\`. Follow it; change it only if it`,
    `cannot be followed, and record any such change in \`${planFolder}/DECISIONS.md\`.`,
    "The plan names the tier the lead judged the task at. Do what that tier asks below.",
    "",
    ...workRules(roles, budget, planFolder),
    "",
    "## The user's task",
  ].join("\n");
}

/** A message with the words that name the main model taken out of it. */
export interface MainModelRequest {
  /** The model the user asked for, as they wrote it; undefined when they named none. */
  readonly model: string | undefined;
  /** The message without those words, ready to be read as ever. */
  readonly text: string;
}

const ZH_MAIN_MODEL_PHRASES = ["主力模型用", "主力用", "用主力模型", "编码模型用", "执行模型用"];

const EN_MAIN_MODEL_PHRASES = ["main model", "primary model", "coding model", "worker model"];

// Anchored at the token right after the gap; Chinese is rejected so prose is never captured.
const MAIN_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/\\-]*/u;
const ZH_MAIN_MODEL_GAP = /^[\s:：=]*(?:use\s+)?/iu;
// English phrases require `:`, `：`, `=`, or `use` so prose like "main model chooses" is ignored.
const EN_MAIN_MODEL_GAP = /^(?:\s*[:：=]\s*|\s+use\s+)/iu;

function trimTrailingModelPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && ".:;!?/\\".includes(raw[end - 1]!)) end -= 1;
  return raw.slice(0, end);
}

function matchMainModelAt(
  text: string,
  phraseStart: number,
  phraseEnd: number,
  gapPattern: RegExp,
): MainModelRequest | undefined {
  const rest = text.slice(phraseEnd);
  const gapMatch = gapPattern.exec(rest);
  if (gapMatch === null) return undefined;
  const gap = gapMatch[0].length;
  const rawName = MAIN_MODEL_NAME.exec(rest.slice(gap))?.[0];
  if (rawName === undefined) return undefined;
  const name = trimTrailingModelPunctuation(rawName);
  if (name.length === 0) return undefined;
  const start = phraseEnd + gap;
  const before = text.slice(0, phraseStart);
  const after = text.slice(start + name.length);
  return { model: name, text: `${before.trimEnd()} ${after.trimStart()}`.trim() };
}

/**
 * Extracts a main-model override (e.g. `主力模型用 glm5.4`, `main model: glm5.4`) from a message.
 * Phrases not followed by a delimited ASCII model name are left untouched as user prose.
 */
export function takeMainModelRequest(text: string): MainModelRequest {
  for (const phrase of ZH_MAIN_MODEL_PHRASES) {
    let from = text.indexOf(phrase);
    while (from >= 0) {
      const matched = matchMainModelAt(text, from, from + phrase.length, ZH_MAIN_MODEL_GAP);
      if (matched !== undefined) return matched;
      from = text.indexOf(phrase, from + phrase.length);
    }
  }
  for (const phrase of EN_MAIN_MODEL_PHRASES) {
    const pattern = new RegExp(`\\b${phrase.replace(/\s+/gu, "\\s+")}\\b`, "giu");
    for (const match of text.matchAll(pattern)) {
      const matched = matchMainModelAt(
        text,
        match.index,
        match.index + match[0].length,
        EN_MAIN_MODEL_GAP,
      );
      if (matched !== undefined) return matched;
    }
  }
  return { model: undefined, text };
}

import { describe, expect, it } from "vite-plus/test";

import type { AtMentionTarget } from "./atMention.ts";
import {
  COLLAB_ALL_TAGS,
  COLLAB_COORDINATOR_TAG,
  COLLAB_FOLDER,
  COLLAB_LEAD_TAG,
  COLLAB_SCARCE_LEAD_TAG,
  collabPreamble,
  coordinatorHandoffTask,
  isCollabTier,
  readTriage,
  takeMainModelRequest,
  scarceLeadPreamble,
} from "./atMentionCollab.ts";

const opus: AtMentionTarget = {
  instanceId: "antigravity",
  model: "claude-opus-5-5",
};
const glm: AtMentionTarget = { instanceId: "zcode", model: "new-provider-2\\glm5.4" };
const neon: AtMentionTarget = { instanceId: "antigravity", model: "gemini-4-neon" };
const deepseek: AtMentionTarget = {
  instanceId: "dsh",
  model: '["my","cn:deepseek-v4.1-flash"]',
};
const budget = { maxWorkers: 3, maxReviewRounds: 2, maxWallClockMinutes: 90 };

/** A worker the lead may start a task on, with nothing against using it. */
const worker = (target: AtMentionTarget) => ({ target });

/** The preamble is wrapped at a fixed width, so a check reads it with its line breaks collapsed. */
const unwrapped = (text: string) => text.replace(/\s+/gu, " ");

describe("collabPreamble", () => {
  it("asks the lead to judge the task's size before anything else", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    // Sizing comes first, before asking, planning and delegating.
    const size = text.indexOf("## 1. Judge the task's size");
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(text.indexOf("## 2. Ask before you act"));
    expect(size).toBeLessThan(text.indexOf("## 3. Plan"));
    expect(size).toBeLessThan(text.indexOf("## 4. Delegate"));
    for (const tier of ["- S:", "- M:", "- L:"]) expect(text).toContain(tier);
    expect(text).toContain("`TRIAGE: S`, `TRIAGE: M` or `TRIAGE: L`");
  });

  it("has the tier decide what happens after the workers finish", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(text).toContain("The tier decides this. Do only what the tier asks.");
    // A small task is checked and ends; no reviewer is started for it.
    expect(text).toMatch(
      /- S: check the change against what was asked\. No reviewer is started\./u,
    );
    // A review is for the middle tier only, and a merge for the large one.
    expect(text).toMatch(/- M: have the change reviewed by the reviewer below/u);
    expect(text).toMatch(/- L: have every part reviewed the same way, then merge/u);
  });

  it("scales the checks to the change instead of always running everything", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(text).toContain("Run the checks that suit the change");
    expect(text).toContain("for a small change, the tests of what it touches");
    expect(text).toContain("the project's type check, lint and tests");
  });

  it("asks the user every open decision in one message before any work starts", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    const ask = text.indexOf("## 2. Ask before you act");
    expect(ask).toBeGreaterThan(0);
    // Asking comes before planning and before any worker is started.
    expect(ask).toBeLessThan(text.indexOf("## 3. Plan"));
    expect(ask).toBeLessThan(text.indexOf("## 4. Delegate"));
    expect(text).toContain("Ask all of them in one message, each with your recommended answer");
    expect(text).toContain("Do not ask about what you can decide yourself");
    expect(text).toContain("If there is none, say so in one line and go on");
  });

  it("has the plan approved by the user before workers start", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(text).toContain("Then show it to the user and end your turn.");
    expect(text).toContain("Start workers only after the user has approved it.");
  });

  it("names each worker model as a delegate target names it", () => {
    const text = unwrapped(
      collabPreamble(
        { lead: opus, workers: [worker(glm), worker(deepseek)], reviewer: deepseek },
        budget,
      ),
    );
    // Each model is one line with its provider, model and options each quoted, so a model id
    // that holds commas or brackets is still read as one value.
    expect(text).toContain(
      '{ providerInstanceId: "zcode", model: "new-provider-2\\\\glm5.4", options: [] }',
    );
    expect(text).toContain(
      '{ providerInstanceId: "dsh", model: "[\\"my\\",\\"cn:deepseek-v4.1-flash\\"]", options: [] }',
    );
  });

  it("gives the complex-task model to the lead as the model for a large task", () => {
    const withComplex = unwrapped(
      collabPreamble(
        { lead: opus, workers: [worker(glm)], reviewer: deepseek, complexWorker: neon },
        budget,
      ),
    );
    expect(withComplex).toContain(
      "- The model for a task judged L, or for one that grew larger than M:",
    );
    expect(withComplex).toContain(
      '{ providerInstanceId: "antigravity", model: "gemini-4-neon", options: [] }',
    );
    // Without one, the lead is told nothing about a model for complex tasks.
    const without = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(without).not.toContain("gemini-4-neon");
  });

  it("marks a worker the lead is not to use now, with why", () => {
    const text = unwrapped(
      collabPreamble(
        {
          lead: opus,
          workers: [worker(glm), { target: deepseek, unavailable: "usage 82% in 5 hour limit" }],
          reviewer: undefined,
        },
        budget,
      ),
    );
    // The spent model stays listed, with its reason, so the lead chooses the other one.
    expect(text).toContain("usage 82% in 5 hour limit");
    expect(text).toMatch(/When more than one is listed, choose one for each part of the work/u);
    // A worker with nothing against it carries no reason.
    expect(text.match(/- not now:/gu)?.length).toBe(1);
  });

  it("states the budget the lead must keep", () => {
    const text = unwrapped(
      collabPreamble(
        { lead: opus, workers: [worker(glm)], reviewer: deepseek },
        { ...budget, maxWorkers: 2, maxReviewRounds: 1, maxWallClockMinutes: 30 },
      ),
    );
    expect(text).toContain("Start at most 2 workers");
    expect(text).toContain("at most 1 rounds");
    expect(text).toContain("run for 30 minutes");
  });

  it("keeps writing to the workers and reviewing to the reviewer", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(text).toContain("you do not write the task's code yourself");
    expect(text).toContain(
      'Reviewer: { providerInstanceId: "dsh", model: "[\\"my\\",\\"cn:deepseek-v4.1-flash\\"]", options: [] }',
    );
  });

  it("has the lead review a middle task itself when no model is free to review", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: undefined }, budget),
    );
    expect(text).toMatch(
      /- S: check the change against what was asked\. No reviewer is started\./u,
    );
    expect(text).not.toContain("Reviewer:");
    expect(text).not.toContain("by the reviewer below");
    expect(text).toMatch(/- M: no distinct reviewer model is available\. Review it yourself/u);
  });

  it("tells the lead to wait for each worker instead of polling", () => {
    const text = unwrapped(
      collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget),
    );
    expect(text).toContain("End your turn after you start workers");
    expect(text).toContain("Do not poll a running worker");
    expect(text).toContain("unless every worker you started has finished");
  });

  it("keeps the collaboration files out of the user's project", () => {
    // A folder inside the project shows up in the project's own git status.
    expect(COLLAB_FOLDER).not.toMatch(/^\./u);
    expect(COLLAB_FOLDER.startsWith("~/.t3/")).toBe(true);
    const text = collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget);
    expect(text).toContain(`${COLLAB_FOLDER}/<id>/PLAN.md`);
    // A run record is asked for only from a large task.
    expect(unwrapped(text)).toMatch(/For a task judged L, also write that report to/u);
  });

  it("names only the models and budget it is given", () => {
    // The lead's own model is not repeated to it, and no model of one machine is hard-coded.
    const text = collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget);
    expect(text).not.toContain(opus.model);
    expect(text).not.toContain("codex");
  });

  it("ends with the user's task heading, after the rules", () => {
    const text = collabPreamble({ lead: opus, workers: [worker(glm)], reviewer: deepseek }, budget);
    const report = text.indexOf("## 6. Report");
    const task = text.indexOf("## The user's task");
    expect(report).toBeGreaterThan(0);
    expect(task).toBeGreaterThan(report);
  });
});

describe("readTriage", () => {
  it("reads the tier a lead starts its reply with", () => {
    expect(readTriage("TRIAGE: S one small change")).toBe("S");
    expect(readTriage("triage: m Some design is needed")).toBe("M");
    expect(readTriage("  TRIAGE: L the work splits")).toBe("L");
  });

  it("is undefined when the reply does not start with a tier", () => {
    expect(readTriage("I will fix the typo.")).toBeUndefined();
    // A tier named further on, not at the start, is not the lead's answer.
    expect(readTriage("Let me see. TRIAGE: S")).toBeUndefined();
    expect(readTriage("")).toBeUndefined();
  });

  it("reads markdown-wrapped and full-width-colon triage lines", () => {
    expect(readTriage("`TRIAGE: S` tiny fix")).toBe("S");
    expect(readTriage("**TRIAGE: M** needs design")).toBe("M");
    expect(readTriage("## TRIAGE: L splits cleanly")).toBe("L");
    expect(readTriage("TRIAGE：S 只需改一行")).toBe("S");
  });

  it("tells a tier from any other value", () => {
    expect(isCollabTier("S") && isCollabTier("M") && isCollabTier("L")).toBe(true);
    expect(isCollabTier("X")).toBe(false);
    expect(isCollabTier(undefined)).toBe(false);
  });
});

describe("collab tag constants", () => {
  it("exports distinct tags for normal lead, scarce lead, and coordinator", () => {
    expect(COLLAB_LEAD_TAG).toBe("atMention.collab");
    expect(COLLAB_SCARCE_LEAD_TAG).toBe("atMention.collab.scarce");
    expect(COLLAB_COORDINATOR_TAG).toBe("atMention.collab.coordinator");
    expect(COLLAB_ALL_TAGS).toEqual([
      "atMention.collab",
      "atMention.collab.scarce",
      "atMention.collab.coordinator",
    ]);
  });
});

describe("scarceLeadPreamble", () => {
  const planFolder = `${COLLAB_FOLDER}/abc`;

  it("has the scarce lead ask, plan for the user's approval, and then hand over", () => {
    const text = unwrapped(scarceLeadPreamble(glm, budget, planFolder));
    const ask = text.indexOf("## 2. Ask before you act");
    const plan = text.indexOf("## 3. Plan");
    const hand = text.indexOf("## 4. Hand over");
    expect(ask).toBeGreaterThan(0);
    expect(plan).toBeGreaterThan(ask);
    expect(hand).toBeGreaterThan(plan);
    expect(text).toContain(`Write the plan into \`${planFolder}/PLAN.md\``);
    expect(text).toContain("Include the triage tier (S, M, or L)");
    expect(text).toContain("Ask all of them in one message");
    expect(text).toContain("Show it to the user and end your turn.");
    expect(text).toContain("After the user has approved the plan, start exactly one task");
    expect(text).toContain("Then end your turn at once");
    // The handoff task carries the sole `## The user's task` heading after it.
    expect(text).not.toContain("## The user's task");
  });

  it("names the coordinator as the model to hand over to", () => {
    const text = unwrapped(scarceLeadPreamble(glm, budget, planFolder));
    expect(text).toContain(
      '`target`: { providerInstanceId: "zcode", model: "new-provider-2\\\\glm5.4", options: [] }',
    );
  });
});

describe("coordinatorHandoffTask", () => {
  it("starts the coordinator on an approved plan and gives it the lead's rules", () => {
    const planFolder = `${COLLAB_FOLDER}/abc`;
    const text = unwrapped(
      coordinatorHandoffTask(
        { lead: opus, workers: [worker(glm)], reviewer: deepseek },
        budget,
        planFolder,
      ),
    );
    expect(text).toContain("a collaboration that another model planned and the user approved");
    expect(text).toContain("you do not write the task's code yourself");
    expect(text).toContain(`First read the plan in full: \`${planFolder}/PLAN.md\``);
    expect(text).toContain(`\`${planFolder}/RUN.md\``);
    expect(text).not.toContain("<id>/RUN.md");
    // The plan is already judged and approved, so the coordinator is not asked to do that again.
    expect(text).not.toContain("Judge the task's size");
    expect(text).toContain("## 4. Delegate");
  });
});

describe("takeMainModelRequest", () => {
  it("reads the model the user names for the main work, in Chinese", () => {
    expect(takeMainModelRequest("主力模型用 glm5.4 帮我加一个登出按钮")).toEqual({
      model: "glm5.4",
      text: "帮我加一个登出按钮",
    });
  });

  it("reads it in English case-insensitively, with :, =, or use", () => {
    expect(takeMainModelRequest("main model: glm5.4 add a logout button")).toEqual({
      model: "glm5.4",
      text: "add a logout button",
    });
    expect(takeMainModelRequest("Main Model: glm5.4 add a logout button")).toEqual({
      model: "glm5.4",
      text: "add a logout button",
    });
    expect(takeMainModelRequest("PRIMARY MODEL = agy/neon fix the parser")).toEqual({
      model: "agy/neon",
      text: "fix the parser",
    });
    expect(takeMainModelRequest("add a logout button, coding model use glm5.4")).toEqual({
      model: "glm5.4",
      text: "add a logout button,",
    });
  });

  it("leaves a message that names no model as it is", () => {
    expect(takeMainModelRequest("帮我加一个登出按钮")).toEqual({
      model: undefined,
      text: "帮我加一个登出按钮",
    });
    expect(takeMainModelRequest("@@ @kimi 帮我加一个登出按钮")).toEqual({
      model: undefined,
      text: "@@ @kimi 帮我加一个登出按钮",
    });
  });

  it("never corrupts or hijacks prose that mentions the phrase without a delimited model name", () => {
    for (const prose of [
      "@@ 主力模型用什么逻辑重构 Parser.ts",
      "@@ 主力模型用 @glm 写测试",
      "@@ check the domain model: User and Order",
      "@@ Explain how the main model chooses workers",
      "@@ refactor the primary model selector",
    ]) {
      expect(takeMainModelRequest(prose)).toEqual({ model: undefined, text: prose });
    }
  });

  it("ends the model's name at punctuation and trims trailing punctuation", () => {
    expect(takeMainModelRequest("主力模型用 glm5.4。帮我加一个登出按钮")).toEqual({
      model: "glm5.4",
      text: "。帮我加一个登出按钮",
    });
    expect(takeMainModelRequest("main model: glm5.4. fix tests")).toEqual({
      model: "glm5.4",
      text: ". fix tests",
    });
    expect(takeMainModelRequest("主力模型用 glm5.4: 帮我写测试")).toEqual({
      model: "glm5.4",
      text: ": 帮我写测试",
    });
  });
});

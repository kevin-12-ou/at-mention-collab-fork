import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_AT_MENTION_ALIASES,
  describeAmbiguous,
  parseLeadingMentions,
  type MentionCandidate,
  resolveLeadingMentions,
  resolveMention,
} from "./atMention.ts";
import {
  collectComposerModelMentions,
  formatComposerModelMention,
} from "./composerModelMentions.ts";

// The user's real registry, as read from settings.json. Only ever hardcoded here.
const candidates: ReadonlyArray<MentionCandidate> = [
  cand("zcode", "new-provider-2\\glm5.4", "GLM 5.4", "ZCode", "zcode", { favorite: true }),
  cand("zcode", "new-provider-2\\GLM-5.3-Flash", "GLM-5.3-Flash", "ZCode", "zcode"),
  cand("dsh", '["my","cn:deepseek-v4.1-flash"]', "DeepSeek-V4.1-Flash", "DSH", "acpRegistry", {
    favorite: true,
  }),
  cand("dsh", '["my","cn:deepseek-v4.1-pro"]', "DeepSeek-V4.1-Pro", "DSH", "acpRegistry"),
  cand(
    "acpRegistry_kimi_code",
    "myself/cn:kimi-k3.1-pro",
    "Kimi-K3.1-Pro",
    "Kimi Code",
    "acpRegistry",
    {
      favorite: true,
    },
  ),
  cand("acpRegistry_kimi_code", "myself/cn:kimi-k3", "Kimi-K3", "Kimi Code", "acpRegistry"),
  cand("antigravity", "gemini-4-neon", "Gemini 4 Neon", "Antigravity", "antigravity", {
    favorite: true,
  }),
  cand("antigravity", "claude-opus-5-5", "Claude Opus 5.5", "Antigravity", "antigravity", {
    favorite: true,
  }),
  cand("claudeAgent", "claude-opus-5-5", "Claude Opus 5.5", "Claude", "claudeAgent", {
    favorite: true,
  }),
  cand("codex", "gpt-6.2-sol", "GPT-6.2-Sol", "Codex", "codex", { favorite: true }),
  cand("opencode", "oc-model", "OpenCode Model", "OpenCode", "opencode", { favorite: true }),
  cand("cursor", "some-model", "Cursor Model", "Cursor", "cursor", { enabled: false }),
];

const fixtureAliases: Readonly<Record<string, string>> = {
  ...DEFAULT_AT_MENTION_ALIASES,
  kimi: "acpRegistry_kimi_code",
  km: "acpRegistry_kimi_code",
  glm: "zcode",
  zcode: "zcode",
  zc: "zcode",
  ds: "dsh",
  deepseek: "dsh",
  dsh: "dsh",
};

function cand(
  instanceId: string,
  model: string,
  label: string,
  providerDisplayName: string,
  driverKind: string,
  flags: { favorite?: boolean; enabled?: boolean } = {},
): MentionCandidate {
  return {
    instanceId,
    model,
    label,
    providerDisplayName,
    driverKind,
    favorite: flags.favorite === true,
    enabled: flags.enabled !== false,
    canRunChildTask: true,
  };
}

const ok = (
  mention: ReturnType<typeof parseLeadingMentions>["mentions"][number],
  overCandidates?: ReadonlyArray<MentionCandidate>,
  aliases: Readonly<Record<string, string>> = fixtureAliases,
) => resolveMention(mention, overCandidates ?? candidates, { aliases });
const first = (text: string) => parseLeadingMentions(text).mentions[0]!;
const resolveFixture = (
  text: string,
  overCandidates?: ReadonlyArray<MentionCandidate>,
  aliases: Readonly<Record<string, string>> = fixtureAliases,
) => resolveLeadingMentions(parseLeadingMentions(text), overCandidates ?? candidates, { aliases });

describe("parseLeadingMentions", () => {
  it("leaves a plain message untouched", () => {
    const parsed = parseLeadingMentions("fix the login bug please");
    expect(parsed.mode).toBe("none");
    expect(parsed.mentions).toEqual([]);
    expect(parsed.prompt).toBe("fix the login bug please");
  });

  it("leaves an empty and a whitespace-only message untouched", () => {
    expect(parseLeadingMentions("")).toMatchObject({ mode: "none", prompt: "" });
    expect(parseLeadingMentions("   \n ")).toMatchObject({ mode: "none" });
  });

  it("treats an escaped \\@ as prose, not a mention", () => {
    const parsed = parseLeadingMentions("\\@glm is my alias");
    expect(parsed.mode).toBe("none");
    expect(parsed.prompt).toBe("\\@glm is my alias");
  });

  it("does not parse a mention in the middle of a message", () => {
    const text = `please use ${formatComposerModelMention("zcode", "new-provider-2\\glm5.4")} for this`;
    const parsed = parseLeadingMentions(text);
    expect(parsed.mode).toBe("none");
    expect(parsed.prompt).toBe(text);
    // The upstream collector still sees it; that reference keeps its original meaning for the agent.
    expect(collectComposerModelMentions(text)).toHaveLength(1);
  });

  it("parses a model: token chosen from the menu and strips it from the prompt", () => {
    const parsed = parseLeadingMentions(`model:zcode/new-provider-2\\glm5.4 write hello`);
    expect(parsed.mode).toBe("fanout");
    expect(parsed.mentions).toMatchObject([
      { kind: "token", instanceId: "zcode", model: "new-provider-2\\glm5.4", nextWord: undefined },
    ]);
    expect(parsed.prompt).toBe("write hello");
  });

  it("keeps a model id that contains commas, as the menu inserts it", () => {
    const parsed = parseLeadingMentions(`model:dsh/["my","cn:deepseek-v4.1-flash"] write hello`);
    expect(parsed.mentions).toMatchObject([
      {
        kind: "token",
        instanceId: "dsh",
        model: '["my","cn:deepseek-v4.1-flash"]',
        nextWord: undefined,
      },
    ]);
    expect(parsed.prompt).toBe("write hello");
  });

  it("mixes model: tokens with hand-typed mentions", () => {
    const parsed = parseLeadingMentions(
      `model:dsh/["my","cn:deepseek-v4.1-flash"] @glm @kimi-k3.1-pro:high do it`,
    );
    expect(parsed.mode).toBe("fanout");
    expect(parsed.mentions.map((mention) => mention.kind)).toEqual(["token", "alias", "alias"]);
    // A following `@` token is never offered as a second word; a plain word is.
    expect(parsed.mentions[1]).toMatchObject({ nextWord: undefined });
    expect(parsed.mentions[2]).toMatchObject({ nextWord: "do" });
    expect(parsed.prompt).toBe("do it");
  });

  it("reads a full-width ＠ as @", () => {
    const parsed = parseLeadingMentions("＠glm 写个 hello");
    expect(parsed.mode).toBe("fanout");
    expect(parsed.mentions).toHaveLength(1);
    expect(parsed.prompt).toBe("写个 hello");
  });

  it("accepts ASCII and full-width separators between mentions", () => {
    for (const separator of [" ", ",", "，", "\n", ", "]) {
      const parsed = parseLeadingMentions(`@glm${separator}@ds task`);
      expect(parsed.mode).toBe("fanout");
      expect(parsed.mentions).toHaveLength(2);
      expect(parsed.prompt).toBe("task");
    }
  });

  it("treats a colon that trails a mention as a separator", () => {
    for (const colon of [":", "："]) {
      const parsed = parseLeadingMentions(`@glm${colon} @ds task`);
      expect(parsed.mode).toBe("fanout");
      expect(parsed.mentions).toHaveLength(2);
      expect(parsed.mentions[0]).toMatchObject({ words: ["glm"], effort: undefined });
      expect(parsed.prompt).toBe("task");
    }
  });

  it("stops the mention run at the first word that is not a model word", () => {
    // The parser offers `please` and `refactor` to `@ds`; neither names a model, so the run ends
    // there and the `@glm` inside the task text stays the user's text.
    const resolved = resolveFixture("@glm @ds please refactor @glm and keep the name");
    expect(resolved.resolved).toHaveLength(2);
    expect(resolved.errors).toEqual([]);
    expect(resolved.prompt).toBe("please refactor @glm and keep the name");
  });

  it("ends the mention run at the first word that is neither a mention nor a model word", () => {
    // `fix` is offered to `@glm` and not taken, so the run ends there: `@ds/tooling.ts` after it
    // is a file in the task, not a second thread to start.
    const resolved = resolveFixture("@glm fix @ds/tooling.ts");
    expect(resolved.resolved).toMatchObject([{ _tag: "ok", instanceId: "zcode" }]);
    expect(resolved.errors).toEqual([]);
    expect(resolved.prompt).toBe("fix @ds/tooling.ts");
  });

  it("ends the mention run at the first word that cannot be a mention", () => {
    const parsed = parseLeadingMentions("@glm refactor the parser");
    expect(parsed.mentions).toHaveLength(1);
    expect(parsed.prompt).toBe("refactor the parser");
  });

  it("parses the :effort suffix and rejects a malformed one", () => {
    // `@agy neon:high`: the effort stays on the offered word until the resolver takes `neon`.
    expect(first("@agy neon:high")).toMatchObject({
      agent: undefined,
      words: ["agy"],
      effort: undefined,
      nextWord: "neon",
      offeredWords: [{ word: "neon", effort: "high", start: 5, end: 14 }],
    });
    expect(first("@agy:high neon")).toMatchObject({
      agent: undefined,
      effort: "high",
      words: ["agy"],
      nextWord: "neon",
    });
    expect(first("@agy/neon:high")).toMatchObject({
      agent: "agy",
      words: ["neon"],
      effort: "high",
    });
    // `:High` is not an effort id; it stays part of the word so the resolver can report no-match.
    expect(first("@neon:High")).toBeUndefined();
  });

  it("parses @alias/model and @alias-model", () => {
    expect(first("@agy/neon")).toMatchObject({ agent: "agy", words: ["neon"] });
    expect(first("@kimi-k3.1")).toMatchObject({ agent: undefined, words: ["kimi-k3.1"] });
    expect(first("@kimi/k3.1")).toMatchObject({ agent: "kimi", words: ["k3.1"] });
  });

  it("offers the next token as a second model word without taking it from the prompt", () => {
    const parsed = parseLeadingMentions("@kimi k3.1 pro write tests");
    expect(parsed.mentions).toEqual([
      {
        kind: "alias",
        agent: undefined,
        words: ["kimi"],
        effort: undefined,
        nextWord: "k3.1",
        nextWords: ["k3.1", "pro", "write"],
        offeredWords: [
          { word: "k3.1", effort: undefined, start: 6, end: 10 },
          { word: "pro", effort: undefined, start: 11, end: 14 },
          { word: "write", effort: undefined, start: 15, end: 20 },
        ],
        start: 0,
        end: 5,
      },
    ]);
    // The parser alone never consumes the offered word; `resolveLeadingMentions` decides.
    expect(parsed.prompt).toBe("k3.1 pro write tests");
  });

  it("takes the longest run of offered words that names the model", () => {
    const taken = resolveFixture("@kimi k3.1 pro write tests");
    expect(taken.resolved).toEqual([
      {
        _tag: "ok",
        instanceId: "acpRegistry_kimi_code",
        model: "myself/cn:kimi-k3.1-pro",
        effort: undefined,
      },
    ]);
    // `k3.1 pro` names the model; `write` does not continue the name, so it starts the task.
    expect(taken.prompt).toBe("write tests");
    // `@glm task`: one word already matches, so `task` stays the prompt's first word.
    const kept = resolveFixture("@glm task");
    expect(kept.resolved).toHaveLength(1);
    expect(kept.prompt).toBe("task");
  });

  it("does not offer a second word that is itself a mention or a collab marker", () => {
    const parsed = parseLeadingMentions("@kimi @glm task");
    expect(parsed.mentions).toHaveLength(2);
    expect(parsed.mentions[0]).toMatchObject({ words: ["kimi"] });
  });

  it("takes the offered words of an @alias/model mention too", () => {
    // `@kimi/k3.1 pro write` offers `pro` and `write`: `k3.1 pro` names the
    // favorite Kimi, so `pro` is taken and `write` starts the task.
    const kimiOnly: ReadonlyArray<MentionCandidate> = [
      cand("kk", "kimi-k3.1-pro", "Kimi-K3.1-Pro", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    const taken = resolveLeadingMentions(parseLeadingMentions("@kimi/k3.1 pro write"), kimiOnly, {
      aliases: { kimi: "kk" },
    });
    expect(taken.resolved).toHaveLength(1);
    expect(taken.prompt).toBe("write");
  });

  it("parses @@ as collab with a space after the marker", () => {
    const parsed = parseLeadingMentions("@@ @glm @ds add a feature");
    expect(parsed.mode).toBe("collab");
    expect(parsed.collabLead).toBeUndefined();
    expect(parsed.mentions).toHaveLength(2);
    expect(parsed.prompt).toBe("add a feature");
  });

  it("parses a glued @@glm as collab with glm as the lead", () => {
    const parsed = parseLeadingMentions("@@glm @ds add a feature");
    expect(parsed.mode).toBe("collab");
    expect(parsed.collabLead).toMatchObject({ agent: undefined, words: ["glm"] });
    expect(parsed.mentions).toHaveLength(1);
    expect(parsed.prompt).toBe("add a feature");
  });

  it("parses a glued @@model: token as collab", () => {
    const parsed = parseLeadingMentions("@@model:zcode/new-provider-2\\glm5.4 @ds add a feature");
    expect(parsed.mode).toBe("collab");
    expect(parsed.collabLead).toMatchObject({
      kind: "token",
      instanceId: "zcode",
      model: "new-provider-2\\glm5.4",
    });
    expect(parsed.mentions).toHaveLength(1);
  });

  it("supports a bare @@ that uses the default lead and workers", () => {
    const parsed = parseLeadingMentions("@@ @glm @ds refactor the parser");
    expect(parsed.mode).toBe("collab");
    expect(parsed.mentions).toHaveLength(2);
    expect(parsed.prompt).toBe("refactor the parser");
    const bare = parseLeadingMentions("@@ clean up the repo");
    expect(bare.mode).toBe("collab");
    expect(bare.mentions).toEqual([]);
    expect(bare.prompt).toBe("clean up the repo");
  });

  it("lets a user escape the collab marker with a backslash", () => {
    const parsed = parseLeadingMentions("\\@@ is the collab marker, explain it");
    expect(parsed.mode).toBe("none");
    expect(parsed.prompt).toBe("\\@@ is the collab marker, explain it");
    // Without the escape a bare `@@` is a collab request, even when the rest reads as prose.
    expect(parseLeadingMentions("@@ is the collab marker").mode).toBe("collab");
  });

  it("honours a custom collab marker", () => {
    expect(parseLeadingMentions("++ @glm @ds go", { collabMarker: "++" }).mode).toBe("collab");
    expect(parseLeadingMentions("@glm @ds go", { collabMarker: "++" }).mode).toBe("fanout");
    // `@@` is then two `@`s: the first opens a mention whose word starts with `@`, which is not one.
    expect(parseLeadingMentions("@@ @glm go", { collabMarker: "++" }).mode).toBe("none");
  });

  it("treats a lone @@ as a collab request on the defaults", () => {
    expect(parseLeadingMentions("@@glm").mode).toBe("collab");
    expect(parseLeadingMentions("@@")).toMatchObject({ mode: "collab", mentions: [], prompt: "" });
  });

  it("trims sentence punctuation off a model: slug", () => {
    const parsed = parseLeadingMentions("model:zcode/new-provider-2\\glm5.4. write hello");
    expect(parsed.mentions[0]).toMatchObject({ model: "new-provider-2\\glm5.4" });
    expect(parsed.prompt).toBe("write hello");
  });

  it("keeps the whole prompt when mentions are followed by nothing", () => {
    expect(parseLeadingMentions("@glm").prompt).toBe("");
    expect(parseLeadingMentions("@glm   ").prompt).toBe("");
    // A mention's span ends at the last character of its token, never past the
    // text: `@glm` is 4 characters, so `end` is 4.
    expect(parseLeadingMentions("@glm").mentions[0]).toMatchObject({ start: 0, end: 4 });
  });

  it("leaves a message that starts with a bare colon untouched", () => {
    expect(parseLeadingMentions(": do it")).toMatchObject({ mode: "none", prompt: ": do it" });
  });

  it("does not parse a word with a colon that is not an effort id", () => {
    // `@neon:High` names no model; it is sent as typed instead of becoming a broken mention.
    expect(parseLeadingMentions("@neon:High")).toMatchObject({
      mode: "none",
      prompt: "@neon:High",
    });
  });
});

describe("resolveMention", () => {
  it("resolves a model: token exactly", () => {
    expect(ok(first("model:zcode/new-provider-2\\glm5.4"))).toEqual({
      _tag: "ok",
      instanceId: "zcode",
      model: "new-provider-2\\glm5.4",
      effort: undefined,
    });
  });

  it("reports notFound for a model: token whose model does not exist", () => {
    expect(ok(first("model:zcode/does-not-exist"))._tag).toBe("notFound");
  });

  it("resolves an alias to the provider's best model", () => {
    expect(ok(first("@glm"))).toMatchObject({ _tag: "ok", instanceId: "zcode" });
    expect(ok(first("@ds"))).toMatchObject({ _tag: "ok", instanceId: "dsh" });
    expect(ok(first("@kimi"))).toMatchObject({ _tag: "ok", instanceId: "acpRegistry_kimi_code" });
  });

  it("prefers the favorite on a tie, per the user's rule", () => {
    // `@kimi k3` matches both Kimi-K3 and the favorite Kimi-K3.1-Pro; the favorite wins.
    expect(ok(first("@kimi k3"))).toMatchObject({ _tag: "ok", model: "myself/cn:kimi-k3.1-pro" });
    expect(ok(first("@ds"))).toMatchObject({
      _tag: "ok",
      model: '["my","cn:deepseek-v4.1-flash"]',
    });
  });

  it("narrows with an alias model glob", () => {
    expect(ok(first("@gemini"))).toMatchObject({
      _tag: "ok",
      instanceId: "antigravity",
      model: "gemini-4-neon",
    });
    expect(ok(first("@claude"))).toMatchObject({ _tag: "ok", model: "claude-opus-5-5" });
    expect(ok(first("@opus"))).toMatchObject({ _tag: "ok", model: "claude-opus-5-5" });
  });

  it("resolves @glm across providers and @gpt to codex", () => {
    expect(ok(first("@glm"))).toMatchObject({ _tag: "ok", instanceId: "zcode" });
    expect(ok(first("@gpt"))).toMatchObject({ _tag: "ok", instanceId: "codex" });
    expect(ok(first("@codex sol"))).toMatchObject({ _tag: "ok", model: "gpt-6.2-sol" });
  });

  it("excludes disabled providers", () => {
    expect(ok(first("@cursor"))._tag).toBe("notFound");
    expect(ok(first("model:cursor/some-model"))._tag).toBe("notFound");
  });

  it("reports ambiguous when two non-favorites score the same", () => {
    const tied: ReadonlyArray<MentionCandidate> = [
      cand("dsh", "flash-a", "DeepSeek-Flash", "DSH", "acpRegistry"),
      cand("dsh", "flash-b", "DeepSeek-Flash", "DSH", "acpRegistry"),
    ];
    const result = resolveMention(first("@deepseek-flash"), tied);
    expect(result._tag).toBe("ambiguous");
    expect(result._tag === "ambiguous" ? result.candidates : []).toHaveLength(2);
  });

  it("falls back to one word when two do not match", () => {
    expect(ok(first("@glm is"))).toMatchObject({ _tag: "ok", instanceId: "zcode" });
  });

  it("reports notFound when nothing matches", () => {
    expect(ok(first("@nope"))._tag).toBe("notFound");
    // `k9` matches nothing, so the mention falls back to `@kimi` alone and `k9` stays in the prompt.
    const fallback = resolveFixture("@kimi k9 refactor");
    expect(fallback.resolved).toMatchObject([{ _tag: "ok", model: "myself/cn:kimi-k3.1-pro" }]);
    expect(fallback.prompt).toBe("k9 refactor");
  });

  it("carries the effort through", () => {
    expect(
      resolveLeadingMentions(parseLeadingMentions("@agy neon:high fix the bug"), candidates),
    ).toMatchObject({
      resolved: [{ _tag: "ok", instanceId: "antigravity", model: "gemini-4-neon", effort: "high" }],
      prompt: "fix the bug",
    });
    expect(ok(first("@kimi:low"))).toMatchObject({ _tag: "ok", effort: "low" });
  });

  it("uses custom aliases when given", () => {
    expect(
      resolveMention(first("@myglm"), candidates, { aliases: { myglm: "zcode" } }),
    ).toMatchObject({
      _tag: "ok",
      instanceId: "zcode",
    });
    expect(Object.keys(DEFAULT_AT_MENTION_ALIASES)).toContain("codex");
  });
});

describe("parse + resolve round trip", () => {
  it("parses a realistic mobile message end to end", () => {
    const resolved = resolveFixture("@@ @kimi k3.1 @glm @ds:low 给解析器补测试，再用变异测试验证");
    expect(resolved.mode).toBe("collab");
    expect(resolved.resolved).toEqual([
      {
        _tag: "ok",
        instanceId: "acpRegistry_kimi_code",
        model: "myself/cn:kimi-k3.1-pro",
        effort: undefined,
      },
      { _tag: "ok", instanceId: "zcode", model: "new-provider-2\\glm5.4", effort: undefined },
      { _tag: "ok", instanceId: "dsh", model: '["my","cn:deepseek-v4.1-flash"]', effort: "low" },
    ]);
    expect(resolved.lead).toBeUndefined();
    expect(resolved.prompt).toBe("给解析器补测试，再用变异测试验证");
    expect(resolved.errors).toEqual([]);
  });

  it("resolves a glued @@glm lead", () => {
    const resolved = resolveFixture("@@glm @ds add a feature");
    expect(resolved.mode).toBe("collab");
    expect(resolved.lead).toMatchObject({ _tag: "ok", instanceId: "zcode" });
    expect(resolved.resolved).toHaveLength(1);
    expect(resolved.prompt).toBe("add a feature");
  });

  it("reports errors for every unresolvable mention and sends nothing", () => {
    const resolved = resolveFixture("@glm @nope do it");
    expect(resolved.resolved).toHaveLength(1);
    expect(resolved.errors).toEqual([{ raw: "nope", reason: "no-match", candidates: [] }]);
  });

  it("parses a fan-out with the menu token and a hand-typed alias", () => {
    const resolved = resolveFixture(
      `@glm ${formatComposerModelMention("dsh", '["my","cn:deepseek-v4.1-flash"]')} 写个 hello`,
    );
    expect(resolved.mode).toBe("fanout");
    expect(resolved.resolved.map((entry) => entry._tag)).toEqual(["ok", "ok"]);
    expect(resolved.prompt).toBe("写个 hello");
  });

  it("never resolves a message that only contains a package-like name to a model", () => {
    const resolved = resolveLeadingMentions(
      parseLeadingMentions("@types/node is in package.json"),
      candidates,
    );
    // It parses as a mention; the resolver reports notFound instead of guessing a model.
    expect(resolved.resolved).toEqual([]);
    expect(resolved.errors[0]).toMatchObject({ reason: "no-match" });
  });
});

describe("default alias table", () => {
  // One assertion per alias spelling: an alias whose value is lost must send the
  // message to the wrong provider or none, and the test must fail on that.
  const aliasCases: ReadonlyArray<readonly [alias: string, instanceId: string, model: string]> = [
    ["agy", "antigravity", "gemini-4-neon"],
    ["antigravity", "antigravity", "gemini-4-neon"],
    ["ag", "antigravity", "gemini-4-neon"],
    ["gemini", "antigravity", "gemini-4-neon"],
    ["gm", "antigravity", "gemini-4-neon"],
    ["claude", "claudeAgent", "claude-opus-5-5"],
    ["cc", "claudeAgent", "claude-opus-5-5"],
    ["opus", "claudeAgent", "claude-opus-5-5"],
    ["codex", "codex", "gpt-6.2-sol"],
    ["gpt", "codex", "gpt-6.2-sol"],
    ["opencode", "opencode", "oc-model"],
  ];

  it.each(aliasCases)("maps @%s to %s/%s", (alias, instanceId, model) => {
    expect(ok(first(`@${alias}`), candidates, DEFAULT_AT_MENTION_ALIASES)).toMatchObject({
      _tag: "ok",
      instanceId,
      model,
    });
  });

  it("narrowing aliases with no matching model report notFound", () => {
    // `sonnet` targets `claude-sonnet-*`, and the shared list has no such model:
    // the alias value itself decides the scope, it cannot fall back to `claude-*`.
    expect(ok(first("@sonnet"), candidates, DEFAULT_AT_MENTION_ALIASES)._tag).toBe("notFound");
    // When a `claude-sonnet-*` model does exist, `@sonnet` names it — the value
    // `claude-sonnet-*` itself, not the provider, scopes the mention.
    const withSonnet: ReadonlyArray<MentionCandidate> = [
      cand("claudeAgent", "claude-opus-5-5", "Claude Opus 5.5", "Claude", "claudeAgent"),
      cand("claudeAgent", "claude-sonnet-5", "Claude Sonnet 5", "Claude", "claudeAgent"),
    ];
    expect(ok(first("@sonnet"), withSonnet, DEFAULT_AT_MENTION_ALIASES)).toMatchObject({
      _tag: "ok",
      instanceId: "claudeAgent",
      model: "claude-sonnet-5",
    });
  });
});

describe("tokenizer edges", () => {
  it("splits mentions on every separator shape, and on runs of them", () => {
    for (const text of ["@glm,,@ds go", "@glm\t\n@ds go", "@glm ， @ds go", ",,@glm ,, @ds go"]) {
      const parsed = parseLeadingMentions(text);
      expect(parsed.mode).toBe("fanout");
      expect(parsed.mentions).toHaveLength(2);
      expect(parsed.prompt).toBe("go");
    }
  });

  it("keeps a whole model: slug across commas and runs it to whitespace only", () => {
    const parsed = parseLeadingMentions("model:dsh/['a','b'] extra");
    expect(parsed.mentions[0]).toMatchObject({
      kind: "token",
      instanceId: "dsh",
      model: "['a','b']",
    });
    expect(parsed.prompt).toBe("extra");
  });

  it("reads an instance id of letters, digits, dashes and underscores", () => {
    expect(parseLeadingMentions("model:acp-registry_2/m1 go").mentions[0]).toMatchObject({
      instanceId: "acp-registry_2",
      model: "m1",
    });
  });

  it("rejects a digit-leading instance id and accepts an upper-case one", () => {
    // `2zcode` cannot be an instance id (a digit may not lead), so the text is untouched.
    expect(parseLeadingMentions("model:2zcode/m1 go")).toMatchObject({
      mode: "none",
      prompt: "model:2zcode/m1 go",
    });
    // An upper-case instance still parses: the id regex allows letters of any case.
    expect(parseLeadingMentions("model:ZCODE/m1 go").mentions[0]).toMatchObject({
      instanceId: "ZCODE",
      model: "m1",
    });
  });

  it("trims every trailing sentence punctuation mark off a slug", () => {
    for (const mark of ["...", "!", "?", ";", ":"]) {
      expect(parseLeadingMentions(`model:zcode/glm5.4${mark} go`).mentions[0]).toMatchObject({
        model: "glm5.4",
      });
    }
    // A slug of punctuation only would be trimmed to nothing: it is not a mention.
    expect(parseLeadingMentions("model:zcode/... go").mode).toBe("none");
  });

  it("keeps a slug whose punctuation is not trailing", () => {
    expect(parseLeadingMentions("model:zcode/g..m go").mentions[0]).toMatchObject({
      model: "g..m",
    });
  });
});

describe("effort parsing edges", () => {
  it("reads an effort after a full-width colon and trims a trailing one", () => {
    expect(first("@gl：high go")).toMatchObject({ words: ["gl"], effort: "high" });
    expect(first("@gl： go")).toMatchObject({ words: ["gl"], effort: undefined });
    expect(first("@glm： go")).toMatchObject({ words: ["glm"], effort: undefined });
  });

  it("rejects a word with several colons instead of guessing the effort", () => {
    expect(first("@glm:high:x go")).toBeUndefined();
    expect(parseLeadingMentions("@glm:high:x go")).toMatchObject({
      mode: "none",
      prompt: "@glm:high:x go",
    });
  });

  it("records the effort of a mid-run offered word on its offered entry", () => {
    expect(first("@agy neon:low k3")).toMatchObject({
      effort: undefined,
      nextWords: ["neon", "k3"],
      offeredWords: [
        { word: "neon", effort: "low", start: 5, end: 13 },
        { word: "k3", effort: undefined, start: 14, end: 16 },
      ],
    });
  });

  it("lets the mention's own effort win over an offered one", () => {
    expect(
      resolveLeadingMentions(parseLeadingMentions("@agy:low neon:high fix"), candidates),
    ).toMatchObject({
      resolved: [{ _tag: "ok", model: "gemini-4-neon", effort: "low" }],
      prompt: "fix",
    });
  });
});

describe("mention token edges", () => {
  it("rejects a mention whose agent or model part is empty", () => {
    expect(parseLeadingMentions("@/model go").mode).toBe("none");
    expect(parseLeadingMentions("@zcode/ go").mode).toBe("none");
  });

  it("keeps the second slash and everything after it in the model word", () => {
    expect(first("@a/b/c go")).toMatchObject({ agent: "a", words: ["b/c"] });
    expect(first("@A-g_b/c1 go")).toMatchObject({ agent: "A-g_b", words: ["c1"] });
  });

  it("parses a two-character token of either at shape", () => {
    expect(first("@a")).toMatchObject({ words: ["a"] });
    expect(first("＠a")).toMatchObject({ words: ["a"] });
  });

  it("rejects a body that starts with another at", () => {
    // `@@@glm` reads as the marker plus a glued lead that starts with `@`: no lead.
    const parsed = parseLeadingMentions("@@@glm go");
    expect(parsed.mode).toBe("collab");
    expect(parsed.collabLead).toBeUndefined();
    expect(parsed.mentions).toHaveLength(0);
    expect(parsed.prompt).toBe("go");
  });

  it("reads a word of any script as the model word", () => {
    expect(first("@写码 go")).toMatchObject({ words: ["写码"] });
  });

  it("treats a bare @ before whitespace as prose", () => {
    expect(parseLeadingMentions("@ go").mode).toBe("none");
  });
});

describe("offered word guards", () => {
  it("stops offering at a token that carries an at, marker or model token anywhere", () => {
    expect(first("@glm a@ go")).toMatchObject({ nextWords: [] });
    expect(first("@glm @a go")).toMatchObject({ nextWords: [] });
    expect(first("@glm @@ go")).toMatchObject({ nextWords: [] });
    expect(first("@glm model:z/g go")).toMatchObject({ nextWords: [] });
    expect(first("@glm ＠a go")).toMatchObject({ nextWords: [] });
  });

  it("stops offering at a word that is not a model word", () => {
    expect(first("@glm a! go")).toMatchObject({ nextWords: [] });
    expect(first("@glm :high go")).toMatchObject({ nextWords: [] });
    expect(first("@glm a1b task")).toMatchObject({ nextWords: ["a1b", "task"] });
  });

  it("offers a word that ends in a bare colon and takes its effort", () => {
    expect(first("@glm a: go")).toMatchObject({
      nextWords: ["a", "go"],
      effort: undefined,
    });
  });

  it("records the effort on the offered word that carries it", () => {
    expect(first("@glm k3:high go")).toMatchObject({
      effort: undefined,
      nextWord: "k3",
      nextWords: ["k3", "go"],
      offeredWords: [
        { word: "k3", effort: "high", start: 5, end: 12 },
        { word: "go", effort: undefined, start: 13, end: 15 },
      ],
    });
  });
});

describe("collab marker edges", () => {
  it("reads a glued lead only when the marker is more than one character", () => {
    expect(parseLeadingMentions("++glm go", { collabMarker: "++" }).mode).toBe("collab");
    // A one-character marker cannot be glued to anything: `+glm` is not a mention.
    expect(parseLeadingMentions("+glm go", { collabMarker: "+" }).mode).toBe("none");
    expect(parseLeadingMentions("+ @glm go", { collabMarker: "+" }).mode).toBe("collab");
  });

  it("reads the glued lead as a token or an alias by its remainder", () => {
    expect(parseLeadingMentions("@@model:z/g go").collabLead).toMatchObject({ kind: "token" });
    expect(parseLeadingMentions("@@glm go").collabLead).toMatchObject({ kind: "alias" });
  });

  it("leaves a glued remainder that is no mention as a bare collab request", () => {
    const parsed = parseLeadingMentions("@@! go");
    expect(parsed.mode).toBe("collab");
    expect(parsed.collabLead).toBeUndefined();
    expect(parsed.prompt).toBe("go");
  });

  it("keeps leading whitespace out of the mention spans and the stored text", () => {
    const parsed = parseLeadingMentions("  @glm go");
    expect(parsed.mentions[0]).toMatchObject({ start: 0, end: 4 });
    expect(parsed.text).toBe("@glm go");
    expect(parsed.prompt).toBe("go");
  });

  it("records the marker's span, not the whitespace before it", () => {
    const parsed = parseLeadingMentions("   @@ go now");
    expect(parsed.fixedSpans).toEqual([[0, 2]]);
    expect(parsed.prompt).toBe("go now");
  });

  it("puts the collab lead's span in fixedSpans, so the lead never joins the prompt", () => {
    const glued = parseLeadingMentions("@@glm go now");
    expect(glued.fixedSpans).toEqual([[0, 5]]);
    expect(glued.prompt).toBe("go now");
    const bare = parseLeadingMentions("@@ @glm go");
    expect(bare.fixedSpans).toEqual([[0, 2]]);
    expect(bare.prompt).toBe("go");
  });

  it("sorts the covered spans before rebuilding the prompt", () => {
    // The glued lead's span is added after the mention's own, so the rebuild only
    // works when the sort puts the earlier span first.
    const parsed = parseLeadingMentions("@@glm @ds go");
    expect(parsed.mentions).toEqual([expect.objectContaining({ start: 6, end: 9 })]);
    expect(parsed.fixedSpans).toEqual([[0, 5]]);
    expect(parsed.prompt).toBe("go");
  });
});

describe("prompt rebuild edges", () => {
  it("trims the separators around each kept part, on both sides", () => {
    expect(parseLeadingMentions("@glm,,@ds go").prompt).toBe("go");
    expect(parseLeadingMentions("@glm go ,").prompt).toBe("go");
    expect(parseLeadingMentions("@glm go，").prompt).toBe("go");
    expect(parseLeadingMentions("@glm , @ds").prompt).toBe("");
  });

  it("joins the kept parts with a single space", () => {
    expect(parseLeadingMentions("@glm go,@ds now").prompt).toBe("go now");
  });

  it("keeps separators the user typed inside the task text", () => {
    expect(parseLeadingMentions("@glm task,,more").prompt).toBe("task,,more");
  });
});

describe("resolution errors", () => {
  it("reports a token error as instance/model and an alias error as its word", () => {
    const tokenError = resolveLeadingMentions(parseLeadingMentions("model:z/nope go"), candidates)
      .errors[0];
    expect(tokenError).toMatchObject({ raw: "z/nope", reason: "no-match", candidates: [] });
    const aliasError = resolveLeadingMentions(parseLeadingMentions("@nope go"), candidates)
      .errors[0];
    expect(aliasError).toMatchObject({ raw: "nope", reason: "no-match", candidates: [] });
  });

  it("reports an ambiguous collab lead with the ranked candidates", () => {
    const tied: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa-a", "Faa", "X", "acpRegistry"),
      cand("x", "fa-b", "Fab", "X", "acpRegistry"),
      cand("x", "fa-c", "Fac", "X", "acpRegistry"),
      cand("x", "fa-d", "Fad", "X", "acpRegistry"),
    ];
    const resolved = resolveLeadingMentions(parseLeadingMentions("@@fa go"), tied, {
      aliases: {},
    });
    expect(resolved.lead).toMatchObject({ _tag: "ambiguous" });
    expect(resolved.errors[0]).toMatchObject({ raw: "fa", reason: "ambiguous" });
    // Only the three best are reported, `Provider/Label` each.
    expect(resolved.errors[0]?.candidates).toEqual(["X/Faa", "X/Fab", "X/Fac"]);
  });

  it("reports an unresolvable collab lead once, with its raw word", () => {
    const resolved = resolveLeadingMentions(parseLeadingMentions("@@nope go"), candidates);
    expect(resolved.lead).toMatchObject({ _tag: "notFound" });
    expect(resolved.errors).toEqual([{ raw: "nope", reason: "no-match", candidates: [] }]);
  });

  it("reports no error when the collab lead resolves", () => {
    // A lead that names a model must not be reported; only the unresolvable
    // ones land in errors.
    const resolved = resolveFixture("@@glm go");
    expect(resolved.lead).toMatchObject({ _tag: "ok", instanceId: "zcode" });
    expect(resolved.errors).toEqual([]);
  });

  it("scopes an explicit agent that is no alias to its instance only", () => {
    // `@kk2/m1` names instance `kk2` directly (no alias). No candidate runs on
    // `kk2`, so the resolver must report notFound instead of searching everywhere.
    const list: ReadonlyArray<MentionCandidate> = [
      cand("zz", "m1", "M1", "ZCode", "zcode", { favorite: true }),
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry"),
    ];
    expect(
      resolveMention(parseLeadingMentions("@kk2/m1").mentions[0]!, list, {
        aliases: { k: "kk" },
      })._tag,
    ).toBe("notFound");
  });
});

describe("taken words and the prompt", () => {
  const kimiOnly: ReadonlyArray<MentionCandidate> = [
    cand("kk", "kimi-k3.1-pro", "Kimi-K3.1-Pro", "Kimi Code", "acpRegistry", { favorite: true }),
  ];

  it("drops a taken word and the separators after it from the prompt", () => {
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("");
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1,go"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("go");
  });

  it("drops only the words the mention took, and only from the front", () => {
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1 pro write docs"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("write docs");
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1 write docs"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("write docs");
  });

  it("ends the run at a mention that leaves its offered word untaken", () => {
    // The ambiguous tie makes `@x fa` unresolvable with the word, so the word
    // stays and the `@glm` after it is never a second thread.
    const tied: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa-a", "Faa", "X", "acpRegistry"),
      cand("x", "fa-b", "Fab", "X", "acpRegistry"),
      cand("glmZ", "glm5.4", "GLM 5.4", "Z", "zcode", { favorite: true }),
    ];
    const resolved = resolveLeadingMentions(parseLeadingMentions("@x fa @glmZ go"), tied, {
      aliases: { x: "x" },
    });
    expect(resolved.resolved.map((entry) => entry._tag === "ok" && entry.instanceId)).toEqual([
      "x",
    ]);
    expect(resolved.prompt).toBe("fa @glmZ go");
  });
});

describe("resolver scoping", () => {
  it("matches a token only on both instance and model", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("z", "m1", "M1", "Z", "zcode"),
      cand("y", "m1", "M1", "Y", "zcode"),
    ];
    expect(ok(first("model:z/m1"), list)).toMatchObject({ _tag: "ok", instanceId: "z" });
    expect(ok(first("model:y/m1"), list)).toMatchObject({ _tag: "ok", instanceId: "y" });
    expect(ok(first("model:z/m2"), list)._tag).toBe("notFound");
  });

  it("narrows an instance-only alias target to that instance, favorite first", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry"),
      cand("zz", "m1", "M1", "ZCode", "zcode", { favorite: true }),
    ];
    expect(resolveMention(first("@k"), list, { aliases: { k: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
    });
    expect(resolveMention(first("@k"), list, { aliases: { k: "no-such-instance" } })._tag).toBe(
      "notFound",
    );
  });

  it("picks the favorite of a bare provider, else its first model", () => {
    const withFavorite: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m2", "M2", "Kimi Code", "acpRegistry"),
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(resolveMention(first("@k"), withFavorite, { aliases: { k: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      model: "m1",
    });
    const noFavorite: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m2", "M2", "Kimi Code", "acpRegistry"),
      cand("kk", "m3", "M3", "Kimi Code", "acpRegistry"),
    ];
    expect(resolveMention(first("@k"), noFavorite, { aliases: { k: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      model: "m2",
    });
  });

  it("carries the mention's effort through a bare provider pick", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(resolveMention(first("@k:high"), list, { aliases: { k: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      effort: "high",
    });
  });

  it("reads alias keys and explicit agents case-insensitively", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
      cand("zz", "m1", "M1", "ZCode", "zcode", { favorite: true }),
    ];
    expect(resolveMention(first("@KK"), list, { aliases: { kk: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
    });
    expect(resolveMention(first("@Kk/m1"), list, { aliases: { kk: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
    });
  });

  it("treats a first word that is no alias as a model word searched everywhere", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
      cand("zz", "m2", "M2", "ZCode", "zcode"),
    ];
    expect(ok(first("@m1"), list)).toMatchObject({ _tag: "ok", instanceId: "kk" });
    expect(ok(first("@nothing"), list)._tag).toBe("notFound");
  });

  it("keeps a whitespace-only query on the bare provider path", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m2", "M2", "Kimi Code", "acpRegistry"),
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(resolveMention(first("@k"), list, { aliases: { k: "kk" }, query: "  " })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      model: "m1",
    });
  });
});

describe("ambiguity rule", () => {
  it("returns ambiguous with the three best candidates, labeled", () => {
    const tied: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa-a", "Faa", "X", "acpRegistry"),
      cand("x", "fa-b", "Fab", "X", "acpRegistry"),
      cand("x", "fa-c", "Fac", "X", "acpRegistry"),
      cand("x", "fa-d", "Fad", "X", "acpRegistry"),
    ];
    const result = resolveMention(first("@x fa"), tied, { aliases: { x: "x" }, query: "fa" });
    expect(result._tag).toBe("ambiguous");
    if (result._tag === "ambiguous") {
      expect(result.candidates.map((entry) => entry.model)).toEqual(["fa-a", "fa-b", "fa-c"]);
    }
  });

  it("resolves when either of the two best is a favorite", () => {
    const topFavorite: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa", "Faa", "X", "acpRegistry", { favorite: true }),
      cand("x", "fb", "Fab", "X", "acpRegistry"),
    ];
    expect(
      resolveMention(first("@x fa"), topFavorite, { aliases: { x: "x" }, query: "fa" }),
    ).toMatchObject({ _tag: "ok", model: "fa" });
    const secondFavorite: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa", "Faa", "X", "acpRegistry"),
      cand("x", "fb", "Fab", "X", "acpRegistry", { favorite: true }),
    ];
    expect(
      resolveMention(first("@x fa"), secondFavorite, { aliases: { x: "x" }, query: "fa" }),
    ).toMatchObject({ _tag: "ok", model: "fb" });
  });

  it("resolves when the two best score differently", () => {
    // `fa` names FA exactly (best possible score); `fax` only starts with it.
    const list: ReadonlyArray<MentionCandidate> = [
      cand("x", "fax", "FAX", "X", "acpRegistry"),
      cand("x", "fa", "FA", "X", "acpRegistry"),
    ];
    expect(
      resolveMention(first("@x fa"), list, { aliases: { x: "x" }, query: "fa" }),
    ).toMatchObject({ _tag: "ok", model: "fa" });
  });

  it("shows a favorite in the ambiguity list with a star, non-favorites without", () => {
    expect(describeAmbiguous([candidates[0]!, candidates[3]!])).toEqual([
      "ZCode/GLM 5.4★",
      "DSH/DeepSeek-V4.1-Pro",
    ]);
  });
});

describe("round 2: mutant gaps", () => {
  it("never reads a model: token out of the middle of a word", () => {
    // `xmodel:z/g` is one prose token: the anchored MODEL_TOKEN must not match inside it.
    expect(parseLeadingMentions("xmodel:z/g go")).toMatchObject({
      mode: "none",
      prompt: "xmodel:z/g go",
    });
  });

  it("splits mentions separated by several commas", () => {
    // The separator run is consumed whole; one comma at a time would leave a `,<id>` token.
    expect(parseLeadingMentions("@glm,,@ds go")).toMatchObject({
      mode: "fanout",
      mentions: [
        expect.objectContaining({ words: ["glm"] }),
        expect.objectContaining({ words: ["ds"] }),
      ],
      prompt: "go",
    });
  });

  it("keeps every result array empty when nothing was parsed", () => {
    for (const text of ["plain text", "@@ go", "@@glm go", "@glm @ds go"]) {
      expect(parseLeadingMentions(text).errors).toEqual([]);
    }
    const none = parseLeadingMentions("plain text");
    expect(none.mentions).toEqual([]);
    expect(none.fixedSpans).toEqual([]);
    expect(none.errors).toEqual([]);
    expect(none.collabLead).toBeUndefined();
  });

  it("leaves a glued lead with no offered words", () => {
    const lead = parseLeadingMentions("@@glm go").collabLead;
    expect(lead?.kind === "alias" ? lead.nextWords : undefined).toEqual([]);
    expect(lead?.kind === "alias" ? lead.nextWord : undefined).toBeUndefined();
  });

  it("offers no words of a model: token to the prompt rebuild", () => {
    // A token mention takes nothing: the text after it is the whole prompt, even
    // when the taken-word bookkeeping is fed a junk first entry.
    const resolved = resolveLeadingMentions(parseLeadingMentions("model:z/g Stryker was here"), [
      cand("z", "g", "G", "Z", "zcode"),
    ]);
    expect(resolved.prompt).toBe("Stryker was here");
  });

  it("cuts a taken offered word and the separators after it from the prompt front", () => {
    const kimiOnly: ReadonlyArray<MentionCandidate> = [
      cand("kk", "kimi-k3.1-pro", "Kimi-K3.1-Pro", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1,go"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("go");
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1,,go"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("go");
    expect(
      resolveLeadingMentions(parseLeadingMentions("@kimi k3.1  go"), kimiOnly, {
        aliases: { kimi: "kk" },
      }).prompt,
    ).toBe("go");
  });

  it("trims separators inside a kept prompt part only at its ends", () => {
    expect(parseLeadingMentions("@glm go, stop").prompt).toBe("go, stop");
    expect(parseLeadingMentions("@glm  go").prompt).toBe("go");
    expect(parseLeadingMentions("@glm go  ").prompt).toBe("go");
    expect(parseLeadingMentions("@glm go,@ds now").prompt).toBe("go now");
  });

  it("keeps the fanout result's fixedSpans empty and the collab ones exact", () => {
    expect(parseLeadingMentions("@glm go").fixedSpans).toEqual([]);
    expect(parseLeadingMentions("@@ go").fixedSpans).toEqual([[0, 2]]);
    expect(parseLeadingMentions("@@glm go").fixedSpans).toEqual([[0, 5]]);
  });

  it("matches a token mention on both instance and model", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("z", "m1", "M1", "Z", "zcode"),
      cand("y", "m1", "M1", "Y", "zcode"),
    ];
    expect(ok(first("model:y/m1"), list)).toMatchObject({
      _tag: "ok",
      instanceId: "y",
      model: "m1",
    });
    expect(ok(first("model:y/m2"), list)._tag).toBe("notFound");
  });

  it("reads alias keys and explicit agents lower-cased", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(ok(first("@KK/m1"), list)).toMatchObject({ _tag: "ok", instanceId: "kk" });
  });

  it("narrowing an alias to one instance picks that instance's favorite, first model as fallback", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("zz", "m2", "M2", "ZCode", "zcode", { favorite: true }),
      cand("kk", "m2", "M2", "Kimi Code", "acpRegistry"),
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(resolveMention(first("@k"), list, { aliases: { k: "kk" } })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      model: "m1",
    });
  });

  it("reports notFound for an alias whose instance has no candidates", () => {
    expect(
      resolveMention(first("@k"), [cand("zz", "m1", "M1", "ZCode", "zcode")], {
        aliases: { k: "kk" },
      })._tag,
    ).toBe("notFound");
  });

  it("keeps a whitespace-only query on the bare provider path", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("kk", "m2", "M2", "Kimi Code", "acpRegistry"),
      cand("kk", "m1", "M1", "Kimi Code", "acpRegistry", { favorite: true }),
    ];
    expect(resolveMention(first("@k"), list, { aliases: { k: "kk" }, query: " " })).toMatchObject({
      _tag: "ok",
      instanceId: "kk",
      model: "m1",
    });
  });

  it("resolves two ranked non-favorites with different scores, never guessing a tie", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("x", "fa", "FA", "X", "acpRegistry"),
      cand("x", "fax", "FAX", "X", "acpRegistry"),
    ];
    expect(
      resolveMention(first("@x fa"), list, { aliases: { x: "x" }, query: "fa" }),
    ).toMatchObject({
      _tag: "ok",
      model: "fa",
    });
  });

  it("escapes regex metacharacters in an alias model glob", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("k", "glm5x4", "GLM5X4", "X", "acpRegistry"),
      cand("k", "glm5.4", "GLM5.4", "X", "acpRegistry"),
    ];
    // The glob `glm5.4` names the dotted model only; a dot must not match `x`.
    expect(
      resolveMention(first("@x glm5x4"), list, { aliases: { x: "k:glm5.4" }, query: "glm5x4" })
        ._tag,
    ).toBe("notFound");
    expect(
      resolveMention(first("@x glm5.4"), list, { aliases: { x: "k:glm5.4" }, query: "glm5.4" }),
    ).toMatchObject({ _tag: "ok", model: "glm5.4" });
  });

  it("records the effort on whichever offered word carries one and ignores untaken prose", () => {
    expect(first("@glm k3 neon:high")).toMatchObject({
      effort: undefined,
      nextWords: ["k3", "neon"],
      offeredWords: [
        { word: "k3", effort: undefined, start: 5, end: 7 },
        { word: "neon", effort: "high", start: 8, end: 17 },
      ],
    });
    // Untaken prose like `todo:fix` or `key:value` must never leak an effort onto `@glm`.
    expect(resolveFixture("@glm todo:fix this")).toMatchObject({
      resolved: [{ _tag: "ok", instanceId: "zcode", effort: undefined }],
      prompt: "todo:fix this",
    });
    expect(resolveFixture("@glm refactor key:value")).toMatchObject({
      resolved: [{ _tag: "ok", instanceId: "zcode", effort: undefined }],
      prompt: "refactor key:value",
    });
  });
});

describe("audit regressions", () => {
  it("keeps the model part of @alias/model even when it coincides with a built-in alias", () => {
    expect(ok(first("@agy/claude"))).toMatchObject({
      _tag: "ok",
      instanceId: "antigravity",
      model: "claude-opus-5-5",
    });
    expect(ok(first("@antigravity/opus"))).toMatchObject({
      _tag: "ok",
      instanceId: "antigravity",
      model: "claude-opus-5-5",
    });
    expect(ok(first("@zcode/glm"))).toMatchObject({
      _tag: "ok",
      instanceId: "zcode",
      model: "new-provider-2\\glm5.4",
    });
  });

  it("strips the full span of a taken offered word including :effort or trailing colon", () => {
    expect(
      resolveLeadingMentions(parseLeadingMentions("@agy neon:high fix the bug"), candidates),
    ).toMatchObject({
      resolved: [{ _tag: "ok", model: "gemini-4-neon", effort: "high" }],
      prompt: "fix the bug",
    });
    expect(
      resolveLeadingMentions(parseLeadingMentions("@agy neon：high 写测试"), candidates),
    ).toMatchObject({
      resolved: [{ _tag: "ok", model: "gemini-4-neon", effort: "high" }],
      prompt: "写测试",
    });
    expect(
      resolveLeadingMentions(parseLeadingMentions("@agy neon: fix the bug"), candidates),
    ).toMatchObject({
      resolved: [{ _tag: "ok", model: "gemini-4-neon", effort: undefined }],
      prompt: "fix the bug",
    });
  });

  it("supports full-width ＠＠ collab markers and CJK full-width colon without swallowing prose", () => {
    expect(resolveFixture("＠＠ @glm @ds 写测试")).toMatchObject({
      mode: "collab",
      resolved: [
        { _tag: "ok", instanceId: "zcode" },
        { _tag: "ok", instanceId: "dsh" },
      ],
      prompt: "写测试",
    });
    expect(resolveFixture("＠＠glm @ds 写测试")).toMatchObject({
      mode: "collab",
      lead: { _tag: "ok", instanceId: "zcode" },
      resolved: [{ _tag: "ok", instanceId: "dsh" }],
      prompt: "写测试",
    });
    expect(parseLeadingMentions("＠＠ 帮我写测试")).toMatchObject({
      mode: "collab",
      mentions: [],
      prompt: "帮我写测试",
    });
    expect(resolveFixture("@glm：帮我写测试")).toMatchObject({
      mode: "fanout",
      resolved: [{ _tag: "ok", instanceId: "zcode" }],
      prompt: "帮我写测试",
    });
    expect(resolveFixture("@@glm：帮我写测试")).toMatchObject({
      mode: "collab",
      lead: { _tag: "ok", instanceId: "zcode" },
      prompt: "帮我写测试",
    });
    expect(parseLeadingMentions("@@：帮我写测试")).toMatchObject({
      mode: "collab",
      collabLead: undefined,
      prompt: "帮我写测试",
    });
    expect(resolveFixture("＠＠glm：帮我写测试")).toMatchObject({
      mode: "collab",
      lead: { _tag: "ok", instanceId: "zcode" },
      prompt: "帮我写测试",
    });
  });

  it("escapes ? in alias model globs without throwing", () => {
    const list: ReadonlyArray<MentionCandidate> = [
      cand("k", "glm?4", "GLM?4", "X", "acpRegistry"),
      cand("k", "glm4", "GLM4", "X", "acpRegistry"),
    ];
    expect(() => resolveMention(first("@x"), list, { aliases: { x: "k:?glm" } })).not.toThrow();
    expect(resolveMention(first("@x"), list, { aliases: { x: "k:?glm" } })._tag).toBe("notFound");
    expect(resolveMention(first("@x"), list, { aliases: { x: "k:glm?4" } })).toMatchObject({
      _tag: "ok",
      model: "glm?4",
    });
  });

  it("matches uppercase custom aliases and case-insensitive direct @instanceId/model", () => {
    expect(
      resolveMention(first("@myglm"), candidates, { aliases: { MyGLM: "zcode" } }),
    ).toMatchObject({ _tag: "ok", instanceId: "zcode" });
    expect(
      resolveMention(first("@glm"), candidates, {
        aliases: { ...DEFAULT_AT_MENTION_ALIASES, GLM: "dsh" },
      }),
    ).toMatchObject({ _tag: "ok", instanceId: "dsh" });
    expect(ok(first("@acpRegistry_kimi_code/k3"))).toMatchObject({
      _tag: "ok",
      instanceId: "acpRegistry_kimi_code",
      model: "myself/cn:kimi-k3.1-pro",
    });
  });

  it("resolves slug-shaped mentions like @glm5.4 when the display label has spaces", () => {
    expect(ok(first("@glm5.4"))).toMatchObject({
      _tag: "ok",
      instanceId: "zcode",
      model: "new-provider-2\\glm5.4",
    });
    expect(ok(first("@zcode/glm5.4"))).toMatchObject({
      _tag: "ok",
      instanceId: "zcode",
      model: "new-provider-2\\glm5.4",
    });
  });

  it("reports ambiguity on hyphenated queries using the same normalized query as ranking", () => {
    const tied: ReadonlyArray<MentionCandidate> = [
      cand("antigravity", "m-a", "Claude Opus 5.5", "Antigravity", "antigravity"),
      cand("antigravity", "m-b", "Claude Opus 5.4", "Antigravity", "antigravity"),
    ];
    const result = resolveMention(first("@claude-opus"), tied, { aliases: {} });
    expect(result._tag).toBe("ambiguous");
    if (result._tag === "ambiguous") {
      expect(result.candidates.map((entry) => entry.model)).toEqual(["m-a", "m-b"]);
    }
  });
});

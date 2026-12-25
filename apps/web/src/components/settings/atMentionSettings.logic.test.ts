import {
  ANTIGRAVITY_DEFAULT_MODEL,
  AtMentionSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitFallback,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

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
} from "./atMentionSettings.logic";

const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const zcode = ProviderInstanceId.make("zcode");
const antigravityDriver = ProviderDriverKind.make("antigravity");

const decodeAtMention = Schema.decodeUnknownSync(AtMentionSettings);
const decodeFallbacks = Schema.decodeUnknownSync(Schema.Array(UsageLimitFallback));

describe("atMentionSettings.logic", () => {
  it("reuses contract defaults for DEFAULT_AT_MENTION_BUDGET", () => {
    expect(DEFAULT_AT_MENTION_BUDGET).toEqual(DEFAULT_SERVER_SETTINGS.atMention.budget);
  });

  it("normalizes AtMentionModel, rejects empty slugs, and omits empty options", () => {
    expect(normalizeAtMentionModel(codex, "   ")).toBeNull();
    expect(normalizeAtMentionModel(codex, "")).toBeNull();
    expect(normalizeAtMentionModel(codex, " gpt-6.2-sol ", [])).toEqual({
      provider: codex,
      model: "gpt-6.2-sol",
    });
    expect(
      normalizeAtMentionModel(antigravity, "claude-opus-5-5", [
        { id: "thought_level", value: "medium" },
      ]),
    ).toEqual({
      provider: antigravity,
      model: "claude-opus-5-5",
      options: [{ id: "thought_level", value: "medium" }],
    });
  });

  it("sets and clears optional role models while remaining schema-valid", () => {
    const base = decodeAtMention({});
    const lead = normalizeAtMentionModel(antigravity, "claude-opus-5-5")!;
    const withLead = setAtMentionOptionalModel(base, "defaultLead", lead);
    expect(decodeAtMention(withLead).defaultLead).toEqual(lead);

    const cleared = setAtMentionOptionalModel(withLead, "defaultLead", undefined);
    expect("defaultLead" in cleared).toBe(false);
    expect(decodeAtMention(cleared).defaultLead).toBeUndefined();
  });

  it("edits ordered model lists, scarce patterns, and normalized aliases cleanly", () => {
    const m1 = normalizeAtMentionModel(zcode, "GLM-5.3-Flash")!;
    const m2 = normalizeAtMentionModel(codex, "gpt-6.2-sol")!;
    const m3 = normalizeAtMentionModel(antigravity, "gemini-4-neon")!;

    let list = appendAtMentionModel([], m1);
    list = appendAtMentionModel(list, m2);
    list = moveAtMentionModel(list, 1, -1);
    expect(list).toEqual([m2, m1]);

    list = updateAtMentionModelList(list, 0, m3);
    expect(list).toEqual([m3, m1]);
    list = removeAtMentionModel(list, 1);
    expect(list).toEqual([m3]);

    let scarce = addScarceModelPattern([], " antigravity:claude-* ");
    scarce = addScarceModelPattern(scarce, "antigravity:claude-*");
    expect(scarce).toEqual(["antigravity:claude-*"]);
    expect(removeScarceModelPattern(scarce, 0)).toEqual([]);
    expect(removeScarceModelPatternByValue(["x", "a", "b"], "a")).toEqual(["x", "b"]);
    expect(removeScarceModelPatternByValue(["x", "b"], "missing")).toEqual(["x", "b"]);

    let aliases = setAtMentionAlias({}, "@GLM", " zcode ");
    expect(aliases).toEqual({ glm: "zcode" });
    aliases = setAtMentionAlias(aliases, "＠DS", "dsh");
    expect(aliases).toEqual({ glm: "zcode", ds: "dsh" });
    aliases = setAtMentionAlias(aliases, "@ glm", "zcode:glm-*");
    expect(aliases).toEqual({ glm: "zcode:glm-*", ds: "dsh" });
    aliases = setAtMentionAlias(aliases, "@@@", "codex");
    aliases = setAtMentionAlias(aliases, "bad alias", "codex");
    aliases = setAtMentionAlias(aliases, "bad/alias", "codex");
    expect(aliases).toEqual({ glm: "zcode:glm-*", ds: "dsh" });

    aliases = removeAtMentionAlias(aliases, "glm");
    expect(aliases).toEqual({ ds: "dsh" });
  });

  it("validates and normalizes alias names consistently with the mention parser", () => {
    expect(normalizeAtMentionAliasName(" @Opus ")).toBe("opus");
    expect(normalizeAtMentionAliasName("＠＠Kimi_2.5")).toBe("kimi_2.5");
    expect(normalizeAtMentionAliasName("@ glm")).toBe("glm");
    expect(normalizeAtMentionAliasName("@@@")).toBeNull();
    expect(normalizeAtMentionAliasName("＠")).toBeNull();
    expect(normalizeAtMentionAliasName("my alias")).toBeNull();
    expect(normalizeAtMentionAliasName("a/b")).toBeNull();
    expect(normalizeAtMentionAliasName("a:b")).toBeNull();
  });

  it("manages usageLimitFallbacks, blocks duplicate patterns, and omits empty then chains", () => {
    const to = normalizeAtMentionModel(codex, "gpt-6.3-astra")!;
    const then1 = normalizeAtMentionModel(antigravity, "gemini-4-neon")!;
    const then2 = normalizeAtMentionModel(zcode, "GLM-5.3-Flash")!;

    let rules = addUsageLimitFallback([], "antigravity:claude-*", to);
    // Rejects duplicate glob ignoring case, while preserving case-sensitive provider ids.
    expect(hasDuplicateUsageLimitFallbackFrom(rules, "antigravity:CLAUDE-*")).toBe(true);
    expect(hasDuplicateUsageLimitFallbackFrom(rules, "Antigravity:claude-*")).toBe(false);
    expect(addUsageLimitFallback(rules, "antigravity:CLAUDE-*", then1)).toBe(rules);

    rules = updateUsageLimitFallbackFrom(rules, 0, " antigravity:opus-* ");
    rules = updateUsageLimitFallbackTo(rules, 0, then1);
    rules = addUsageLimitFallbackThen(rules, 0, then2);
    rules = updateUsageLimitFallbackThen(rules, 0, 0, to);
    expect(decodeFallbacks(rules)).toEqual([
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
      { from: "antigravity:opus-*", to: then1, then: [to] },
    ]);

    rules = removeUsageLimitFallbackThen(rules, 0, 0);
    expect("then" in rules[0]!).toBe(false);
    expect(decodeFallbacks(rules)).toEqual([{ from: "antigravity:opus-*", to: then1 }]);

    rules = addUsageLimitFallback(rules, "codex:*", then2);
    // Updating rule 1 to duplicate rule 0 is rejected.
    expect(updateUsageLimitFallbackFrom(rules, 1, "antigravity:OPUS-*")).toBe(rules);

    rules = moveUsageLimitFallback(rules, 1, -1);
    expect(rules[0]?.from).toBe("codex:*");
    rules = removeUsageLimitFallback(rules, 0);
    expect(rules).toHaveLength(1);
  });

  it("picks an enabled, available fallback model and skips disabled, hidden, or antigravity default slugs", () => {
    const entries = [
      {
        instanceId: zcode,
        enabled: false,
        isAvailable: true,
        models: [{ slug: "a" } as never],
      },
      {
        instanceId: antigravity,
        driverKind: antigravityDriver,
        enabled: true,
        isAvailable: true,
        models: [
          { slug: ANTIGRAVITY_DEFAULT_MODEL, isCustom: false } as never,
          { slug: "hidden-model", isCustom: false } as never,
          { slug: "gemini-4-neon", isCustom: false, isDefault: true } as never,
        ],
      },
      {
        instanceId: codex,
        enabled: true,
        isAvailable: true,
        models: [{ slug: "gpt-6.2-sol", isCustom: false } as never],
      },
    ];

    // Disabled preferred provider is skipped in favor of the first enabled, available model.
    expect(
      defaultAtMentionModelFromEntries(
        entries,
        { instanceId: zcode, model: "a" },
        { antigravity: { hiddenModels: ["hidden-model"] } },
      ),
    ).toEqual({ provider: antigravity, model: "gemini-4-neon" });

    // Missing preferred provider is skipped.
    expect(
      defaultAtMentionModelFromEntries(
        entries,
        { instanceId: ProviderInstanceId.make("missing"), model: "x" },
        { antigravity: { hiddenModels: ["hidden-model"] } },
      ),
    ).toEqual({ provider: antigravity, model: "gemini-4-neon" });

    // All-disabled entries return null instead of picking a disabled provider.
    expect(
      defaultAtMentionModelFromEntries([
        { instanceId: zcode, enabled: false, isAvailable: true, models: [{ slug: "a" } as never] },
        { instanceId: codex, enabled: true, isAvailable: false, models: [{ slug: "b" } as never] },
      ]),
    ).toBeNull();

    // nextAtMentionModelFromEntries picks an unused model before repeating an existing one.
    expect(
      nextAtMentionModelFromEntries(
        entries,
        [{ provider: antigravity, model: "gemini-4-neon" }],
        null,
        { antigravity: { hiddenModels: ["hidden-model"] } },
      ),
    ).toEqual({ provider: codex, model: "gpt-6.2-sol" });
  });

  it("carries monotonic row keys across duplicates, reorders, deletions, and additions", () => {
    const a = normalizeAtMentionModel(codex, "gpt-6.2-sol")!;
    const b = normalizeAtMentionModel(zcode, "GLM-5.3-Flash")!;
    let nextId = 10;
    const fresh = (count: number) =>
      Array.from({ length: count }, () => {
        const id = nextId;
        nextId += 1;
        return id;
      });

    // Reordering keeps each item's existing key.
    expect(carryRowKeys([a, b], [0, 1], [b, a], fresh)).toEqual([1, 0]);
    // Duplicate items claim distinct keys; adding a third allocates a fresh key.
    expect(carryRowKeys([a, a], [0, 1], [a, a, b], fresh)).toEqual([0, 1, 10]);
  });

  it("replaces atMention whole in applyServerSettingsPatch so cleared roles and removed aliases do not persist", () => {
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      atMention: decodeAtMention({
        enabled: true,
        defaultLead: {
          provider: antigravity,
          model: "claude-opus-5-5",
          options: [{ id: "thought_level", value: "medium" }],
        },
        aliases: { glm: "zcode", ds: "dsh" },
      }),
    });

    const clearedLead = setAtMentionOptionalModel(current.atMention, "defaultLead", undefined);
    const updated = applyServerSettingsPatch(current, {
      atMention: {
        ...clearedLead,
        aliases: removeAtMentionAlias(clearedLead.aliases, "glm"),
      },
    });

    expect(updated.atMention.defaultLead).toBeUndefined();
    expect(updated.atMention.aliases).toEqual({ ds: "dsh" });
  });
});

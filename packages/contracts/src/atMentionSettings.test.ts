import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, RunId } from "./baseSchemas.ts";
import { OrchestrationV2LimitRecoveryUpdate } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { AtMentionSettings, ServerSettings, UsageLimitFallback } from "./settings.ts";

const decode = Schema.decodeEffect(AtMentionSettings);
// A file written before this key existed is unknown data, and so is an invalid value.
const decodeUnknown = Schema.decodeUnknownEffect(AtMentionSettings);
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeFallback = Schema.decodeUnknownEffect(UsageLimitFallback);
const decodeRecoveryUpdate = Schema.decodeUnknownEffect(OrchestrationV2LimitRecoveryUpdate);

it.effect("atMention settings fill their defaults from an absent or empty block", () =>
  Effect.gen(function* () {
    // A settings file written before the key existed decodes with every default in place.
    const settings = yield* decodeServerSettings({
      favorites: [],
      providerModelPreferences: null,
    });
    assert.deepStrictEqual(settings.atMention.budget, {
      maxWorkers: 3,
      maxReviewRounds: 2,
      maxWallClockMinutes: 90,
    });
    assert.strictEqual(settings.atMention.enabled, true);
    assert.deepStrictEqual(settings.atMention.aliases, {});
    assert.deepStrictEqual(settings.atMention.defaultWorkers, []);
    assert.deepStrictEqual(settings.atMention.reviewerCandidates, []);
    assert.deepStrictEqual(settings.atMention.scarceModels, []);
    assert.deepStrictEqual(settings.usageLimitFallbacks, []);
    const empty = yield* decode({});
    assert.deepStrictEqual(empty, settings.atMention);
  }),
);

it.effect("a budget names only the limits it changes and accepts zero review rounds", () =>
  Effect.gen(function* () {
    const settings = yield* decode({ budget: { maxWorkers: 1, maxReviewRounds: 0 } });
    assert.deepStrictEqual(settings.budget, {
      maxWorkers: 1,
      maxReviewRounds: 0,
      maxWallClockMinutes: 90,
    });
  }),
);

it.effect("budget rejects zero/negative/non-integer/non-finite limits", () =>
  Effect.gen(function* () {
    for (const budget of [
      { maxWorkers: 0 },
      { maxWorkers: -1 },
      { maxWorkers: 1.5 },
      { maxWorkers: Number.NaN },
      { maxWorkers: Number.POSITIVE_INFINITY },
      { maxReviewRounds: -1 },
      { maxReviewRounds: 0.5 },
      { maxWallClockMinutes: 0 },
      { maxWallClockMinutes: -10 },
      { maxWallClockMinutes: Number.POSITIVE_INFINITY },
    ]) {
      const result = yield* decodeUnknown({ budget }).pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
    }
  }),
);

it.effect("each role keeps the model it names", () =>
  Effect.gen(function* () {
    const settings = yield* decode({
      defaultLead: { provider: "acpRegistry_kimi_code", model: "myself/cn:kimi-k3.1-pro" },
      defaultWorkers: [{ provider: "zcode", model: "new-provider-2\\glm5.4" }],
      defaultReviewer: { provider: "dsh", model: '["my","cn:deepseek-v4.1-flash"]' },
      scarceModels: ["antigravity:claude-*"],
      defaultCoordinator: { provider: "acpRegistry_kimi_code", model: "myself/cn:kimi-k3.1-pro" },
    });
    assert.strictEqual(settings.defaultLead?.model, "myself/cn:kimi-k3.1-pro");
    assert.deepStrictEqual(settings.defaultWorkers, [
      { provider: ProviderInstanceId.make("zcode"), model: "new-provider-2\\glm5.4" },
    ]);
    assert.deepStrictEqual(settings.scarceModels, ["antigravity:claude-*"]);
  }),
);

it.effect("a model whose provider is not a valid instance id is refused", () =>
  Effect.gen(function* () {
    const result = yield* decodeUnknown({
      defaultLead: { provider: "not an id!", model: "x" },
    }).pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("UsageLimitFallback decodes chained fallbacks and rejects an empty chain", () =>
  Effect.gen(function* () {
    const rule = yield* decodeFallback({
      from: "antigravity:claude-*",
      to: { provider: "zcode", model: "glm5.4" },
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
      then: [{ provider: "dsh", model: "deepseek-v4.1-flash" }],
    });
    assert.strictEqual(rule.from, "antigravity:claude-*");
    assert.strictEqual(rule.then?.length, 1);

    const emptyThen = yield* decodeFallback({
      from: "zcode",
      to: { provider: "dsh", model: "deepseek-v4.1-flash" },
      // oxlint-disable-next-line unicorn/no-thenable -- UsageLimitFallback schema field is named "then"
      then: [],
    }).pipe(Effect.result);
    assert.strictEqual(emptyThen._tag, "Failure");
  }),
);

it.effect("OrchestrationV2LimitRecoveryUpdate accepts switchedTo alone", () =>
  Effect.gen(function* () {
    const update = yield* decodeRecoveryUpdate({
      runId: RunId.make("run-1"),
      resetAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
      switchedTo: { instanceId: ProviderInstanceId.make("zcode"), model: "glm5.4" },
    });
    assert.strictEqual(update.switchedTo?.model, "glm5.4");

    const empty = yield* decodeRecoveryUpdate({
      runId: RunId.make("run-1"),
      resetAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
    }).pipe(Effect.result);
    assert.strictEqual(empty._tag, "Failure");
  }),
);

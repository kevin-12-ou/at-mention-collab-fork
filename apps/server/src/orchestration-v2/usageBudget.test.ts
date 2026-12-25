import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_USAGE_THRESHOLDS, spentUsageWindow } from "./usageBudget.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");

const makeProvider = (overrides: Record<string, unknown> = {}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: "codex",
    models: [],
    ...overrides,
  }) as unknown as ServerProvider;

describe("spentUsageWindow", () => {
  it("applies session (75%) and weekly/monthly (90%) thresholds using window.kind even when windowDurationMins is absent", () => {
    const weeklyNoDuration = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "7d",
            usedPercent: 82,
            resetsAt: "2026-12-25T12:00:00.000Z",
          },
        ],
      },
    });
    // 82% is under the 90% weekly threshold even though windowDurationMins is omitted.
    expect(spentUsageWindow(weeklyNoDuration, NOW, "gpt-6")).toBeUndefined();

    const weeklySpent = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "7d",
            usedPercent: DEFAULT_USAGE_THRESHOLDS.weeklyPercent,
            resetsAt: "2026-12-25T12:00:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(weeklySpent, NOW, "gpt-6")?.id).toBe("weekly");

    const monthlyNoDuration = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "monthly",
            kind: "monthly",
            label: "30d",
            usedPercent: 85,
            resetsAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(monthlyNoDuration, NOW, "gpt-6")).toBeUndefined();
  });

  it("ignores windows past resetsAt and stale unbounded windows older than 24h", () => {
    const expired = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            windowDurationMins: 300,
            resetsAt: "2026-12-20T11:59:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(expired, NOW, "gpt-6")).toBeUndefined();

    const staleUnbounded = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-18T00:00:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(spentUsageWindow(staleUnbounded, NOW, "gpt-6")).toBeUndefined();

    const freshUnbounded = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-20T11:50:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 80,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(spentUsageWindow(freshUnbounded, NOW, "gpt-6")?.id).toBe("primary");
  });

  it("matches model aliases, backslash slugs, and JSON array slugs for modelIds and providerIds", () => {
    const zcode = makeProvider({
      instanceId: ProviderInstanceId.make("zcode"),
      driver: "acpRegistry",
      models: [{ slug: "new-provider-2\\glm5.4", name: "GLM 5.4", aliases: ["glm5.4"] }],
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "zcode-5h",
            kind: "session",
            label: "5h",
            providerIds: ["new-provider-2"],
            modelIds: ["new-provider-2\\glm5.4"],
            usedPercent: 90,
            windowDurationMins: 300,
            resetsAt: "2026-12-20T15:00:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(zcode, NOW, "glm5.4")?.id).toBe("zcode-5h");

    const dsh = makeProvider({
      instanceId: ProviderInstanceId.make("dsh"),
      driver: "acpRegistry",
      models: [{ slug: '["my","cn:deepseek-v4.1-flash"]', name: "DeepSeek" }],
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "dsh-5h",
            kind: "session",
            label: "5h",
            providerIds: ["my"],
            usedPercent: 85,
            windowDurationMins: 300,
            resetsAt: "2026-12-20T15:00:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(dsh, NOW, '["my","cn:deepseek-v4.1-flash"]')?.id).toBe("dsh-5h");
  });

  it("separates Antigravity gemini and 3p pools case-insensitively including non-claude/gpt 3p models", () => {
    const agy = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      models: [
        { slug: "Gemini-4-Neon", name: "Gemini 4 Neon" },
        { slug: "oss-120b", name: "OSS 120B" },
      ],
      usageLimits: {
        checkedAt: "2026-12-20T11:55:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini 5h",
            usedPercent: 95,
            windowDurationMins: 300,
            resetsAt: "2026-12-20T15:00:00.000Z",
          },
        ],
      },
    });
    expect(spentUsageWindow(agy, NOW, "Gemini-4-Neon")?.id).toBe("gemini-5h");
    expect(spentUsageWindow(agy, NOW, "oss-120b")).toBeUndefined();
    expect(spentUsageWindow(agy, NOW, "claude-opus-5-5")).toBeUndefined();
  });
});

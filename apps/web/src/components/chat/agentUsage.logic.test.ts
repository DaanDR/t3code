import type { LimitPool } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { agentUsageRows } from "./agentUsage.logic";

const pool = (driver: string, windows: ReadonlyArray<[string, string, number]>) =>
  ({
    driver,
    accounts: [],
    windows: windows.map(([id, kind, remainingPercent]) => ({ id, kind, remainingPercent })),
  }) as unknown as LimitPool;

describe("agent usage", () => {
  it("shows the general limits and keeps the limits of single models apart", () => {
    const [claude, antigravity] = agentUsageRows([
      pool("claudeAgent", [
        ["five_hour", "session", 76],
        ["seven_day_fable", "weekly", 12],
        ["seven_day", "weekly", 70],
      ]),
      pool("antigravity", [
        ["gemini-5h", "session", 99],
        ["gemini-weekly", "weekly", 79],
        ["3p-5h", "session", 100],
      ]),
    ]);
    expect(claude).toMatchObject({
      isGemini: false,
      session: { id: "five_hour" },
      weekly: { id: "seven_day" },
      others: [{ id: "seven_day_fable" }],
      low: [{ id: "seven_day_fable" }],
    });
    expect(antigravity).toMatchObject({
      isGemini: true,
      session: { id: "gemini-5h" },
      weekly: { id: "gemini-weekly" },
      others: [{ id: "3p-5h" }],
      low: [],
    });
  });

  it("leaves out an agent without limits", () => {
    expect(agentUsageRows([pool("codex", [])])).toEqual([]);
  });
});

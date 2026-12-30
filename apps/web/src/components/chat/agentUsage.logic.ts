import type { LimitPool, LimitPoolWindow } from "@t3tools/shared/usageLimits";

const LOW_PERCENT = 20;

export interface AgentUsageRow {
  readonly driver: LimitPool["driver"];
  /** Antigravity meters Gemini apart from the other models it offers, and this row is Gemini's. */
  readonly isGemini: boolean;
  readonly session: LimitPoolWindow | null;
  readonly weekly: LimitPoolWindow | null;
  /** Limits outside the two columns, such as one for a single model. */
  readonly others: ReadonlyArray<LimitPoolWindow>;
  /** Every limit that is nearly used up, so one outside the columns cannot run out unseen. */
  readonly low: ReadonlyArray<LimitPoolWindow>;
}

/** One row per agent that reports limits. Pools list an agent's general limits first. */
export function agentUsageRows(pools: ReadonlyArray<LimitPool>): ReadonlyArray<AgentUsageRow> {
  return pools.flatMap(({ driver, windows }) => {
    if (windows.length === 0) return [];
    const session = windows.find(({ kind }) => kind === "session") ?? null;
    const weekly =
      windows.find(({ id }) => id === "seven_day") ??
      windows.find(({ kind }) => kind === "weekly") ??
      null;
    return [
      {
        driver,
        isGemini: (session ?? weekly)?.id.startsWith("gemini") === true,
        session,
        weekly,
        others: windows.filter((window) => window !== session && window !== weekly),
        low: windows.filter(({ remainingPercent }) => remainingPercent <= LOW_PERCENT),
      },
    ];
  });
}

import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { providerClients } from "../settings/providerDriverMeta";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { agentUsageRows, type AgentUsageRow } from "./agentUsage.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { limitReading, limitValueColor, openUsageLimits } from "./ThreadDetailsUsage";
import { nextPoolReset } from "./ThreadDetailsUsage.logic";

/** How much every agent has left, over all machines, whichever agent the open thread uses. */
export function ThreadDetailsAgentUsage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const rows = agentUsageRows(collectLimitPools(collectLimitAccounts(presentations), now));
  if (rows.length === 0) return null;
  return (
    <section
      aria-label={gt`Agent usage`}
      data-thread-details-agent-usage
      className="px-1 py-1.5 text-xs"
    >
      <div
        aria-hidden
        className="grid grid-cols-[minmax(0,1fr)_4.75rem_4.75rem] gap-x-3 px-2.5 text-2xs text-muted-foreground"
      >
        <span>
          {showUsed
            ? gt({ context: "heading above consumed usage percentages" })`Usage so far`
            : gt({ context: "heading above remaining usage percentages" })`Usage left`}
        </span>
        <span>{gt({ context: "usage limit over five hours" })`5 hours`}</span>
        <span>{gt({ context: "usage limit over a week" })`Week`}</span>
      </div>
      {rows.map((row) => (
        <AgentRow key={row.driver} row={row} now={now} showUsed={showUsed} />
      ))}
    </section>
  );
}

function AgentRow({ row, now, showUsed }: { row: AgentUsageRow; now: number; showUsed: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const name = row.isGemini ? "Gemini" : (providerClients.get(row.driver)?.label ?? row.driver);
  const resetIn = (window: LimitPoolWindow) => {
    const next = nextPoolReset(window, now);
    return next === null ? null : formatDuration(next.at - now, m);
  };
  const describe = (window: LimitPoolWindow) => {
    const { displayed, ahead } = limitReading(window, now, showUsed);
    const amount = showUsed
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
      : gt`${{ label: window.label }}: ${{ left: displayed }}% left`;
    const duration = resetIn(window);
    return [
      amount,
      duration === null ? null : gt`resets in ${{ duration }}`,
      ahead ? gt`likely to run out before that` : null,
    ]
      .filter((part) => part !== null)
      .join(", ");
  };
  const details = [row.session, row.weekly, ...row.others]
    .filter((window) => window !== null)
    .map((window) => ({ id: `${window.kind}:${window.id}`, text: describe(window) }));
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            aria-label={[name, ...details.map(({ text }) => text)].join(". ")}
            className="flex flex-col rounded-md px-2.5 py-1 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.06]"
          />
        }
      >
        <span className="grid grid-cols-[minmax(0,1fr)_4.75rem_4.75rem] items-center gap-x-3">
          <span className="flex min-w-0 items-center gap-1.5">
            <ProviderInstanceIcon
              driverKind={row.driver}
              displayName={name}
              iconClassName="size-3.5"
            />
            <span className="truncate">{name}</span>
          </span>
          <UsageCell window={row.session} now={now} showUsed={showUsed} />
          <UsageCell window={row.weekly} now={now} showUsed={showUsed} />
        </span>
        {row.low.map((window) => (
          <span
            key={`${window.kind}:${window.id}`}
            className={cn("ps-5", limitValueColor(limitReading(window, now, showUsed).tone))}
          >
            {describe(window)}
          </span>
        ))}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{name}</span>
          {details.map(({ id, text }) => (
            <span key={id}>{text}</span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function UsageCell(props: { window: LimitPoolWindow | null; now: number; showUsed: boolean }) {
  if (props.window === null) return <span />;
  const { displayed, tone } = limitReading(props.window, props.now, props.showUsed);
  return (
    <span className="flex items-center gap-1.5">
      <span className="relative h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-muted-foreground/25 forced-colors:outline">
        <span
          className={cn(
            "absolute inset-y-0 start-0 rounded-full forced-colors:bg-[Highlight]",
            tone === "error" ? "bg-error" : tone === "warning" ? "bg-warning" : "bg-foreground/60",
          )}
          style={{ width: `${displayed}%` }}
        />
      </span>
      <span className={cn("w-8 shrink-0 text-end tabular-nums", limitValueColor(tone))}>
        {displayed}%
      </span>
    </span>
  );
}

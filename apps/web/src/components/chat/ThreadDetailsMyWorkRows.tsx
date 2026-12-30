import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronRightIcon, EllipsisIcon, LoaderCircleIcon } from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";

import { useOpenLink } from "../../browser/useOpenLink";
import type { DraftId } from "../../composerDraftStore";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { cn } from "../../lib/utils";
import {
  usePullRequestHandoffs,
  writeHandoffToComposer,
} from "../pullRequest/usePullRequestActions";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import {
  canRecheckFixes,
  fillPrompt,
  fixReasonText,
  formatAge,
  initials,
  rowTitle,
  type MyWorkConfig,
  type MyWorkRow,
  type ReviewKind,
  type ReviewMove,
  type ViewerReview,
} from "./myWork.logic";
import { useMyWorkStore } from "./myWorkStore";
import { pullRequestId } from "./threadWork.logic";
import type { PullRequestThread, StartedReview } from "./useMyWorkSignals";

export interface CardContext {
  readonly config: MyWorkConfig;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly nowMs: number;
  readonly threadRef: ScopedThreadRef;
  /** The configured model, or null when its provider is not set up here. */
  readonly resolveModel: () => ModelSelection | null;
  readonly launch: (prompt: string) => Promise<{ draftId: DraftId; threadId: ThreadId } | null>;
  /** Starts a worktree thread and sends the prompt at once; falls back to a prefilled draft. */
  readonly launchAndSend: (
    prompt: string,
  ) => Promise<{ threadId: ThreadId; draftId: DraftId | null } | null>;
  readonly sharedTickets: ReadonlySet<string>;
  /** The maps below are keyed by pull request url. */
  readonly viewerReviews: ReadonlyMap<string, ViewerReview>;
  readonly startedReviews: ReadonlyMap<string, ReadonlyArray<StartedReview>>;
  readonly reviewMoves: ReadonlyMap<string, ReviewMove>;
  readonly pullRequestThreads: ReadonlyMap<string, PullRequestThread>;
  /** The open thread's own pull requests, as `pullRequestId`. */
  readonly sessionPullRequestIds: ReadonlySet<string>;
}

export function MyWorkRowList(props: {
  rows: ReadonlyArray<MyWorkRow>;
  context: CardContext;
  /** The first row's button stands out as the next thing to do. */
  leads?: boolean;
}) {
  if (props.rows.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5">
      {props.rows.map((row, index) => (
        <Row
          key={rowKey(row)}
          row={row}
          context={props.context}
          primary={props.leads === true && index === 0}
        />
      ))}
    </ul>
  );
}

export function FoldButton(props: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={props.open}
      onClick={props.onToggle}
      className="flex items-center gap-1 self-start rounded-md px-1.5 py-1 text-2xs text-muted-foreground hover:text-foreground"
    >
      <ChevronRightIcon
        className={cn("size-3 transition-transform", props.open && "rotate-90")}
        aria-hidden
      />
      {props.label}
    </button>
  );
}

export function MyWorkFold(props: {
  label: string;
  rows: ReadonlyArray<MyWorkRow>;
  context: CardContext;
}) {
  const [open, setOpen] = useState(false);
  if (props.rows.length === 0) return null;
  return (
    <section className="flex flex-col">
      <FoldButton label={props.label} open={open} onToggle={() => setOpen(!open)} />
      {open ? <MyWorkRowList rows={props.rows} context={props.context} /> : null}
    </section>
  );
}

function rowKey(row: MyWorkRow): string {
  return row.kind === "ticket" ? `ticket:${row.ticket.key}` : `${row.kind}:${row.pr.url}`;
}

interface RowProps<Kind extends MyWorkRow["kind"]> {
  readonly row: Extract<MyWorkRow, { kind: Kind }>;
  readonly context: CardContext;
  readonly primary: boolean;
}

function Row({ row, ...rest }: RowProps<MyWorkRow["kind"]>) {
  if (row.kind === "ticket") return <TicketRow row={row} {...rest} />;
  if (row.kind === "review") return <ReviewRow row={row} {...rest} />;
  return <PullRequestRow row={row} {...rest} />;
}

const RAIL_TONE = {
  destructive: "before:bg-destructive",
  warning: "before:bg-warning",
  info: "before:bg-info",
  success: "before:bg-success",
  muted: "before:bg-border",
} as const;
const STATUS_TONE = {
  destructive: "font-medium text-destructive-foreground",
  warning: "font-medium text-warning-foreground",
  info: "font-medium text-info-foreground",
  success: "font-medium text-success-foreground",
  muted: "",
} as const;
type Tone = keyof typeof RAIL_TONE;

interface MoreItem {
  readonly label: string;
  readonly onSelect: (event: MouseEvent<HTMLElement>) => void;
}

const Dot = () => <span className="opacity-50">·</span>;

function RowFrame(props: {
  tone: Tone;
  title: string;
  status: string;
  agentWorking?: boolean;
  meta: ReactNode;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  action?: ReactNode;
  more?: ReadonlyArray<MoreItem>;
  extra?: ReactNode;
}) {
  const gt = useGT();
  const more = props.more ?? [];
  return (
    <li
      className={cn(
        "group/my-work-row relative rounded-lg py-1.5 ps-3 pe-1.5 before:absolute before:start-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full hover:bg-black/[0.035] dark:hover:bg-white/[0.06]",
        RAIL_TONE[props.tone],
      )}
    >
      {/* The title's click area covers the row; the buttons below sit above it. */}
      <button
        type="button"
        onClick={props.onOpen}
        className="block w-full text-start outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
      >
        <span
          className={cn(
            "line-clamp-2 leading-snug",
            props.agentWorking ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {props.title}
        </span>
      </button>
      <div className="mt-0.5 flex min-h-6 items-center gap-1.5 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
        {props.agentWorking ? (
          <LoaderCircleIcon className="size-2.5 shrink-0 text-info" aria-hidden />
        ) : null}
        <span className={cn("min-w-0 truncate", STATUS_TONE[props.tone])}>{props.status}</span>
        {props.meta}
        <span className="relative ms-auto flex shrink-0 items-center gap-1">
          {more.length > 0 ? (
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`More actions`}
                    className="rounded p-0.5 opacity-0 group-hover/my-work-row:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
                  />
                }
              >
                <EllipsisIcon className="size-3" aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                {more.map((item) => (
                  <MenuItem key={item.label} onClick={item.onSelect}>
                    {item.label}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null}
          {props.action}
        </span>
      </div>
      {props.extra}
    </li>
  );
}

export function ActionButton(props: {
  primary?: boolean;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className={cn(
        "relative inline-flex items-center rounded-md border px-2 py-0.5 text-2xs disabled:opacity-50",
        props.primary
          ? "border-transparent bg-primary text-primary-foreground"
          : "border-border bg-background text-foreground hover:bg-muted",
      )}
    >
      {props.children}
    </button>
  );
}

function PersonBadge(props: { name: string }) {
  return (
    <span
      aria-label={props.name}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-foreground/80"
    >
      {initials(props.name)}
    </span>
  );
}

function TicketRow({ row, context, primary }: RowProps<"ticket">) {
  const { ticket } = row;
  const gt = useGT();
  const openLink = useOpenLink(context.threadRef);
  const [confirming, setConfirming] = useState(false);
  // The card lists a started ticket here only while no pull request of yours names it.
  const pickable = ticket.statusCategory === "new" || row.reason === "in-progress";
  const takenBy = ticket.assignee !== null && !row.mine ? ticket.assignee.name : null;
  const pickUp = () => {
    void context.launch(fillPrompt(context.config.prompts.pickUp, { key: ticket.key }));
    setConfirming(false);
  };
  return (
    <RowFrame
      tone={takenBy !== null || (row.mine && row.reason === null) ? "muted" : "warning"}
      title={ticket.title}
      status={ticket.assignee === null ? gt`Free` : ticket.status}
      meta={
        <>
          <Dot />
          <span>{ticket.key}</span>
          {takenBy ? (
            <>
              <Dot />
              <PersonBadge name={takenBy} />
            </>
          ) : null}
        </>
      }
      onOpen={(event) => void openLink(ticket.url, { event })}
      action={
        pickable && context.project !== null && !confirming ? (
          <ActionButton
            primary={primary}
            onClick={() => (takenBy ? setConfirming(true) : pickUp())}
          >
            {gt`Pick up`}
          </ActionButton>
        ) : null
      }
      extra={
        confirming && takenBy ? (
          <div className="relative mt-1 rounded-md bg-warning/10 p-2 text-2xs">
            {gt`${{ name: takenBy }} has this ticket. Pick it up anyway?`}
            <div className="mt-1.5 flex gap-1.5">
              <ActionButton primary onClick={pickUp}>
                {gt`Pick up`}
              </ActionButton>
              <ActionButton onClick={() => setConfirming(false)}>{gt`Cancel`}</ActionButton>
            </div>
          </div>
        ) : null
      }
    />
  );
}

function PullRequestRow({ row, context, primary }: RowProps<"pull-request">) {
  const { pr } = row;
  const gt = useGT();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(context.threadRef);
  const openLink = useOpenLink(context.threadRef);
  const thread = context.pullRequestThreads.get(pr.url) ?? null;
  const handoffs = usePullRequestHandoffs({
    environmentId: context.environmentId,
    detail: context.project
      ? {
          projectId: pr.projectId as ProjectId,
          workspaceRoot: context.project.workspaceRoot,
          url: pr.url,
        }
      : null,
  });
  const openThread = (threadId: ThreadId) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: context.environmentId, threadId },
    });
  const fix = async () => {
    const prompt = fillPrompt(context.config.prompts.fix, {
      number: pr.number,
      reason: fixReasonText(row.reason),
    });
    const modelSelection = context.resolveModel() ?? undefined;
    if (thread) {
      // A thread already on the model keeps its own options, such as effort.
      const onModel =
        thread.modelSelection?.instanceId === modelSelection?.instanceId &&
        thread.modelSelection?.model === modelSelection?.model;
      await openThread(thread.id);
      writeHandoffToComposer(
        { environmentId: context.environmentId, threadId: thread.id },
        { prompt, modelSelection: onModel ? undefined : modelSelection },
      );
      toastManager.add({
        type: "success",
        title: gt`The fix is in the thread's composer`,
        description: gt`Read it over, then send.`,
      });
      return;
    }
    await handoffs.startHandoff("my-work-fix", { prompt, modelSelection }, "worktree");
  };
  const ticket = row.tickets[0];
  const ready = row.state === "ready-to-merge";
  const working = thread?.working === true && !ready;
  // A draft is still being worked on, so its problem is noted, not raised.
  const raised = row.reason !== null && !pr.isDraft;
  const reasonLabel =
    row.reason === "conflicting"
      ? gt`Conflicts`
      : row.reason === "checks-failing"
        ? gt`Checks failing`
        : row.reason === "changes-requested"
          ? gt`Changes requested`
          : null;
  const status = working
    ? gt`Agent working`
    : ready
      ? gt`Ready to merge`
      : raised && reasonLabel !== null
        ? reasonLabel
        : row.state === "open-comments"
          ? row.openThreads === 1
            ? gt`1 open comment`
            : gt`${{ count: row.openThreads }} open comments`
          : row.state === "needs-approval"
            ? gt`Needs approval`
            : row.state === "draft"
              ? gt`Draft`
              : row.state === "approved"
                ? gt`Approved`
                : gt`In review`;
  const opensThread = working && thread !== null;
  const fixes = !opensThread && row.reason !== null && context.project !== null;
  const opensPr = ready || (row.state === "open-comments" && !fixes);
  return (
    <RowFrame
      tone={
        working
          ? "muted"
          : ready
            ? "success"
            : raised
              ? "destructive"
              : row.state === "open-comments"
                ? "warning"
                : "muted"
      }
      title={rowTitle(row, context.config.ticketPattern, context.sharedTickets)}
      status={status}
      agentWorking={working}
      meta={
        <>
          {reasonLabel !== null && !raised ? (
            <>
              <Dot />
              <span className="min-w-0 truncate text-warning-foreground/80">{reasonLabel}</span>
            </>
          ) : null}
          <Dot />
          <span>#{pr.number}</span>
          {/* The label, like the wider button, leaves no room for the age next to the status. */}
          {context.sessionPullRequestIds.has(pullRequestId(pr)) ? (
            <span className="min-w-0 truncate rounded bg-muted px-1 text-foreground/80">{gt`this session`}</span>
          ) : opensPr && !opensThread ? null : (
            <>
              <Dot />
              <span>{formatAge(pr.updatedAt, context.nowMs)}</span>
            </>
          )}
        </>
      }
      onOpen={(event) => openPrLink(event, pr.url)}
      action={
        opensThread ? (
          <ActionButton onClick={() => void openThread(thread.id)}>{gt`Open`}</ActionButton>
        ) : opensPr ? (
          <ActionButton primary={primary} onClick={(event) => openPrLink(event, pr.url)}>
            {gt`Open PR`}
          </ActionButton>
        ) : fixes ? (
          <ActionButton
            primary={primary}
            disabled={handoffs.handoff !== null}
            onClick={() => void fix()}
          >
            {gt`Fix`}
          </ActionButton>
        ) : null
      }
      more={[
        ...(thread !== null && !opensThread
          ? [{ label: gt`Open thread`, onSelect: () => void openThread(thread.id) }]
          : []),
        ...(ticket
          ? [
              {
                label: gt`Open ticket`,
                onSelect: (event: MouseEvent<HTMLElement>) => void openLink(ticket.url, { event }),
              },
            ]
          : []),
      ]}
    />
  );
}

function ReviewRow({ row, context, primary }: RowProps<"review">) {
  const { pr } = row;
  const gt = useGT();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(context.threadRef);
  const openLink = useOpenLink(context.threadRef);
  const { prompts } = context.config;
  const [starting, setStarting] = useState(false);
  const start = async (kind: ReviewKind) => {
    const template = prompts[kind];
    if (starting || template === undefined) return;
    setStarting(true);
    const started = await context
      .launchAndSend(fillPrompt(template, { number: pr.number }))
      .finally(() => setStarting(false));
    if (started === null) return;
    useMyWorkStore.getState().rememberReviewThread(pr.url, {
      environmentId: context.environmentId,
      threadId: started.threadId,
      draftId: started.draftId ?? "",
      kind,
      startedAt: new Date().toISOString(),
    });
  };
  const openReview = ({ thread, status }: StartedReview) => {
    if (status === "drafted" && thread.draftId !== "") {
      void navigate({ to: "/draft/$draftId", params: { draftId: thread.draftId } });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.threadId },
    });
  };

  const reviews = (context.startedReviews.get(pr.url) ?? []).filter(
    (review) => review.status !== "gone",
  );
  const latest = reviews[0] ?? null;
  const move = context.reviewMoves.get(pr.url) ?? "review";
  const viewerReview = context.viewerReviews.get(pr.url) ?? null;
  const canRecheck = canRecheckFixes(context.config, viewerReview);
  const reviewKind: ReviewKind = prompts.combined === undefined ? "review" : "combined";
  const author = pr.authorName ?? pr.authorLogin;
  const ticket = row.tickets[0];
  const settled = viewerReview !== null && !viewerReview.newCommitsSince && !row.requested;

  const outcome = (review: StartedReview): { status: string; tone: Tone } => {
    const recheck = review.thread.kind === "recheck";
    const count = review.result?.findings;
    if (count === undefined) {
      if (review.status === "stopped") {
        return { status: recheck ? gt`Check stopped` : gt`Review stopped`, tone: "warning" };
      }
      return { status: recheck ? gt`Fixes checked` : gt`Review done`, tone: "info" };
    }
    if (count === 0) {
      return { status: recheck ? gt`All fixed` : gt`No findings`, tone: "success" };
    }
    if (recheck) return { status: gt`${{ count }} still open`, tone: "info" };
    return { status: count === 1 ? gt`1 finding` : gt`${{ count }} findings`, tone: "info" };
  };
  const shown = ((): { status: string; tone: Tone; open?: string } => {
    if (latest !== null) {
      if (move === "wait") {
        const age = formatAge(latest.startedAt, context.nowMs);
        return {
          status:
            latest.thread.kind === "recheck"
              ? gt`Checking fixes, ${{ age }}`
              : gt`Reviewing, ${{ age }}`,
          tone: "muted",
          open: gt`Open`,
        };
      }
      if (move === "send") return { status: gt`Not sent yet`, tone: "warning", open: gt`Open` };
      if (move === "answer") {
        return { status: gt`Has a question`, tone: "warning", open: gt`Answer` };
      }
      if (move === "read") return { ...outcome(latest), open: gt`Read` };
    }
    if (viewerReview?.newCommitsSince) return { status: gt`New commits`, tone: "info" };
    if (row.requested) return { status: gt`Review asked`, tone: "info" };
    if (settled) return { status: gt`Reviewed by you`, tone: "muted" };
    return { status: gt`Not reviewed`, tone: "info" };
  })();
  const openLabels: Record<ReviewKind, string> = {
    combined: gt`Open review`,
    review: gt`Open Claude review`,
    swarm: gt`Open swarm review`,
    recheck: gt`Open fixes check`,
  };
  const buttonOpens = shown.open !== undefined;
  const buttonStarts: ReviewKind | null =
    buttonOpens || settled ? null : move === "check-fixes" ? "recheck" : reviewKind;
  const startable = context.project !== null && move !== "wait" && !starting;
  const startItem = (kind: ReviewKind, label: string, offered: boolean): MoreItem[] =>
    startable && offered && buttonStarts !== kind
      ? [{ label, onSelect: () => void start(kind) }]
      : [];
  const reviewedBefore = latest !== null || viewerReview !== null;

  return (
    <RowFrame
      tone={shown.tone}
      title={rowTitle(row, context.config.ticketPattern, context.sharedTickets)}
      status={shown.status}
      agentWorking={move === "wait"}
      meta={
        <>
          <Dot />
          <span>#{pr.number}</span>
          {author ? (
            <>
              <Dot />
              <PersonBadge name={author} />
            </>
          ) : null}
        </>
      }
      onOpen={(event) => openPrLink(event, pr.url)}
      action={
        latest !== null && shown.open !== undefined ? (
          <ActionButton primary={primary} onClick={() => openReview(latest)}>
            {shown.open}
          </ActionButton>
        ) : buttonStarts !== null && context.project !== null ? (
          <ActionButton
            primary={primary}
            disabled={starting}
            onClick={() => void start(buttonStarts)}
          >
            {starting ? gt`Starting…` : buttonStarts === "recheck" ? gt`Check fixes` : gt`Review`}
          </ActionButton>
        ) : null
      }
      more={[
        ...reviews
          .filter((review) => !buttonOpens || review !== latest)
          .map((review) => ({
            label: openLabels[review.thread.kind],
            onSelect: () => openReview(review),
          })),
        ...startItem("recheck", gt`Check fixes`, canRecheck),
        ...startItem(reviewKind, reviewedBefore ? gt`Review again` : gt`Review`, true),
        ...startItem("swarm", gt`Gemini swarm`, prompts.combined === undefined),
        ...(ticket
          ? [
              {
                label: gt`Open ticket`,
                onSelect: (event: MouseEvent<HTMLElement>) => void openLink(ticket.url, { event }),
              },
            ]
          : []),
      ]}
    />
  );
}

import { formatModelSelectionEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import { useState, type MouseEvent, type ReactElement, type ReactNode } from "react";

import { useOpenLink } from "../../browser/useOpenLink";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useQuietThreadShell, useThreadStructureValue } from "../../state/entities";
import {
  useEnvironmentLabel,
  useEnvironmentProvidersIgnoringCheckedAt,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { textDirection } from "../../textDirection";
import { formatShortTimestamp } from "../../timestampFormat";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveChangesTotals } from "../GitActionsControl.logic";
import { resolveDisplayedThreadPr } from "../ThreadStatusIndicators";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatAge, ticketKeysIn } from "./myWork.logic";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import { ActionButton, FoldButton } from "./ThreadDetailsMyWorkRows";
import { selectPendingRequests } from "./threadSelections";
import {
  closingQuestions,
  currentTask,
  selectSessionMessage,
  selectUnansweredReply,
  sessionHeadline,
  sessionPullRequests,
  sessionStatus,
  shortMachineName,
  withClosingQuestions,
  type SessionPullRequestState,
  type SessionState,
} from "./threadWork.logic";
import { useMyWorkConfig } from "./useMyWorkConfig";

const STATE_TONE: Record<SessionState, { readonly rail: string; readonly text: string }> = {
  "needs-you": {
    rail: "before:bg-indigo-500 dark:before:bg-indigo-300",
    text: "text-indigo-600 dark:text-indigo-300",
  },
  "setting-up": { rail: "before:bg-info", text: "text-info-foreground" },
  working: { rail: "before:bg-info", text: "text-info-foreground" },
  waiting: { rail: "before:bg-muted-foreground/60", text: "text-foreground/80" },
  connecting: { rail: "before:bg-border", text: "text-muted-foreground" },
  offline: { rail: "before:bg-border", text: "text-muted-foreground" },
  limited: { rail: "before:bg-warning", text: "text-warning-foreground" },
  failed: { rail: "before:bg-destructive", text: "text-destructive-foreground" },
  stopped: { rail: "before:bg-border", text: "text-foreground/80" },
  done: { rail: "before:bg-success", text: "text-success-foreground" },
};
const BUSY_STATES: ReadonlySet<SessionState> = new Set([
  "needs-you",
  "setting-up",
  "working",
  "waiting",
  "connecting",
  "offline",
]);
const LISTED_LINES = 3;

interface PullRequestLine {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: SessionPullRequestState | null;
}

/** What the open thread is doing, what comes next, and the pull requests it made. */
export function ThreadDetailsThreadWork({
  threadRef,
  taskList,
  gitCwd,
  contextPercentage,
  onAnswer,
  onOpenChanges,
}: {
  threadRef: ScopedThreadRef;
  taskList: TaskListPlan | null;
  /** Null where the thread's folder is no repository. */
  gitCwd: string | null;
  contextPercentage: number | null;
  onAnswer: () => void;
  onOpenChanges?: (() => void) | undefined;
}) {
  const thread = useQuietThreadShell(threadRef);
  const git = useEnvironmentQuery(
    gitCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd: gitCwd },
        }),
  ).data;
  const [showsDetails, setShowsDetails] = useState(false);
  const gt = useGT();
  if (thread === null) return null;
  return (
    <div className="flex flex-col gap-1 px-1 py-1 text-xs">
      <SessionStatusRow
        threadRef={threadRef}
        thread={thread}
        taskList={taskList}
        onAnswer={onAnswer}
      />
      <SessionPullRequests threadRef={threadRef} thread={thread} git={git} />
      <section className="flex flex-col">
        <FoldButton
          label={gt({ context: "opens more facts about the session" })`Details`}
          open={showsDetails}
          onToggle={() => setShowsDetails(!showsDetails)}
        />
        {showsDetails ? (
          <SessionFacts
            threadRef={threadRef}
            thread={thread}
            taskList={taskList}
            git={git}
            contextPercentage={contextPercentage}
            onOpenChanges={onOpenChanges}
          />
        ) : null}
      </section>
    </div>
  );
}

function SessionStatusRow({
  threadRef,
  thread,
  taskList,
  onAnswer,
}: {
  threadRef: ScopedThreadRef;
  thread: EnvironmentThreadShell;
  taskList: TaskListPlan | null;
  onAnswer: () => void;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const machine = useEnvironmentLabel(threadRef.environmentId);
  const requests = useThreadStructureValue(threadRef, selectPendingRequests);
  const message = useThreadStructureValue(threadRef, selectSessionMessage);
  const reply = useThreadStructureValue(threadRef, selectUnansweredReply);
  const runStatus = sessionStatus(thread);
  if (runStatus === null) return null;

  const questions = reply === null ? [] : closingQuestions(reply);
  const status = withClosingQuestions(runStatus, thread, questions);
  const { state, since } = status;
  const asksInReply = status !== runStatus;
  const task =
    taskList === null || asksInReply || !BUSY_STATES.has(state) ? null : currentTask(taskList);
  const approval = requests?.approvals[0];
  const tasks = thread.pendingBackgroundTasks;
  const headline = sessionHeadline({
    state,
    question: asksInReply
      ? (questions[0] ?? null)
      : (requests?.userInputs[0]?.questions[0]?.question ??
        approval?.reason ??
        approval?.detail ??
        null),
    error: thread.runtime?.lastError ?? null,
    background:
      (tasks.find((candidate) => candidate.needsUserAction === true) ?? tasks[0])?.description ??
      null,
    step: task?.text ?? null,
    message,
  });
  const labels: Record<SessionState, string> = {
    "needs-you": gt({ context: "thread status" })`Needs you`,
    "setting-up": gt`Setting up`,
    working: gt({ context: "thread status" })`Working`,
    waiting: gt({ context: "thread status" })`Waiting`,
    connecting: gt`Connecting`,
    offline: gt`Offline`,
    limited: gt({ context: "thread status: usage limited" })`Limited`,
    failed: gt({ context: "thread status" })`Failed`,
    stopped: gt({ context: "thread status: the user stopped it" })`Stopped`,
    done: gt({ context: "thread status" })`Done`,
  };
  const age = since === null ? null : formatAge(since, nowMs);
  const resetsAt = thread.runtime?.usageLimitResetAt ?? null;
  const subagents = thread.runningSubagentCount ?? 0;
  const facts = [
    state === "limited" && resetsAt !== null
      ? gt`resumes ${{ time: formatShortTimestamp(resetsAt, timestampFormat) }}`
      : age === null
        ? null
        : BUSY_STATES.has(state)
          ? age
          : gt`${{ age }} ago`,
    task === null ? null : gt`step ${{ step: task.done + 1 }}/${{ total: task.total }}`,
    subagents === 0
      ? null
      : subagents === 1
        ? gt`1 subagent`
        : gt`${{ count: subagents }} subagents`,
  ]
    .filter((fact) => fact !== null)
    .join(" · ");
  const listed = asksInReply ? questions.slice(1) : (task?.next ?? []);
  return (
    <div
      className={cn(
        "relative py-1 ps-3.5 pe-1.5 before:absolute before:start-0.5 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-full",
        STATE_TONE[state].rail,
      )}
    >
      <div className="flex items-baseline gap-1.5 whitespace-nowrap text-muted-foreground tabular-nums">
        <span className={cn("shrink-0 font-semibold", STATE_TONE[state].text)}>
          {labels[state]}
        </span>
        <FullText text={facts} render={<span className="min-w-0 truncate" />} />
        {machine === null ? null : (
          <FullText
            text={machine}
            render={<span className="ms-auto max-w-[45%] shrink-0 truncate ps-1" dir="auto" />}
          >
            {shortMachineName(machine)}
          </FullText>
        )}
      </div>
      {headline === null ? null : (
        <FullText
          text={headline}
          render={
            <p
              className={cn(
                "mt-1 text-sm leading-snug wrap-anywhere text-foreground",
                state === "needs-you" ? "line-clamp-5" : "line-clamp-2",
              )}
              dir="auto"
            />
          }
        />
      )}
      {listed.length > 0 ? (
        <ul
          aria-label={asksInReply ? gt`More questions` : gt`Next steps`}
          data-thread-details-session-list
          className={cn(
            "mt-1.5 flex flex-col gap-0.5",
            asksInReply ? "text-foreground/80" : "text-muted-foreground",
          )}
        >
          {listed.slice(0, LISTED_LINES).map((text, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- lines can repeat their text and hold no state
            <li key={index} className="flex min-w-0 gap-2">
              <span aria-hidden className="shrink-0 opacity-60">
                {asksInReply ? "?" : "○"}
              </span>
              <FullText
                text={text}
                render={
                  <span
                    className={cn("min-w-0", asksInReply ? "line-clamp-2" : "truncate")}
                    dir="auto"
                  />
                }
              />
            </li>
          ))}
          {listed.length > LISTED_LINES ? (
            <li className="ps-4.5">{gt`and ${{ count: listed.length - LISTED_LINES }} more`}</li>
          ) : null}
        </ul>
      ) : null}
      {status.answerable ? (
        <div className="mt-1.5 flex justify-end">
          <ActionButton primary onClick={onAnswer}>
            {gt({ context: "verb: answer the agent's question" })`Answer`}
          </ActionButton>
        </div>
      ) : null}
    </div>
  );
}

function SessionPullRequests({
  threadRef,
  thread,
  git,
}: {
  threadRef: ScopedThreadRef;
  thread: EnvironmentThreadShell;
  git: VcsStatusResult | null;
}) {
  const gt = useGT();
  const openPrLink = useOpenPrLink(threadRef);
  const [open, setOpen] = useState(false);
  const links = pullRequestListLines(resolveThreadPullRequestChains(thread.pullRequests)).map(
    ({ link }) => link,
  );
  const { shown, folded } = sessionPullRequests(links);
  const toLine = ({ link, state }: (typeof shown)[number]): PullRequestLine => ({
    number: link.number,
    url: link.url,
    title: link.snapshot?.title ?? link.repository,
    state,
  });
  // The branch's own pull request, while the thread holds no link to it yet.
  const branchPr =
    links.length > 0
      ? null
      : resolveDisplayedThreadPr({
          threadBranch: thread.branch,
          gitStatus: git,
          pullRequests: thread.pullRequests,
        });
  const lines: ReadonlyArray<PullRequestLine> =
    branchPr === null
      ? shown.map(toLine)
      : [{ ...branchPr, state: branchPr.isDraft === true ? "draft" : "open" }];
  if (lines.length === 0) return null;
  const row = (line: PullRequestLine) => (
    <PullRequestLineRow
      key={line.url}
      line={line}
      onOpen={(event) => openPrLink(event, line.url)}
    />
  );
  return (
    <section
      aria-label={gt`Pull requests`}
      data-thread-details-session-list
      className="mx-1 flex flex-col border-t border-border/65 pt-1"
    >
      <ul className="flex flex-col">
        {lines.map(row)}
        {open ? folded.map(toLine).map(row) : null}
      </ul>
      {folded.length > 0 ? (
        <FoldButton
          label={gt`${{ count: folded.length }} more`}
          open={open}
          onToggle={() => setOpen(!open)}
        />
      ) : null}
    </section>
  );
}

const PULL_REQUEST_TONE: Partial<Record<SessionPullRequestState, string>> = {
  conflicts: "text-destructive-foreground",
  "checks-failing": "text-destructive-foreground",
  "changes-requested": "text-destructive-foreground",
  approved: "text-success-foreground",
};

function PullRequestLineRow(props: {
  line: PullRequestLine;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  const { number, title, state } = props.line;
  const labels: Record<SessionPullRequestState, string> = {
    conflicts: gt`Conflicts`,
    "checks-failing": gt`Checks failing`,
    "changes-requested": gt`Changes requested`,
    approved: gt({ context: "review decision" })`Approved`,
    "checks-running": gt`Checks running`,
    "in-review": gt`In review`,
    open: gt({ context: "pull request state" })`Open`,
    draft: gt({ context: "pull request state" })`Draft`,
    merged: gt({ context: "pull request state" })`Merged`,
    closed: gt({ context: "pull request state" })`Closed`,
  };
  return (
    <li>
      <button
        type="button"
        onClick={props.onOpen}
        className="flex w-full items-baseline gap-2 rounded-md py-1 ps-2.5 pe-1.5 text-start whitespace-nowrap outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.06]"
      >
        <span className="shrink-0 tabular-nums">#{number}</span>
        <FullText
          text={title}
          render={
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground"
              dir={textDirection(title)}
            />
          }
        />
        {state === null ? null : (
          <span className={cn("shrink-0", PULL_REQUEST_TONE[state] ?? "text-muted-foreground")}>
            {labels[state]}
          </span>
        )}
      </button>
    </li>
  );
}

function SessionFacts({
  threadRef,
  thread,
  taskList,
  git,
  contextPercentage,
  onOpenChanges,
}: {
  threadRef: ScopedThreadRef;
  thread: EnvironmentThreadShell;
  taskList: TaskListPlan | null;
  git: VcsStatusResult | null;
  contextPercentage: number | null;
  onOpenChanges: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const openLink = useOpenLink(threadRef);
  const config = useMyWorkConfig(usePrimaryEnvironmentId() ?? threadRef.environmentId);
  const provider = useEnvironmentProvidersIgnoringCheckedAt()
    .get(threadRef.environmentId)
    ?.find(({ instanceId }) => instanceId === thread.modelSelection.instanceId);
  const issues = thread.issues ?? [];
  const story =
    issues.length > 0 || config === null
      ? []
      : ticketKeysIn(`${thread.title} ${thread.branch ?? ""}`, config.ticketPattern);
  const changes = resolveChangesTotals(git);
  const changed = changes !== null && changes.insertions + changes.deletions > 0 ? changes : null;
  const model = provider?.models.find(({ slug }) => slug === thread.modelSelection.model);
  const effort = formatModelSelectionEffort(thread.modelSelection, provider?.models);
  const done = taskList?.steps.filter(({ status }) => status === "completed").length ?? 0;
  const count = new Intl.NumberFormat(locale);
  return (
    <dl
      data-thread-details-session-list
      className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 px-2.5 pt-0.5 pb-1"
    >
      {issues.length > 0 ? (
        <Fact label={gt({ context: "a tracker issue" })`Story`}>
          <span className="flex min-w-0 flex-wrap gap-x-2">
            {issues.map((issue) => (
              <FullText
                key={issue.url}
                text={issue.title}
                render={
                  <button
                    type="button"
                    className="underline-offset-2 hover:underline"
                    onClick={(event) => void openLink(issue.url, { event })}
                  />
                }
              >
                {issue.displayKey}
              </FullText>
            ))}
          </span>
        </Fact>
      ) : story.length > 0 ? (
        <Fact label={gt({ context: "a tracker issue" })`Story`}>{story.join(", ")}</Fact>
      ) : null}
      {thread.branch === null ? null : (
        <Fact label={gt`Branch`}>
          <FullText text={thread.branch} render={<span className="block truncate" dir="ltr" />} />
        </Fact>
      )}
      {changed === null ? null : (
        <Fact label={gt({ context: "version control changes" })`Changes`}>
          <button
            type="button"
            disabled={onOpenChanges === undefined}
            onClick={onOpenChanges}
            aria-label={gt`Changes: ${{ additions: changed.insertions }} additions, ${{ deletions: changed.deletions }} deletions`}
            className="underline-offset-2 tabular-nums enabled:hover:underline"
          >
            <span className="text-diff-addition-foreground">
              +{count.format(changed.insertions)}
            </span>{" "}
            <span className="text-diff-deletion-foreground">
              -{count.format(changed.deletions)}
            </span>
          </button>
        </Fact>
      )}
      <Fact label={gt({ context: "AI model" })`Model`}>
        {[
          model
            ? getTriggerDisplayModelName(model, provider?.driver)
            : formatModelSlugName(thread.modelSelection.model),
          effort,
        ]
          .filter(Boolean)
          .join(" · ")}
      </Fact>
      {contextPercentage === null ? null : (
        <Fact label={gt({ context: "the model's context window" })`Context`}>
          {gt`${{ percentage: Math.round(contextPercentage) }}% used`}
        </Fact>
      )}
      <Fact label={gt({ context: "when the session began" })`Started`}>
        {new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
          new Date(thread.createdAt),
        )}
      </Fact>
      {taskList === null || done === 0 ? null : (
        <Fact label={gt({ context: "steps of the agent's plan" })`Steps`}>
          {gt`${{ done }} of ${{ total: taskList.steps.length }} done`}
        </Fact>
      )}
    </dl>
  );
}

/** Text that may be cut off or shortened, with all of it in a tooltip beside the card. */
function FullText(props: { text: string; render: ReactElement; children?: ReactNode }) {
  return (
    <SharedTooltipTrigger label={props.text} side="left" render={props.render}>
      {props.children ?? props.text}
    </SharedTooltipTrigger>
  );
}

function Fact(props: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0">{props.children}</dd>
    </>
  );
}

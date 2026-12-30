import type { PullRequestActivity } from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Everything specific to one person's tracker and repository comes from this local file.
export const MY_WORK_CONFIG_PATH = "~/.t3-frontend/my-work.json";

const MyWorkConfigSchema = Schema.Struct({
  sprintFile: Schema.NonEmptyString,
  staleAfterMinutes: Schema.Number,
  /** A file an outside sync job watches; writing it asks for a fresh sprint list. */
  sprintSyncRequest: Schema.optional(
    Schema.Struct({ cwd: Schema.NonEmptyString, relativePath: Schema.NonEmptyString }),
  ),
  reviewResultFile: Schema.optional(Schema.NonEmptyString),
  jiraAccountId: Schema.NonEmptyString,
  ticketPattern: Schema.NonEmptyString,
  workspaceRoot: Schema.NonEmptyString,
  model: Schema.Struct({ provider: Schema.NonEmptyString, model: Schema.NonEmptyString }),
  prompts: Schema.Struct({
    pickUp: Schema.NonEmptyString,
    review: Schema.NonEmptyString,
    swarm: Schema.NonEmptyString,
    combined: Schema.optional(Schema.NonEmptyString),
    recheck: Schema.optional(Schema.NonEmptyString),
    fix: Schema.NonEmptyString,
  }),
});
export type MyWorkConfig = typeof MyWorkConfigSchema.Type;

const SprintTicketSchema = Schema.Struct({
  key: Schema.NonEmptyString,
  title: Schema.String,
  type: Schema.String,
  rank: Schema.Number,
  status: Schema.String,
  statusCategory: Schema.String,
  assignee: Schema.NullOr(Schema.Struct({ accountId: Schema.String, name: Schema.String })),
  updated: Schema.String,
  url: Schema.String,
});
export type SprintTicket = typeof SprintTicketSchema.Type;

const SprintFileSchema = Schema.Struct({
  generatedAt: Schema.String,
  sprint: Schema.Struct({
    name: Schema.String,
    startDate: Schema.NullishOr(Schema.String),
    endDate: Schema.NullishOr(Schema.String),
  }),
  tickets: Schema.Array(SprintTicketSchema),
});
export type SprintFile = typeof SprintFileSchema.Type;

function parseJson<A>(schema: Schema.Codec<A, unknown>, text: string): A | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return Option.getOrNull(Schema.decodeUnknownOption(schema)(value));
}

export function parseMyWorkConfig(text: string): MyWorkConfig | null {
  return parseJson(MyWorkConfigSchema as Schema.Codec<MyWorkConfig, unknown>, text);
}

export function parseSprintFile(text: string): SprintFile | null {
  return parseJson(SprintFileSchema as Schema.Codec<SprintFile, unknown>, text);
}

export interface MyWorkPullRequest {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isDraft: boolean;
  readonly mergeability: "mergeable" | "conflicting" | "unknown";
  readonly rebaseRequired?: boolean | undefined;
  readonly reviewDecision?: "approved" | "changes-requested" | "review-required" | undefined;
  readonly checksState?: "passing" | "failing" | "pending" | undefined;
  readonly updatedAt: string;
  readonly authorLogin: string | null;
  readonly authorName: string | null;
  readonly viewerReviewRequested: boolean;
}

export type NeedsYouReason = "conflicting" | "checks-failing" | "changes-requested";
export type PullRequestRowState =
  | "draft"
  | "ready-to-merge"
  | "open-comments"
  | "approved"
  | "needs-approval"
  | "in-review";

export type MyWorkRow =
  | {
      readonly kind: "pull-request";
      readonly pr: MyWorkPullRequest;
      readonly tickets: ReadonlyArray<SprintTicket>;
      readonly reason: NeedsYouReason | null;
      readonly state: PullRequestRowState;
      /** Unresolved review threads, only read once somebody approved. */
      readonly openThreads: number;
    }
  | {
      readonly kind: "review";
      readonly pr: MyWorkPullRequest;
      readonly tickets: ReadonlyArray<SprintTicket>;
      readonly requested: boolean;
      readonly newCommitsSinceReview?: boolean;
    }
  | {
      readonly kind: "ticket";
      readonly ticket: SprintTicket;
      readonly mine: boolean;
      readonly reason: "to-do" | "in-progress" | null;
    };

export interface MyWorkSections {
  readonly needsYou: ReadonlyArray<MyWorkRow>;
  readonly toReview: ReadonlyArray<MyWorkRow>;
  readonly toPickUp: ReadonlyArray<MyWorkRow>;
  readonly assignedToOthers: ReadonlyArray<MyWorkRow>;
  readonly waiting: ReadonlyArray<MyWorkRow>;
}

export function ticketKeysIn(text: string, pattern: string): ReadonlyArray<string> {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "gi");
  } catch {
    return [];
  }
  return [...new Set(Array.from(text.matchAll(regex), (match) => match[0].toUpperCase()))];
}

export function needsYouReason(pr: MyWorkPullRequest): NeedsYouReason | null {
  if (pr.mergeability === "conflicting") return "conflicting";
  if (pr.checksState === "failing") return "checks-failing";
  if (pr.reviewDecision === "changes-requested") return "changes-requested";
  return null;
}

export function pullRequestRowState(
  pr: MyWorkPullRequest,
  input: {
    /** The branches of open pull requests: one stacked on those cannot merge yet. */
    readonly openHeads: ReadonlySet<string>;
    readonly hostApprovedUrls: ReadonlySet<string> | null;
    readonly openThreads: number | undefined;
  },
): PullRequestRowState {
  const { openHeads, hostApprovedUrls, openThreads } = input;
  if (pr.isDraft) return "draft";
  if (pr.reviewDecision !== "approved") return "in-review";
  if (openThreads !== undefined && openThreads > 0) return "open-comments";
  if (hostApprovedUrls?.has(pr.url) === false) return "needs-approval";
  const ready =
    hostApprovedUrls !== null &&
    openThreads !== undefined &&
    pr.mergeability === "mergeable" &&
    pr.rebaseRequired !== true &&
    pr.checksState !== "failing" &&
    pr.checksState !== "pending" &&
    !openHeads.has(`${pr.repository}:${pr.baseBranch}`);
  return ready ? "ready-to-merge" : "approved";
}

const isSubtask = (ticket: SprintTicket) => /sub-?task/i.test(ticket.type);
const isInProgressName = (ticket: SprintTicket) =>
  ticket.status.trim().toLowerCase() === "in progress";
const byRank = (a: SprintTicket, b: SprintTicket) => a.rank - b.rank;
const newestFirst = (a: MyWorkPullRequest, b: MyWorkPullRequest) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

export function deriveMyWorkSections(input: {
  readonly config: Pick<MyWorkConfig, "jiraAccountId" | "ticketPattern">;
  readonly sprint: SprintFile | null;
  readonly authored: ReadonlyArray<MyWorkPullRequest>;
  readonly reviewing: ReadonlyArray<MyWorkPullRequest>;
  /** Every open pull request of the project, for teammates' work on sprint tickets. */
  readonly team?: ReadonlyArray<MyWorkPullRequest>;
  /** The signed-in login on the host, so the viewer's own pull requests never count as team work. */
  readonly viewerLogin?: string | null;
  /** Pull requests a review was started on from the card, kept whatever their ticket. */
  readonly reviewedUrls?: ReadonlySet<string>;
  /**
   * Own pull requests the host itself counts as approved. `reviewDecision` also says approved for
   * an old approval the host no longer counts. Until this is read, nothing is ready to merge.
   */
  readonly hostApprovedUrls?: ReadonlySet<string> | null;
  /** Unresolved review threads by url. One that is missing is not read yet. */
  readonly openThreads?: ReadonlyMap<string, number>;
}): MyWorkSections {
  const tickets = input.sprint?.tickets ?? [];
  const ticketByKey = new Map(tickets.map((ticket) => [ticket.key.toUpperCase(), ticket]));
  const attached = new Set<string>();
  const isMine = (ticket: SprintTicket) =>
    ticket.assignee?.accountId === input.config.jiraAccountId;

  const chainOf = (pr: MyWorkPullRequest) =>
    ticketKeysIn(`${pr.title} ${pr.headBranch}`, input.config.ticketPattern)
      .map((key) => ticketByKey.get(key))
      .filter((ticket): ticket is SprintTicket => ticket !== undefined);
  const openHeads = new Set(
    [...input.authored, ...(input.team ?? [])].map((pr) => `${pr.repository}:${pr.headBranch}`),
  );
  const prRows = [...input.authored].sort(newestFirst).map((pr) => {
    const chain = chainOf(pr);
    for (const ticket of chain) attached.add(ticket.key.toUpperCase());
    const openThreads = input.openThreads?.get(pr.url);
    return {
      kind: "pull-request" as const,
      pr,
      tickets: chain,
      reason: needsYouReason(pr),
      state: pullRequestRowState(pr, {
        openHeads,
        hostApprovedUrls: input.hostApprovedUrls ?? null,
        openThreads,
      }),
      openThreads: openThreads ?? 0,
    };
  });

  const authoredUrls = new Set(input.authored.map((pr) => pr.url));
  const viewerLogin = input.viewerLogin?.toLowerCase() ?? null;
  const reviewCandidates = new Map<string, MyWorkPullRequest>();
  for (const pr of [...input.reviewing, ...(input.team ?? [])]) {
    if (!reviewCandidates.has(pr.url)) reviewCandidates.set(pr.url, pr);
  }
  const toReview: MyWorkRow[] = [...reviewCandidates.values()]
    .filter(
      (pr) =>
        !pr.isDraft &&
        !authoredUrls.has(pr.url) &&
        (viewerLogin === null || pr.authorLogin?.toLowerCase() !== viewerLogin),
    )
    .map((pr) => ({ pr, tickets: chainOf(pr), requested: pr.viewerReviewRequested }))
    .filter(
      (candidate) =>
        candidate.requested ||
        (candidate.pr.reviewDecision !== "approved" &&
          (candidate.tickets.length > 0 || input.reviewedUrls?.has(candidate.pr.url) === true)),
    )
    .sort((a, b) => Number(b.requested) - Number(a.requested) || newestFirst(a.pr, b.pr))
    .map((candidate) => ({ kind: "review", ...candidate }));

  const needsYouTickets: SprintTicket[] = [];
  const free: SprintTicket[] = [];
  const others: SprintTicket[] = [];
  const waitingTickets: SprintTicket[] = [];
  for (const ticket of tickets) {
    if (attached.has(ticket.key.toUpperCase())) continue;
    if (isSubtask(ticket) || ticket.statusCategory === "done") continue;
    if (ticket.statusCategory === "new") {
      if (isMine(ticket)) needsYouTickets.push(ticket);
      else if (ticket.assignee === null) free.push(ticket);
      else others.push(ticket);
    } else if (isMine(ticket)) {
      if (isInProgressName(ticket)) needsYouTickets.push(ticket);
      else waitingTickets.push(ticket);
    }
  }

  const ticketRow = (ticket: SprintTicket): MyWorkRow => ({
    kind: "ticket",
    ticket,
    mine: isMine(ticket),
    reason: !isMine(ticket)
      ? null
      : ticket.statusCategory === "new"
        ? "to-do"
        : isInProgressName(ticket)
          ? "in-progress"
          : null,
  });

  const isReady = (row: (typeof prRows)[number]) => row.state === "ready-to-merge";
  const isRaised = (row: (typeof prRows)[number]) =>
    (row.reason !== null && !row.pr.isDraft) || row.state === "open-comments";
  return {
    needsYou: [
      ...prRows.filter(isReady),
      ...prRows.filter(isRaised),
      ...needsYouTickets.sort(byRank).map(ticketRow),
    ],
    toReview,
    toPickUp: free.sort(byRank).map(ticketRow),
    assignedToOthers: others.sort(byRank).map(ticketRow),
    waiting: [
      ...prRows.filter((row) => !isReady(row) && !isRaised(row)),
      ...waitingTickets.sort(byRank).map(ticketRow),
    ],
  };
}

export interface ViewerReview {
  readonly reviewedAt: string | null;
  readonly newCommitsSince: boolean;
  /** Review threads the viewer opened, so there is something to check fixes for. */
  readonly openedThreads: number;
}

/** Null when the viewer has not reviewed; a bodyless review only shows in `reviewers`. */
export function viewerReviewOf(
  activity: Pick<PullRequestActivity, "reviewers" | "comments" | "reviewThreads" | "commits">,
  viewerLogin: string,
  requested = false,
): ViewerReview | null {
  const viewer = viewerLogin.toLowerCase();
  const isViewer = (login: string | undefined) => login?.toLowerCase() === viewer;
  const stamps = [
    ...activity.comments
      .filter((comment) => comment.kind === "review" && isViewer(comment.author?.login))
      .map((comment) => comment.createdAt),
    ...activity.reviewThreads.flatMap((thread) =>
      thread.comments
        .filter((comment) => isViewer(comment.author?.login))
        .map((comment) => comment.createdAt),
    ),
  ];
  // `reviewers` also names people who are only requested, so it proves nothing while a request is open.
  const listed =
    !requested && (activity.reviewers ?? []).some((reviewer) => isViewer(reviewer.login));
  if (!listed && stamps.length === 0) return null;
  const reviewedAt = stamps.reduce<string | null>(
    (latest, stamp) => (latest === null || Date.parse(stamp) > Date.parse(latest) ? stamp : latest),
    null,
  );
  const reviewedMs = reviewedAt === null ? null : Date.parse(reviewedAt);
  return {
    reviewedAt,
    newCommitsSince:
      reviewedMs !== null &&
      activity.commits.some((commit) => Date.parse(commit.committedDate) > reviewedMs),
    openedThreads: activity.reviewThreads.filter((thread) =>
      isViewer(thread.comments[0]?.author?.login),
    ).length,
  };
}

/**
 * Moves pull requests the viewer already reviewed, with nothing new since, out of to review.
 * A request always keeps one in, since re-requesting asks for another look.
 */
export function partitionReviewedRows(
  rows: ReadonlyArray<MyWorkRow>,
  reviews: ReadonlyMap<string, ViewerReview>,
): {
  readonly toReview: ReadonlyArray<MyWorkRow>;
  readonly reviewedByYou: ReadonlyArray<MyWorkRow>;
} {
  const toReview: MyWorkRow[] = [];
  const reviewedByYou: MyWorkRow[] = [];
  for (const row of rows) {
    const review = row.kind === "review" && !row.requested ? reviews.get(row.pr.url) : undefined;
    if (row.kind !== "review" || review === undefined) toReview.push(row);
    else if (review.newCommitsSince) toReview.push({ ...row, newCommitsSinceReview: true });
    else reviewedByYou.push(row);
  }
  return { toReview, reviewedByYou };
}

export function formatAge(iso: string, nowMs: number): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]!.charAt(0);
  const last = parts.length > 1 ? parts[parts.length - 1]!.charAt(0) : "";
  return `${first}${last}`.toUpperCase();
}

export function isSprintStale(
  sprint: Pick<SprintFile, "generatedAt"> | null,
  nowMs: number,
  staleAfterMinutes: number,
): boolean {
  if (sprint === null) return true;
  const generated = Date.parse(sprint.generatedAt);
  return !Number.isFinite(generated) || nowMs - generated > staleAfterMinutes * 60_000;
}

export function fillPrompt(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}

export function fixReasonText(reason: NeedsYouReason | null): string {
  switch (reason) {
    case "conflicting":
      return "has a conflict with its base branch";
    case "checks-failing":
      return "has failing checks";
    case "changes-requested":
      return "has changes requested";
    default:
      return "needs attention";
  }
}

export function formatSprintEnd(
  endDate: string | null | undefined,
  locale?: string,
): string | null {
  if (!endDate) return null;
  const end = Date.parse(endDate);
  if (!Number.isFinite(end)) return null;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(end);
}

export const SPRINT_SYNC_TIMEOUT_MS = 4 * 60_000;

/** A manual sync has landed once the file carries a different stamp than before it started. */
export function sprintSyncLanded(baseline: string | null, current: string | null): boolean {
  return current !== null && current !== baseline;
}

export type ReviewKind = "review" | "swarm" | "combined" | "recheck";

export interface ReviewResult {
  /** For a recheck, the comments that are still open. */
  readonly findings: number;
  readonly finishedAt: string | null;
}

/** Written by the review thread itself, so anything malformed reads as no result yet. */
export function parseReviewResult(text: string): ReviewResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const findings =
    typeof record.findings === "number"
      ? record.findings
      : typeof record.findings === "string"
        ? Number(record.findings)
        : Number.NaN;
  if (!Number.isInteger(findings) || findings < 0) return null;
  const finishedAt =
    typeof record.finishedAt === "string" && Number.isFinite(Date.parse(record.finishedAt))
      ? record.finishedAt
      : null;
  return { findings, finishedAt };
}

/** A result file left by an earlier review of the same pull request does not count. */
export function resultBelongsToRun(result: ReviewResult | null, startedAt: string): boolean {
  if (result === null) return false;
  if (result.finishedAt === null) return true;
  const started = Date.parse(startedAt);
  return !Number.isFinite(started) || Date.parse(result.finishedAt) >= started - 60_000;
}

export function reviewResultPath(template: string, number: number, kind: ReviewKind): string {
  return fillPrompt(template, { number, kind });
}

/** The first line of a prompt, short enough for a thread title. */
export function promptTitle(prompt: string): string {
  const line = prompt.trim().split("\n", 1)[0]?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export type ReviewRunStatus = "drafted" | "running" | "asking" | "stopped" | "done" | "gone";

/** A thread can lag behind its start for a moment, so only a missing thread past this is gone. */
export const REVIEW_THREAD_GRACE_MS = 2 * 60_000;

export function resolveReviewRunStatus(input: {
  readonly thread: {
    readonly hasRun: boolean;
    readonly runCompleted: boolean;
    /** Also true between runs, while subagents the thread waits on still work. */
    readonly atWork: boolean;
    readonly asksUser: boolean;
    readonly runFailed: boolean;
  } | null;
  readonly startedDirectly: boolean;
  readonly draftExists: boolean;
  readonly shellsBootstrapped: boolean;
  readonly startedAtMs: number;
  readonly nowMs: number;
}): ReviewRunStatus {
  if (input.thread !== null) {
    if (input.thread.asksUser) return "asking";
    if (input.thread.atWork) return "running";
    if (!input.thread.hasRun) return input.startedDirectly ? "running" : "drafted";
    if (input.thread.runFailed) return "stopped";
    return input.thread.runCompleted ? "done" : "running";
  }
  if (!input.startedDirectly && input.draftExists) return "drafted";
  const settling =
    !input.shellsBootstrapped ||
    !Number.isFinite(input.startedAtMs) ||
    input.nowMs - input.startedAtMs < REVIEW_THREAD_GRACE_MS;
  if (settling) return input.startedDirectly ? "running" : "drafted";
  return "gone";
}

/** What a pull request to review asks of the viewer; "wait" while an agent still works on it. */
export type ReviewMove = "wait" | "send" | "answer" | "read" | "check-fixes" | "review";

export interface ReviewRun {
  readonly status: ReviewRunStatus;
  readonly startedAt: string;
  readonly result: ReviewResult | null;
}

export function resolveReviewMove(input: {
  /** The newest review started from the card. */
  readonly run: ReviewRun | null;
  readonly review: ViewerReview | null;
  readonly canRecheck: boolean;
}): ReviewMove {
  const { run, review } = input;
  if (run !== null && run.status !== "gone") {
    if (run.status === "drafted") return "send";
    if (run.result === null && run.status === "asking") return "answer";
    if (run.result === null && run.status === "running") return "wait";
    // A review the viewer posted after the run finished means its outcome was used.
    const used =
      review !== null &&
      (review.reviewedAt === null ||
        Date.parse(review.reviewedAt) > Date.parse(run.result?.finishedAt ?? run.startedAt));
    if (!used) return "read";
  }
  return review?.newCommitsSince === true && input.canRecheck ? "check-fixes" : "review";
}

/** Fixes can only be checked against review threads the viewer opened. */
export function canRecheckFixes(
  config: Pick<MyWorkConfig, "prompts">,
  review: ViewerReview | null,
): boolean {
  return config.prompts.recheck !== undefined && (review?.openedThreads ?? 0) > 0;
}

/** Rows past this fold away, so the card stays a short list. */
export const MY_WORK_QUEUE_LIMIT = 5;

export interface MyWorkQueue {
  /** The viewer's move, quickest to finish first. */
  readonly yours: ReadonlyArray<MyWorkRow>;
  /** An agent works on it now. */
  readonly agents: ReadonlyArray<MyWorkRow>;
  readonly waiting: ReadonlyArray<MyWorkRow>;
}

function queueRank(row: MyWorkRow, move: ReviewMove | undefined): number {
  if (row.kind === "pull-request") return row.state === "ready-to-merge" ? 0 : 3;
  if (row.kind === "ticket") return row.mine ? 5 : 7;
  if (move === "read" || move === "answer" || move === "send") return 1;
  if (move === "check-fixes") return 2;
  return row.requested ? 4 : 6;
}

export function queueMyWork(input: {
  readonly sections: MyWorkSections;
  readonly toReview: ReadonlyArray<MyWorkRow>;
  readonly reviewedByYou: ReadonlyArray<MyWorkRow>;
  /** By pull request url. */
  readonly reviewMoves: ReadonlyMap<string, ReviewMove>;
  readonly workingUrls: ReadonlySet<string>;
}): MyWorkQueue {
  const { sections, reviewMoves } = input;
  const moveOf = (row: MyWorkRow) =>
    row.kind === "review" ? reviewMoves.get(row.pr.url) : undefined;
  const agentHasIt = (row: MyWorkRow) =>
    moveOf(row) === "wait" ||
    (row.kind === "pull-request" &&
      row.state !== "ready-to-merge" &&
      input.workingUrls.has(row.pr.url));
  // A pull request the viewer reviewed only comes back for a run they started on it since.
  const hasOpenRun = (row: MyWorkRow) => {
    const move = moveOf(row);
    return move !== undefined && move !== "review" && move !== "check-fixes";
  };
  const active = [
    ...sections.needsYou,
    ...input.toReview,
    ...input.reviewedByYou.filter(hasOpenRun),
    ...sections.toPickUp,
  ];
  return {
    yours: active
      .filter((row) => !agentHasIt(row))
      .sort((a, b) => queueRank(a, moveOf(a)) - queueRank(b, moveOf(b))),
    agents: active.filter(agentHasIt),
    waiting: [
      ...sections.waiting,
      ...input.reviewedByYou.filter((row) => !hasOpenRun(row)),
      ...sections.assignedToOthers,
    ],
  };
}

const COMMIT_TYPE =
  /^\s*(?:feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert)(?:\([^)]*\))?!?:\s*/i;

/** A pull request title without its commit type and ticket key, which only push the words away. */
export function displayTitle(title: string, ticketPattern: string): string {
  let bare = title.replace(COMMIT_TYPE, "");
  for (const key of ticketKeysIn(bare, ticketPattern)) {
    for (const prefix of [`[${key}]`, key]) {
      if (bare.toUpperCase().startsWith(prefix)) {
        bare = bare.slice(prefix.length).replace(/^[\s:-]+/, "");
      }
    }
  }
  bare = bare.replace(COMMIT_TYPE, "").trim();
  return bare === "" ? title : bare.charAt(0).toUpperCase() + bare.slice(1);
}

/** The ticket title reads best, unless several of the viewer's pull requests share that ticket. */
export function rowTitle(
  row: MyWorkRow,
  ticketPattern: string,
  sharedTickets: ReadonlySet<string>,
): string {
  if (row.kind === "ticket") return row.ticket.title;
  const ticket = row.tickets[0];
  return row.kind === "pull-request" && ticket !== undefined && !sharedTickets.has(ticket.key)
    ? ticket.title
    : displayTitle(row.pr.title, ticketPattern);
}

export function sharedTicketKeys(rows: ReadonlyArray<MyWorkRow>): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const row of rows) {
    const key = row.kind === "pull-request" ? row.tickets[0]?.key : undefined;
    if (key === undefined) continue;
    if (seen.has(key)) shared.add(key);
    seen.add(key);
  }
  return shared;
}

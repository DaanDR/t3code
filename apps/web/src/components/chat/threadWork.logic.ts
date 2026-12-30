import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import type { TaskListPlan } from "../../session-logic";

type LinkState = Pick<ThreadPullRequestLink, "snapshot">;

/** The step the agent is on and the ones after it, and null once every step is completed. */
export function currentTask({ steps }: Pick<TaskListPlan, "steps">) {
  const open = steps.filter(({ status }) => status !== "completed");
  const step = open.find(({ status }) => status === "running") ?? open[0];
  if (step === undefined) return null;
  return {
    text: step.text,
    done: steps.length - open.length,
    total: steps.length,
    next: open.filter((candidate) => candidate !== step).map(({ text }) => text),
  };
}

export type SessionState =
  | "needs-you"
  | "setting-up"
  | "working"
  | "waiting"
  | "connecting"
  | "offline"
  | "limited"
  | "failed"
  | "stopped"
  | "done";

export interface SessionStatus {
  readonly state: SessionState;
  /** When the state began, or null when nothing dates it. */
  readonly since: string | null;
  /** The composer holds the question or approval, so the user can answer it there. */
  readonly answerable: boolean;
}

/**
 * What the open thread is doing. Unlike a sidebar row, a result or failure the user has already
 * seen keeps its state. Null before the first run.
 */
export function sessionStatus(thread: EnvironmentThreadShell): SessionStatus | null {
  const status = resolveThreadListStatus(thread);
  const run = thread.latestRun;
  const finishedAt = run?.completedAt ?? null;
  const at = (state: SessionState, since: string | null) => ({ state, since, answerable: false });
  switch (status) {
    case "approval":
    case "input": {
      const askedAt = thread.source.pendingRuntimeRequest?.createdAt.epochMilliseconds;
      return {
        state: "needs-you",
        since:
          thread.pendingUserInputAt ??
          (askedAt === undefined ? null : new Date(askedAt).toISOString()),
        answerable: true,
      };
    }
    case "action":
      return at("needs-you", thread.pendingUserInputAt ?? finishedAt);
    case "request":
      return at("needs-you", null);
    case "preparing":
      return at("setting-up", resolveThreadWorkingStartedAt(thread));
    case "working":
      return at("working", resolveThreadWorkingStartedAt(thread));
    case "waiting":
      return at("waiting", finishedAt ?? resolveThreadWorkingStartedAt(thread));
    case "connecting":
    case "reconnecting":
      return at("connecting", null);
    case "offline":
      return at("offline", null);
    case "limited":
    case "failed":
      return at(status, finishedAt);
    case "ready":
      if (run === null || finishedAt === null) return null;
      return at(
        run.status === "interrupted" || run.status === "cancelled" ? "stopped" : "done",
        finishedAt,
      );
  }
}

const PREVIEW_SOURCE_LENGTH = 2_000;
const PREVIEW_LENGTH = 240;

/** The lines of a message that hold words, without code blocks and tables. */
const proseLines = (text: string) =>
  text
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line) && !line.startsWith("|"));

const withoutMarker = (line: string) => line.replace(/^(?:#+|>|[-*+]|\d+[.)])\s+/, "");
const withoutLinks = (line: string) => line.replace(/!?\[([^[\]]*)\]\([^()\s]*\)/g, "$1");
const withoutEmphasis = (line: string) => line.replace(/\*\*|__|`/g, "").trim();

/** The first line of prose in a message, without its Markdown. Null when there is none. */
export function messagePreview(text: string): string | null {
  const lines = proseLines(text.slice(0, PREVIEW_SOURCE_LENGTH));
  const line = lines.find((candidate) => !candidate.startsWith("#")) ?? lines[0];
  if (line === undefined) return null;
  const plain = withoutEmphasis(withoutLinks(withoutMarker(line)));
  return plain === "" ? null : plain.slice(0, PREVIEW_LENGTH);
}

/** How many lines from the end a question can be and still be what the reply leaves open. */
const CLOSING_LINES = 3;
// Stands in for the question marks of quoted text and code, which ask the reader nothing.
const QUOTED_MARK = "\uE000";

function questionsIn(line: string): ReadonlyArray<string> {
  return withoutLinks(withoutMarker(line))
    .replace(/`[^`]*`|"[^"]*"|[“„][^“”]*[“”]/g, (quoted) => quoted.replaceAll("?", QUOTED_MARK))
    .replace(/\*\*|__|`/g, "")
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.endsWith("?"))
    .map((sentence) => sentence.replaceAll(QUOTED_MARK, "?").trim().slice(0, PREVIEW_LENGTH));
}

/**
 * The questions a reply ends on. Agents often ask in plain text instead of with a question card,
 * and may still add a line after it. A list of questions counts as a whole.
 */
export function closingQuestions(text: string): ReadonlyArray<string> {
  const lines = proseLines(text)
    .filter((line) => !line.startsWith(">"))
    .map(questionsIn);
  let first = lines.findIndex(
    (questions, index) => index >= lines.length - CLOSING_LINES && questions.length > 0,
  );
  if (first === -1) return [];
  while ((lines[first - 1]?.length ?? 0) > 0) first -= 1;
  return lines.slice(first).flat();
}

/**
 * The newest finished reply, or the user's own message while nothing answers it yet. Messages the
 * app writes, such as a background task's result, say nothing about the session.
 */
const latestSessionMessage = (structure: Pick<ThreadStructure, "messages"> | null) =>
  structure?.messages.findLast(
    (candidate) =>
      candidate.role !== "system" &&
      !candidate.streaming &&
      candidate.notification === undefined &&
      candidate.delegatedCompletion === undefined &&
      candidate.idleCompaction === undefined &&
      candidate.workflowScript !== true &&
      messagePreview(candidate.text) !== null,
  );

export function selectSessionMessage(structure: ThreadStructure | null): string | null {
  const message = latestSessionMessage(structure);
  return message === undefined ? null : messagePreview(message.text);
}

/** The text of the newest reply, and null once the user has written after it. */
export function selectUnansweredReply(
  structure: Pick<ThreadStructure, "messages"> | null,
): string | null {
  const message = latestSessionMessage(structure);
  return message?.role === "assistant" ? message.text : null;
}

/** Whether the agent finished its turn, though its background work may still run. */
export const turnEnded = (
  { state }: Pick<SessionStatus, "state">,
  thread: Pick<EnvironmentThreadShell, "runtime">,
) => state === "done" || (state === "waiting" && thread.runtime?.status === "idle");

/** A turn that ended on questions needs the user, even though the agent finished its run. */
export function withClosingQuestions(
  status: SessionStatus,
  thread: Pick<EnvironmentThreadShell, "runtime">,
  questions: ReadonlyArray<string>,
): SessionStatus {
  return turnEnded(status, thread) && questions.length > 0
    ? { ...status, state: "needs-you", answerable: true }
    : status;
}

/** A question in the agent's last reply asks for input, like one on a question card. */
export const resolveAskingRowStatus = (
  status: ThreadListStatus,
  asksInReply: boolean,
): ThreadListStatus =>
  asksInReply && (status === "ready" || status === "waiting") ? "input" : status;

/** The one line that says what the session is about right now. */
export function sessionHeadline(input: {
  readonly state: SessionState;
  readonly question: string | null;
  readonly error: string | null;
  readonly background: string | null;
  readonly step: string | null;
  readonly message: string | null;
}): string | null {
  const { state, question, error, background, step, message } = input;
  switch (state) {
    case "needs-you":
      return question ?? background ?? message;
    case "failed":
    case "limited":
      return error ?? message;
    case "waiting":
      return background ?? step ?? message;
    case "done":
    case "stopped":
      return message;
    default:
      return step ?? message;
  }
}

export type SessionPullRequestState =
  | "conflicts"
  | "checks-failing"
  | "changes-requested"
  | "approved"
  | "checks-running"
  | "in-review"
  | "open"
  | "draft"
  | "merged"
  | "closed";

// Problems come first, then what can go ahead, then what others or the checks still hold up.
const PULL_REQUEST_ORDER: ReadonlyArray<SessionPullRequestState> = [
  "conflicts",
  "checks-failing",
  "changes-requested",
  "approved",
  "checks-running",
  "in-review",
  "open",
  "draft",
  "merged",
  "closed",
];

/** Null while the host has not told the state. */
export function sessionPullRequestState(link: LinkState): SessionPullRequestState | null {
  const { snapshot } = link;
  if (snapshot === null) return null;
  if (snapshot.state !== "open") return snapshot.state;
  if (snapshot.isDraft) return "draft";
  if (snapshot.mergeability === "conflicting") return "conflicts";
  if (snapshot.checksState === "failing") return "checks-failing";
  if (snapshot.reviewDecision === "changes-requested") return "changes-requested";
  if (snapshot.checksState === "pending") return "checks-running";
  if (snapshot.reviewDecision === "approved") return "approved";
  return snapshot.reviewDecision === "review-required" ? "in-review" : "open";
}

const SHOWN_PULL_REQUESTS = 4;

/** Splits the thread's pull requests, most urgent first, into shown rows and ones to fold away. */
export function sessionPullRequests<Link extends LinkState>(links: ReadonlyArray<Link>) {
  const rank = (state: SessionPullRequestState | null) =>
    PULL_REQUEST_ORDER.indexOf(state ?? "open");
  const rows = links
    .map((link) => ({ link, state: sessionPullRequestState(link) }))
    .sort((left, right) => rank(left.state) - rank(right.state));
  const open = rows.filter(({ state }) => state !== "merged" && state !== "closed").length;
  const shown = Math.min(SHOWN_PULL_REQUESTS, Math.max(1, open));
  return { shown: rows.slice(0, shown), folded: rows.slice(shown) };
}

/** A Mac names itself after its owner, which says nothing next to a status: "MacBook Pro van Sam". */
export const shortMachineName = (label: string) =>
  label.replace(/\s+van\s+\S+$/i, "").replace(/^\S+['’]s\s+/i, "");

/** One spelling per pull request, since hosts ignore case in repository names. */
export const pullRequestId = (pr: { readonly repository: string; readonly number: number }) =>
  `${pr.repository.toLowerCase()}#${pr.number}`;

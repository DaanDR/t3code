import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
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

/** The first line of prose in a message, without its Markdown. Null when there is none. */
export function messagePreview(text: string): string | null {
  const lines = text
    .slice(0, PREVIEW_SOURCE_LENGTH)
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line) && !line.startsWith("|"));
  const line = lines.find((candidate) => !candidate.startsWith("#")) ?? lines[0];
  if (line === undefined) return null;
  const plain = line
    .replace(/^(?:#+|>|[-*+]|\d+[.)])\s+/, "")
    .replace(/!?\[([^[\]]*)\]\([^()\s]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .trim();
  return plain === "" ? null : plain.slice(0, PREVIEW_LENGTH);
}

/**
 * The newest finished reply, or the user's own message while nothing answers it yet. Messages the
 * app writes, such as a background task's result, say nothing about the session.
 */
export function selectSessionMessage(structure: ThreadStructure | null): string | null {
  const message = structure?.messages.findLast(
    (candidate) =>
      candidate.role !== "system" &&
      !candidate.streaming &&
      candidate.notification === undefined &&
      candidate.delegatedCompletion === undefined &&
      candidate.idleCompaction === undefined &&
      candidate.workflowScript !== true &&
      messagePreview(candidate.text) !== null,
  );
  return message === undefined ? null : messagePreview(message.text);
}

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

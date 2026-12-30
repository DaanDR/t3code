import type { PullRequestReviewDecision } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import type { TaskListPlan } from "../../session-logic";

type LinkState = Pick<ThreadPullRequestLink, "snapshot">;

/** A stacked pull request worth its own row. A draft is still being worked on, so it never is. */
export function pullRequestNeedsYou({ snapshot }: LinkState): boolean {
  if (snapshot === null || snapshot.state !== "open" || snapshot.isDraft) return false;
  return (
    snapshot.mergeability === "conflicting" ||
    snapshot.checksState === "failing" ||
    snapshot.reviewDecision === "changes-requested"
  );
}

/** Null also where the repository asks for no review, which leaves merging open. */
export function pullRequestReviewDecision(
  detail: {
    readonly state: string;
    readonly isDraft: boolean;
    readonly reviewDecision?: PullRequestReviewDecision | null | undefined;
  } | null,
): PullRequestReviewDecision | null {
  if (detail === null || detail.state !== "open" || detail.isDraft) return null;
  return detail.reviewDecision ?? null;
}

/** An open pull request shows the changes itself. One whose state is unknown counts as open. */
export function showsThreadChanges(links: ReadonlyArray<LinkState>, branchPr: unknown): boolean {
  return (
    branchPr === null &&
    links.every(({ snapshot }) => snapshot !== null && snapshot.state !== "open")
  );
}

/** The step the agent is on, and null once every step is completed. */
export function currentTask({ steps }: Pick<TaskListPlan, "steps">) {
  const step =
    steps.find(({ status }) => status === "running") ??
    steps.find(({ status }) => status !== "completed");
  if (step === undefined) return null;
  const done = steps.filter(({ status }) => status === "completed").length;
  return { text: step.text, done, total: steps.length };
}

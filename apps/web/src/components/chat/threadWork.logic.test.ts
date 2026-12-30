import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  currentTask,
  pullRequestNeedsYou,
  pullRequestReviewDecision,
  showsThreadChanges,
} from "./threadWork.logic";

const link = (snapshot: object | null) =>
  ({
    snapshot: snapshot && { state: "open", isDraft: false, ...snapshot },
  }) as unknown as ThreadPullRequestLink;

describe("thread work", () => {
  it.each([
    [{ mergeability: "conflicting" }, true],
    [{ checksState: "failing" }, true],
    [{ reviewDecision: "changes-requested" }, true],
    [{ checksState: "passing", reviewDecision: "approved" }, false],
    [{ checksState: "failing", isDraft: true }, false],
    [{ checksState: "failing", state: "merged" }, false],
    [null, false],
  ])("raises a stacked pull request only when it needs the user: %o", (snapshot, expected) => {
    expect(pullRequestNeedsYou(link(snapshot))).toBe(expected);
  });

  it("reads a review only from an open pull request that is ready for one", () => {
    const open = { state: "open", isDraft: false, reviewDecision: "review-required" } as const;
    expect(pullRequestReviewDecision(open)).toBe("review-required");
    expect(pullRequestReviewDecision({ ...open, reviewDecision: null })).toBeNull();
    expect(pullRequestReviewDecision({ ...open, isDraft: true })).toBeNull();
    expect(pullRequestReviewDecision({ ...open, state: "merged" })).toBeNull();
  });

  it("shows changes only while no pull request is open", () => {
    expect(showsThreadChanges([], null)).toBe(true);
    expect(showsThreadChanges([link({ state: "merged" })], null)).toBe(true);
    expect(showsThreadChanges([link({ state: "merged" }), link({})], null)).toBe(false);
    expect(showsThreadChanges([link(null)], null)).toBe(false);
    expect(showsThreadChanges([], { state: "open" })).toBe(false);
  });

  it("names the running task, else the next one, until every step is completed", () => {
    const plan = (...statuses: string[]) =>
      ({ steps: statuses.map((status, index) => ({ status, text: `step ${index}` })) }) as never;
    expect(currentTask(plan("completed", "pending", "running"))).toEqual({
      text: "step 2",
      done: 1,
      total: 3,
    });
    expect(currentTask(plan("completed", "pending"))?.text).toBe("step 1");
    expect(currentTask(plan("completed", "completed"))).toBeNull();
  });
});

import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  closingQuestions,
  currentTask,
  messagePreview,
  resolveAskingRowStatus,
  selectSessionMessage,
  selectUnansweredReply,
  sessionHeadline,
  sessionPullRequests,
  sessionPullRequestState,
  sessionStatus,
  shortMachineName,
  withClosingQuestions,
} from "./threadWork.logic";

const link = (snapshot: object | null) =>
  ({
    snapshot: snapshot && { state: "open", isDraft: false, ...snapshot },
  }) as unknown as ThreadPullRequestLink;

const thread = (fields: object) =>
  ({
    runtime: null,
    latestRun: null,
    pendingBackgroundTasks: [],
    source: {},
    ...fields,
  }) as unknown as EnvironmentThreadShell;

describe("thread work", () => {
  it("names the running task, else the next one, until every step is completed", () => {
    const plan = (...statuses: string[]) =>
      ({ steps: statuses.map((status, index) => ({ status, text: `step ${index}` })) }) as never;
    expect(currentTask(plan("completed", "pending", "running"))).toEqual({
      text: "step 2",
      done: 1,
      total: 3,
      next: ["step 1"],
    });
    expect(currentTask(plan("completed", "pending"))?.text).toBe("step 1");
    expect(currentTask(plan("completed", "completed"))).toBeNull();
  });

  it("keeps the result of a finished run and has no state before the first one", () => {
    const completedAt = "2026-12-30T10:00:00.000Z";
    const run = (status: string) => thread({ latestRun: { status, completedAt } });
    expect(sessionStatus(thread({}))).toBeNull();
    expect(sessionStatus(run("completed"))).toMatchObject({ state: "done", since: completedAt });
    expect(sessionStatus(run("interrupted"))).toMatchObject({ state: "stopped" });
  });

  it("previews a message as its first line of prose", () => {
    expect(messagePreview("## Result\n\n**Done**: see [the card](/a/b.ts) in `main`.\nMore")).toBe(
      "Done: see the card in main.",
    );
    expect(messagePreview("```ts\nconst a = 1;\n```\n- It works")).toBe("It works");
    expect(messagePreview("## Only a heading")).toBe("Only a heading");
    expect(messagePreview("---\n")).toBeNull();
  });

  it("skips streaming and app-written messages", () => {
    const message = (fields: object) => ({ role: "assistant", streaming: false, ...fields });
    const structure = {
      messages: [
        message({ role: "user", text: "Fix it" }),
        message({ text: "Fixed." }),
        message({ role: "user", text: "Task ended", notification: {} }),
        message({ text: "Now I", streaming: true }),
      ],
    } as unknown as ThreadStructure;
    expect(selectSessionMessage(structure)).toBe("Fixed.");
    expect(selectSessionMessage(null)).toBeNull();
  });

  it("finds the questions a reply ends on, with a remark after them", () => {
    expect(
      closingQuestions(
        '**2. Can we store it?** ([comment](https://a.b/c))\n\nNot a blocker.\n\n**Your call:**\n1. Keep "no article", or restore the fallback?\n2. Add the type in this PR?\n\nIf you agree, I will build it.',
      ),
    ).toEqual(['Keep "no article", or restore the fallback?', "Add the type in this PR?"]);
    expect(
      closingQuestions("1. V2 or V3? I recommend V2.\n2. Is that order fine?\n\nThen I plan."),
    ).toEqual(["V2 or V3?", "Is that order fine?"]);
    expect(closingQuestions("- One?\n- Two?\n- Three?\n- Four?\n- Five?")).toHaveLength(5);
    expect(closingQuestions("Done. **Can I post `a?b`, with the images?**")).toEqual([
      "Can I post a?b, with the images?",
    ]);
  });

  it.each([
    ["far from the end", "Which light?\n\nIt has none.\n\nAll were green.\n\nIt works now."],
    ["quoted", 'I posted "Any update on this?" on the ticket. Sam gets a notification.'],
    ["for someone else", "> Who can review this?\n\nI have not sent it."],
    ["in code or a link", "Use `a ? b : c`.\n\nSee https://a.b/c?d=1 or [this](https://a.b/?q=1)."],
  ])("leaves out a question that is %s", (_, text) => {
    expect(closingQuestions(text)).toEqual([]);
  });

  it("needs the user when a finished turn ended on a question", () => {
    const at = (state: "done" | "waiting" | "working" | "stopped") =>
      ({ state, since: null, answerable: false }) as const;
    const state = (from: Parameters<typeof at>[0], runtime: string, questions = ["Ship it?"]) =>
      withClosingQuestions(at(from), thread({ runtime: { status: runtime } }), questions).state;
    expect(state("done", "ready")).toBe("needs-you");
    expect(state("done", "ready", [])).toBe("done");
    expect(state("waiting", "idle")).toBe("needs-you");
    expect(state("waiting", "running")).toBe("waiting");
    expect(state("working", "running")).toBe("working");
    expect(state("stopped", "ready")).toBe("stopped");
  });

  it("shows a question in a sidebar row unless something more urgent holds the row", () => {
    expect(resolveAskingRowStatus("ready", true)).toBe("input");
    expect(resolveAskingRowStatus("waiting", true)).toBe("input");
    expect(resolveAskingRowStatus("ready", false)).toBe("ready");
    expect(resolveAskingRowStatus("working", true)).toBe("working");
    expect(resolveAskingRowStatus("approval", true)).toBe("approval");
  });

  it("has no unanswered reply once the user has written back", () => {
    const structure = (...roles: string[]) =>
      ({
        messages: roles.map((role) => ({ role, streaming: false, text: `${role}?` })),
      }) as unknown as ThreadStructure;
    expect(selectUnansweredReply(structure("user", "assistant"))).toBe("assistant?");
    expect(selectUnansweredReply(structure("user", "assistant", "user"))).toBeNull();
  });

  it("puts what blocks the session before what it said last", () => {
    const input = {
      question: "Which port?",
      error: "Exit 1",
      background: "Waiting for CI",
      step: "Run tests",
      message: "Hello",
    };
    const headline = (state: Parameters<typeof sessionHeadline>[0]["state"]) =>
      sessionHeadline({ ...input, state });
    expect(headline("needs-you")).toBe("Which port?");
    expect(headline("failed")).toBe("Exit 1");
    expect(headline("waiting")).toBe("Waiting for CI");
    expect(headline("working")).toBe("Run tests");
    expect(headline("done")).toBe("Hello");
  });

  it.each([
    [{ mergeability: "conflicting", checksState: "failing" }, "conflicts"],
    [{ checksState: "failing", reviewDecision: "approved" }, "checks-failing"],
    [{ checksState: "pending", reviewDecision: "approved" }, "checks-running"],
    [{ checksState: "passing", reviewDecision: "approved" }, "approved"],
    [{ checksState: "failing", isDraft: true }, "draft"],
    [{ checksState: "failing", state: "merged" }, "merged"],
    [null, null],
  ])("reads the state of a pull request: %o", (snapshot, expected) => {
    expect(sessionPullRequestState(link(snapshot))).toBe(expected);
  });

  it("shows open pull requests with problems first and folds the rest", () => {
    const states = (rows: ReadonlyArray<{ state: string | null }>) =>
      rows.map(({ state }) => state);
    const mixed = sessionPullRequests([
      link({ state: "merged" }),
      link({ reviewDecision: "review-required" }),
      link({ checksState: "failing" }),
    ]);
    expect(states(mixed.shown)).toEqual(["checks-failing", "in-review"]);
    expect(states(mixed.folded)).toEqual(["merged"]);
    const merged = sessionPullRequests([link({ state: "merged" }), link({ state: "merged" })]);
    expect(merged.shown).toHaveLength(1);
  });

  it("drops the owner from a machine name", () => {
    expect(shortMachineName("MacBook Pro van Sam")).toBe("MacBook Pro");
    expect(shortMachineName("Sam’s MacBook Pro")).toBe("MacBook Pro");
    expect(shortMachineName("Workstation")).toBe("Workstation");
  });
});

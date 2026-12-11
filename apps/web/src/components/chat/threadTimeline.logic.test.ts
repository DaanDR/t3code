import type { ChatAttachment } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  attachShotsToTurns,
  classifyTimelineMessage,
  collectTimelineShots,
  deriveTimelineTurns,
  extractTimelineLinks,
  firstSentence,
  formatGap,
  groupTimelineByDay,
  isSameLocalDay,
  latestAnswerTurn,
  resolveTimelineNextStep,
  summarizeMessageText,
  type TimelineClassifiableMessage,
  type TimelineShotSourceItem,
  type TimelineSourceMessage,
  visitDividerTurnId,
} from "./threadTimeline.logic";

const T0 = Date.UTC(2026, 11, 10, 16, 0);
const MINUTE = 60_000;

function message(
  overrides: Partial<TimelineSourceMessage> & Pick<TimelineSourceMessage, "id">,
): TimelineSourceMessage {
  return {
    role: "user",
    text: "",
    attachments: [],
    runId: null,
    createdAtMs: T0,
    ...overrides,
  };
}

const image = (id: string) =>
  ({
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 10,
  }) as ChatAttachment;

describe("deriveTimelineTurns", () => {
  it("folds a run's assistant messages into its last one and lists turns newest first", () => {
    const turns = deriveTimelineTurns([
      message({ id: "u1", text: "Add a dark mode", createdAtMs: T0 }),
      message({
        id: "a1",
        role: "assistant",
        runId: "r1",
        text: "Looking",
        createdAtMs: T0 + 1 * MINUTE,
      }),
      message({
        id: "a2",
        role: "assistant",
        runId: "r1",
        text: "Done: dark mode works.",
        attachments: [image("shot")],
        createdAtMs: T0 + 5 * MINUTE,
      }),
    ]);

    expect(
      turns.map((turn) => [turn.messageId, turn.role, turn.foldedCount, turn.text]),
      "two turns, the run folded into its final answer",
    ).toEqual([
      ["a2", "assistant", 1, "Done: dark mode works."],
      ["u1", "user", 0, "Add a dark mode"],
    ]);
    expect(
      turns[0]?.imageAttachments.map((attachment) => attachment.id),
      "the run keeps its screenshots",
    ).toEqual(["shot"]);
  });

  it("keeps assistant messages of different runs apart and leaves out system messages", () => {
    const turns = deriveTimelineTurns([
      message({ id: "a1", role: "assistant", runId: "r1", createdAtMs: T0 }),
      message({ id: "s1", role: "system", createdAtMs: T0 + MINUTE }),
      message({ id: "a2", role: "assistant", runId: "r2", createdAtMs: T0 + 2 * MINUTE }),
    ]);

    expect(
      turns.map((turn) => turn.messageId),
      "one row per run, no system row",
    ).toEqual(["a2", "a1"]);
  });

  it("marks a break only when the time since the turn below reaches ten minutes", () => {
    const turns = deriveTimelineTurns([
      message({ id: "u1", createdAtMs: T0 }),
      message({ id: "u2", createdAtMs: T0 + 9 * MINUTE }),
      message({ id: "u3", createdAtMs: T0 + 71 * MINUTE }),
    ]);

    expect(
      turns.map((turn) => turn.gapBeforeMs),
      "62 minutes is a break, 9 minutes is not",
    ).toEqual([62 * MINUTE, null, null]);
  });
});

describe("groupTimelineByDay", () => {
  it("starts a new group at each calendar day in the given time zone", () => {
    const turns = deriveTimelineTurns([
      message({ id: "yesterday", createdAtMs: Date.UTC(2026, 11, 9, 22, 30) }),
      message({ id: "today", createdAtMs: Date.UTC(2026, 11, 10, 8, 0) }),
    ]);

    const days = groupTimelineByDay(turns, "Europe/Amsterdam");

    expect(
      days.map((day) => day.turns.map((turn) => turn.messageId)),
      "23:30 and 09:00 Amsterdam time are different days",
    ).toEqual([["today"], ["yesterday"]]);
  });
});

describe("extractTimelineLinks", () => {
  it("lists each URL once, most recently mentioned first, without trailing punctuation", () => {
    const links = extractTimelineLinks([
      message({
        id: "1",
        text: "Preview at http://localhost:3000/dashboard?theme=dark.",
        createdAtMs: T0,
      }),
      message({
        id: "2",
        text: "See https://example.com/docs, then retry",
        createdAtMs: T0 + MINUTE,
      }),
      message({
        id: "3",
        text: "Back to http://localhost:3000/dashboard?theme=dark",
        createdAtMs: T0 + 2 * MINUTE,
      }),
    ]);

    expect(
      links.map((link) => [link.host, link.path, link.seenAtMs]),
      "the repeated preview URL moves to the top",
    ).toEqual([
      ["localhost:3000", "/dashboard?theme=dark", T0 + 2 * MINUTE],
      ["example.com", "/docs", T0 + MINUTE],
    ]);
  });

  it("leaves out excluded URLs such as linked pull requests, and respects the limit", () => {
    const links = extractTimelineLinks(
      [
        message({
          id: "1",
          text: "Opened https://github.com/acme/app/pull/119 and https://a.dev https://b.dev https://c.dev",
        }),
      ],
      { exclude: ["https://github.com/acme/app/pull/119/"], limit: 2 },
    );

    expect(
      links.map((link) => link.host),
      "the PR is excluded and only two links remain",
    ).toEqual(["a.dev", "b.dev"]);
  });
});

describe("text helpers", () => {
  it("flattens markdown to one line", () => {
    expect(
      summarizeMessageText(
        "## Done\n\n- **Dark** mode, see [the PR](https://x.dev)\n```ts\ncode\n```",
      ),
      "a heading becomes a label; bullets, emphasis, links and code are dropped",
    ).toBe("Done: Dark mode, see the PR");
  });

  it("keeps a heading that already ends in punctuation", () => {
    expect(summarizeMessageText("### Why?\nBecause."), "no second mark is added").toBe(
      "Why? Because.",
    );
  });

  it("takes the first sentence", () => {
    expect(
      firstSentence("Done: the dashboard follows the system. Next I will add tests."),
      "only the first sentence",
    ).toBe("Done: the dashboard follows the system.");
  });

  it("formats gaps with the two largest units", () => {
    expect(
      [
        formatGap(13 * MINUTE),
        formatGap(62 * MINUTE),
        formatGap(60 * MINUTE),
        formatGap(52 * 60 * MINUTE),
      ],
      "minutes, hours and days",
    ).toEqual(["13m", "1h 2m", "1h", "2d 4h"]);
  });
});

function tool(
  overrides: Partial<TimelineShotSourceItem> & Pick<TimelineShotSourceItem, "id">,
): TimelineShotSourceItem {
  return {
    runId: "run-1",
    status: "completed",
    title: null,
    toolName: null,
    viewedImagePath: null,
    outputImageCount: 0,
    atMs: T0,
    ...overrides,
  };
}

describe("collectTimelineShots", () => {
  it("lists each viewed file once at its latest viewing, plus every returned image, newest first", () => {
    const shots = collectTimelineShots([
      tool({ id: "a", viewedImagePath: "/tmp/login-page.png", atMs: T0 }),
      tool({ id: "b", viewedImagePath: "/tmp/login-page.png", atMs: T0 + 5 * MINUTE }),
      tool({ id: "c", title: "Take screenshot", outputImageCount: 2, atMs: T0 + 2 * MINUTE }),
      tool({ id: "d", toolName: "browser", outputImageCount: 1, atMs: T0 + MINUTE }),
    ]);

    expect(
      shots.map((shot) => [shot.key, shot.title, shot.atMs]),
      "the viewed file collapses to its latest time; output images keep their index",
    ).toEqual([
      ["viewed:/tmp/login-page.png", "login page", T0 + 5 * MINUTE],
      ["output:c:0", "Take screenshot", T0 + 2 * MINUTE],
      ["output:c:1", "Take screenshot", T0 + 2 * MINUTE],
      ["output:d:0", "browser", T0 + MINUTE],
    ]);
  });

  it("leaves out calls that have not finished", () => {
    expect(
      collectTimelineShots([
        tool({ id: "running", status: "running", viewedImagePath: "/tmp/a.png" }),
        tool({ id: "failed", status: "failed", outputImageCount: 1 }),
      ]),
      "a running or failed call has no image to show",
    ).toEqual([]);
  });
});

describe("attachShotsToTurns", () => {
  const turns = deriveTimelineTurns([
    message({ id: "u1", text: "Check login", createdAtMs: T0 }),
    message({ id: "a1", role: "assistant", runId: "run-1", createdAtMs: T0 + 10 * MINUTE }),
    message({ id: "u2", text: "Now the dashboard", createdAtMs: T0 + 20 * MINUTE }),
  ]);

  it("puts a shot under its run's answer, and a shot without a run under the latest turn before it", () => {
    const shots = collectTimelineShots([
      tool({ id: "s1", runId: "run-1", outputImageCount: 1, atMs: T0 + 2 * MINUTE }),
      tool({ id: "s2", runId: null, outputImageCount: 1, atMs: T0 + 25 * MINUTE }),
      tool({ id: "s3", runId: null, outputImageCount: 1, atMs: T0 - MINUTE }),
    ]);

    const byTurn = attachShotsToTurns(turns, shots);

    expect(
      Object.fromEntries([...byTurn].map(([id, list]) => [id, list.map((shot) => shot.key)])),
      "run match first, then time, and a shot older than every turn goes to the oldest",
    ).toEqual({
      a1: ["output:s1:0"],
      u2: ["output:s2:0"],
      u1: ["output:s3:0"],
    });
  });
});

function rawMessage(overrides: Partial<TimelineClassifiableMessage>): TimelineClassifiableMessage {
  return {
    id: "m1",
    role: "user",
    text: "Fix the login page",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  } as TimelineClassifiableMessage;
}

describe("classifyTimelineMessage", () => {
  it("tells messages the person typed apart from ones sent for them", () => {
    const cases = [
      rawMessage({}),
      rawMessage({ text: "/compact", createdBy: "agent", creationSource: "server" }),
      rawMessage({
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "CI finished on #42",
        },
      } as Partial<TimelineClassifiableMessage>),
      rawMessage({
        notification: {
          source: { kind: "delegated_task", taskIds: [] },
          outcome: "completed",
          summary: "Review done",
        },
      } as Partial<TimelineClassifiableMessage>),
      rawMessage({
        delegatedCompletion: { parentRunId: "run-1", generation: 1, taskIds: [] },
      } as unknown as Partial<TimelineClassifiableMessage>),
      rawMessage({ workflowScript: true }),
      rawMessage({ scheduledTaskId: "task-1" } as Partial<TimelineClassifiableMessage>),
      rawMessage({ createdBy: "agent", creationSource: "mcp" }),
      rawMessage({ createdBy: "agent", creationSource: "server", text: "Continue" }),
      rawMessage({ role: "assistant", createdBy: "agent" }),
    ];

    expect(
      cases.map((message) => classifyTimelineMessage(message).source),
      "typed, compaction, wake, subagent notice, subagent completion, workflow, scheduled, agent, T3 Code, reply",
    ).toEqual([
      "you",
      "compaction",
      "wake",
      "subagent",
      "subagent",
      "workflow",
      "scheduled",
      "agent",
      "t3code",
      undefined,
    ]);
  });

  it("shows a wake's summary instead of the note written for the agent", () => {
    expect(
      classifyTimelineMessage(
        rawMessage({
          text: "[T3 Code: a background command finished]",
          notification: {
            source: { kind: "command" },
            outcome: "failed",
            summary: "Tests failed",
          },
        } as Partial<TimelineClassifiableMessage>),
      ).text,
      "the notification summary",
    ).toBe("Tests failed");
  });

  it("carries the source onto the turn, and replies have none", () => {
    const turns = deriveTimelineTurns([
      message({ id: "u1", source: "wake", createdAtMs: T0 }),
      message({ id: "a1", role: "assistant", runId: "run-1", createdAtMs: T0 + MINUTE }),
      message({ id: "u2", createdAtMs: T0 + 2 * MINUTE }),
    ]);

    expect(
      turns.map((turn) => [turn.messageId, turn.source]),
      "a user message without a source counts as typed",
    ).toEqual([
      ["u2", "you"],
      ["a1", null],
      ["u1", "wake"],
    ]);
  });
});

describe("latestAnswerTurn", () => {
  it("skips a reply that has no text yet", () => {
    const turns = deriveTimelineTurns([
      message({ id: "a1", role: "assistant", runId: "run-1", text: "Fixed it.", createdAtMs: T0 }),
      message({ id: "u1", text: "Next", createdAtMs: T0 + MINUTE }),
      message({
        id: "a2",
        role: "assistant",
        runId: "run-2",
        text: "",
        createdAtMs: T0 + 2 * MINUTE,
      }),
    ]);

    expect(latestAnswerTurn(turns)?.messageId, "the newest reply with words").toBe("a1");
  });
});

describe("isSameLocalDay", () => {
  it("compares calendar days in the given zone", () => {
    const evening = Date.UTC(2026, 11, 10, 21, 0);
    const pastMidnightInAmsterdam = Date.UTC(2026, 11, 10, 23, 30);
    expect(
      [
        isSameLocalDay(evening, pastMidnightInAmsterdam, "Europe/Amsterdam"),
        isSameLocalDay(evening, pastMidnightInAmsterdam, "America/New_York"),
      ],
      "22:00 and 00:30 are different days in Amsterdam, both afternoon in New York",
    ).toEqual([false, true]);
  });
});

describe("visitDividerTurnId", () => {
  const turns = [
    { messageId: "new-2", createdAtMs: T0 + 30 * MINUTE },
    { messageId: "new-1", createdAtMs: T0 + 20 * MINUTE },
    { messageId: "old-1", createdAtMs: T0 + 5 * MINUTE },
    { messageId: "old-2", createdAtMs: T0 },
  ];

  it("goes above the newest turn from before the visit", () => {
    expect(visitDividerTurnId(turns, T0 + 10 * MINUTE), "between new-1 and old-1").toBe("old-1");
  });

  it("is absent without an earlier visit, when nothing is newer, or when nothing is older", () => {
    expect(
      [
        visitDividerTurnId(turns, null),
        visitDividerTurnId(turns, T0 + 40 * MINUTE),
        visitDividerTurnId(turns, T0 - MINUTE),
      ],
      "no divider in any of these",
    ).toEqual([null, null, null]);
  });
});

describe("resolveTimelineNextStep", () => {
  const base = {
    question: null,
    approval: null,
    pendingUserInputAtMs: null,
    blockedOnThreadWait: false,
    lastError: null,
    usageLimitResetAtMs: null,
    planReady: false,
    runningSubagentCount: 0,
    nowMs: T0,
  } as const;

  it("follows the sidebar status and adds the pending request's words", () => {
    expect(
      [
        resolveTimelineNextStep({
          ...base,
          status: "input",
          question: { text: "Strict or loose?", atMs: T0 - MINUTE },
        }),
        resolveTimelineNextStep({
          ...base,
          status: "input",
          pendingUserInputAtMs: T0 - 2 * MINUTE,
        }),
        resolveTimelineNextStep({
          ...base,
          status: "approval",
          approval: { text: "rm -rf dist", atMs: null },
        }),
      ],
      "a question, a subagent's question, and an approval",
    ).toEqual([
      { kind: "asked", text: "Strict or loose?", atMs: T0 - MINUTE },
      { kind: "asked", text: null, atMs: T0 - 2 * MINUTE },
      { kind: "approval", text: "rm -rf dist", atMs: T0 },
    ]);
  });

  it("names failures, limits, plans and waits", () => {
    expect(
      [
        resolveTimelineNextStep({ ...base, status: "failed", lastError: "  Rate limited  " }),
        resolveTimelineNextStep({ ...base, status: "failed", lastError: "" }),
        resolveTimelineNextStep({ ...base, status: "limited", usageLimitResetAtMs: T0 + MINUTE }),
        resolveTimelineNextStep({ ...base, status: "limited", usageLimitResetAtMs: T0 - MINUTE }),
        resolveTimelineNextStep({ ...base, status: "ready", planReady: true }),
        resolveTimelineNextStep({ ...base, status: "waiting", blockedOnThreadWait: true }),
        resolveTimelineNextStep({ ...base, status: "working", runningSubagentCount: 2 }),
        resolveTimelineNextStep({ ...base, status: "offline" }),
        resolveTimelineNextStep({ ...base, status: "ready" }),
      ],
      "a reset time in the past is dropped",
    ).toEqual([
      { kind: "failed", error: "Rate limited" },
      { kind: "failed", error: null },
      { kind: "limited", resetsAtMs: T0 + MINUTE },
      { kind: "limited", resetsAtMs: null },
      { kind: "plan" },
      { kind: "waiting", on: "thread", subagents: 0 },
      { kind: "running", subagents: 2 },
      { kind: "connection", status: "offline" },
      { kind: "idle", subagents: 0 },
    ]);
  });
});

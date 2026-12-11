import type { ChatAttachment } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  attachShotsToTurns,
  collectTimelineShots,
  deriveTimelineTurns,
  extractTimelineLinks,
  firstSentence,
  formatGap,
  groupTimelineByDay,
  summarizeMessageText,
  type TimelineShotSourceItem,
  type TimelineSourceMessage,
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
      "headings, bullets, emphasis, links and code are dropped",
    ).toBe("Done Dark mode, see the PR");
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

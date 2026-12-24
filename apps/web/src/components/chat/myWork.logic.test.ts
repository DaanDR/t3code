import { describe, expect, it } from "vite-plus/test";

import {
  deriveMyWorkSections,
  resolveReviewRunStatus,
  REVIEW_THREAD_GRACE_MS,
  sprintSyncLanded,
  fillPrompt,
  formatAge,
  displayTitle,
  initials,
  isSprintStale,
  parseMyWorkConfig,
  parseReviewResult,
  parseSprintFile,
  partitionReviewedRows,
  promptTitle,
  queueMyWork,
  resolveReviewMove,
  resultBelongsToRun,
  reviewResultPath,
  rowTitle,
  sharedTicketKeys,
  ticketKeysIn,
  viewerReviewOf,
  type MyWorkPullRequest,
  type MyWorkRow,
  type ReviewMove,
  type ReviewRun,
  type ViewerReview,
  type SprintFile,
  type SprintTicket,
} from "./myWork.logic";

const ME = "acct-me";
const config = { jiraAccountId: ME, ticketPattern: "ABC-\\d+" };

function ticket(overrides: Partial<SprintTicket> & Pick<SprintTicket, "key">): SprintTicket {
  return {
    title: `Ticket ${overrides.key}`,
    type: "Story",
    rank: 0,
    status: "To Do",
    statusCategory: "new",
    assignee: null,
    updated: "2026-01-10T10:00:00.000Z",
    url: `https://tracker.example/browse/${overrides.key}`,
    ...overrides,
  };
}

function pr(
  overrides: Partial<MyWorkPullRequest> & Pick<MyWorkPullRequest, "number">,
): MyWorkPullRequest {
  return {
    projectId: "project-1",
    repository: "example/repo",
    title: `change ${overrides.number}`,
    url: `https://git.example/example/repo/pull/${overrides.number}`,
    headBranch: `feature/${overrides.number}`,
    baseBranch: "main",
    isDraft: false,
    mergeability: "mergeable",
    reviewDecision: "review-required",
    checksState: "passing",
    updatedAt: "2026-01-10T10:00:00.000Z",
    authorLogin: "me",
    authorName: "Me",
    viewerReviewRequested: false,
    ...overrides,
  };
}

/** What the host answers by number; threads it does not name are all resolved. */
const hostSays = (answer: {
  approved: ReadonlyArray<number>;
  openThreads?: Readonly<Record<number, number>>;
}) => ({
  hostApprovedUrls: new Set(answer.approved.map((number) => pr({ number }).url)),
  openThreads: new Map(
    Array.from({ length: 9 }, (_, number) => [
      pr({ number }).url,
      answer.openThreads?.[number] ?? 0,
    ]),
  ),
});

const rows = (list: ReadonlyArray<MyWorkRow>) =>
  list.map((row) => (row.kind === "pull-request" ? [row.pr.number, row.state] : null));

const sprint = (tickets: ReadonlyArray<SprintTicket>): SprintFile => ({
  generatedAt: "2026-01-10T12:00:00.000Z",
  sprint: { name: "Team | Sprint 1", startDate: null, endDate: "2026-01-20T23:00:00.000Z" },
  tickets,
});

const alice = { accountId: "acct-alice", name: "Alice Example" };
const mine = { accountId: ME, name: "Me Myself" };

describe("deriveMyWorkSections", () => {
  it("puts own pull requests that need action under needs you, the rest under waiting", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: null,
      authored: [
        pr({ number: 1, mergeability: "conflicting" }),
        pr({ number: 2, checksState: "failing" }),
        pr({ number: 3, reviewDecision: "changes-requested" }),
        pr({ number: 4, isDraft: true }),
        pr({ number: 5, reviewDecision: "approved", checksState: "pending" }),
        pr({ number: 6 }),
      ],
      reviewing: [],
    });
    expect(
      sections.needsYou.map((row) =>
        row.kind === "pull-request" ? [row.pr.number, row.reason] : null,
      ),
    ).toEqual(
      expect.arrayContaining([
        [1, "conflicting"],
        [2, "checks-failing"],
        [3, "changes-requested"],
      ]),
    );
    expect(
      sections.waiting.map((row) =>
        row.kind === "pull-request" ? [row.pr.number, row.state] : null,
      ),
    ).toEqual(
      expect.arrayContaining([
        [4, "draft"],
        [5, "approved"],
        [6, "in-review"],
      ]),
    );
  });

  it("puts an approved pull request first under needs you only once it can merge", () => {
    const approved = (number: number, overrides: Partial<MyWorkPullRequest> = {}) =>
      pr({ number, reviewDecision: "approved", ...overrides });
    const sections = deriveMyWorkSections({
      config,
      sprint: null,
      authored: [
        pr({ number: 1, checksState: "failing", updatedAt: "2026-01-11T10:00:00.000Z" }),
        approved(2),
        approved(3, { baseBranch: "feature/2" }),
        approved(4, { baseBranch: "feature/90" }),
        approved(5, { rebaseRequired: true }),
        approved(6, { mergeability: "unknown" }),
        approved(7, { isDraft: true }),
        approved(8, { mergeability: "conflicting" }),
      ],
      reviewing: [],
      team: [pr({ number: 90, authorLogin: "alice" })],
      ...hostSays({ approved: [2, 3, 4, 5, 6, 7, 8] }),
    });
    expect(rows(sections.needsYou)).toEqual([
      [2, "ready-to-merge"],
      [1, "in-review"],
      [8, "approved"],
    ]);
    expect(rows(sections.waiting)).toEqual([
      [3, "approved"],
      [4, "approved"],
      [5, "approved"],
      [6, "approved"],
      [7, "draft"],
    ]);
  });

  it("only trusts an approval the host counts, with every review thread resolved", () => {
    const approved = (number: number) => pr({ number, reviewDecision: "approved" });
    const authored = [approved(1), approved(2), approved(3), approved(4)];
    const input = { config, sprint: null, authored, reviewing: [] };

    const sections = deriveMyWorkSections({
      ...input,
      ...hostSays({ approved: [1, 3], openThreads: { 3: 2, 4: 7 } }),
    });
    expect(rows(sections.needsYou)).toEqual([
      [1, "ready-to-merge"],
      [3, "open-comments"],
      [4, "open-comments"],
    ]);
    expect(rows(sections.waiting)).toEqual([[2, "needs-approval"]]);

    const unread = deriveMyWorkSections(input);
    expect(unread.needsYou).toEqual([]);
    expect(rows(unread.waiting)).toEqual([1, 2, 3, 4].map((number) => [number, "approved"]));
  });

  it("chains a sprint ticket to the pull request that names it, instead of listing it twice", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: sprint([
        ticket({
          key: "ABC-12",
          status: "In Progress",
          statusCategory: "indeterminate",
          assignee: mine,
        }),
      ]),
      authored: [
        pr({ number: 7, headBranch: "feature/abc-12-thing", mergeability: "conflicting" }),
      ],
      reviewing: [],
    });
    expect(sections.needsYou).toHaveLength(1);
    const row = sections.needsYou[0];
    expect(row?.kind === "pull-request" && row.tickets.map((t) => t.key)).toEqual(["ABC-12"]);
  });

  it("lists sprint to-do tickets to pick up, free ones in rank order, others folded", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: sprint([
        ticket({ key: "ABC-3", rank: 3 }),
        ticket({ key: "ABC-1", rank: 1 }),
        ticket({ key: "ABC-2", rank: 2, assignee: alice }),
      ]),
      authored: [],
      reviewing: [],
    });
    expect(sections.toPickUp.map((row) => row.kind === "ticket" && row.ticket.key)).toEqual([
      "ABC-1",
      "ABC-3",
    ]);
    expect(sections.assignedToOthers.map((row) => row.kind === "ticket" && row.ticket.key)).toEqual(
      ["ABC-2"],
    );
  });

  it("routes own tickets by status and hides teammates' work, done tickets and sub-tasks", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: sprint([
        ticket({ key: "ABC-1", assignee: mine }),
        ticket({
          key: "ABC-2",
          status: "In Progress",
          statusCategory: "indeterminate",
          assignee: mine,
        }),
        ticket({
          key: "ABC-3",
          status: "In Review",
          statusCategory: "indeterminate",
          assignee: mine,
        }),
        ticket({
          key: "ABC-4",
          status: "In Progress",
          statusCategory: "indeterminate",
          assignee: alice,
        }),
        ticket({ key: "ABC-5", status: "Done", statusCategory: "done", assignee: mine }),
        ticket({ key: "ABC-6", type: "Sub-task" }),
      ]),
      authored: [],
      reviewing: [],
    });
    expect(
      sections.needsYou.map((row) => row.kind === "ticket" && [row.ticket.key, row.reason]),
    ).toEqual([
      ["ABC-1", "to-do"],
      ["ABC-2", "in-progress"],
    ]);
    expect(sections.waiting.map((row) => row.kind === "ticket" && row.ticket.key)).toEqual([
      "ABC-3",
    ]);
    expect(sections.toPickUp).toEqual([]);
  });

  it("lists pull requests that request my review, never drafts or my own", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: null,
      authored: [pr({ number: 9, viewerReviewRequested: true })],
      reviewing: [
        pr({ number: 9, viewerReviewRequested: true }),
        pr({ number: 10, viewerReviewRequested: true, updatedAt: "2026-01-09T10:00:00.000Z" }),
        pr({ number: 11, viewerReviewRequested: true, updatedAt: "2026-01-10T11:00:00.000Z" }),
        pr({ number: 12, viewerReviewRequested: true, isDraft: true }),
        pr({ number: 13, viewerReviewRequested: false }),
      ],
    });
    expect(sections.toReview.map((row) => row.kind === "review" && row.pr.number)).toEqual([
      11, 10,
    ]);
  });
});

describe("team pull requests to review", () => {
  const sprintTickets = sprint([
    ticket({
      key: "ABC-20",
      status: "In Progress",
      statusCategory: "indeterminate",
      assignee: alice,
    }),
    ticket({
      key: "ABC-21",
      status: "In Progress",
      statusCategory: "indeterminate",
      assignee: alice,
    }),
  ]);
  const teammate = { authorLogin: "alice", authorName: "Alice Example" };

  it("lists teammates' unapproved pull requests for sprint tickets, requested reviews first", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: sprintTickets,
      authored: [],
      reviewing: [],
      viewerLogin: "me",
      team: [
        pr({
          number: 20,
          ...teammate,
          title: "feat: [ABC-20] thing",
          updatedAt: "2026-01-09T10:00:00.000Z",
        }),
        pr({
          number: 21,
          ...teammate,
          headBranch: "feature/abc-21-other",
          updatedAt: "2026-01-10T11:00:00.000Z",
        }),
        pr({
          number: 22,
          ...teammate,
          viewerReviewRequested: true,
          updatedAt: "2026-01-01T10:00:00.000Z",
        }),
      ],
    });
    expect(
      sections.toReview.map((row) =>
        row.kind === "review"
          ? [row.pr.number, row.requested, row.tickets.map((t) => t.key)]
          : null,
      ),
    ).toEqual([
      [22, true, []],
      [21, false, ["ABC-21"]],
      [20, false, ["ABC-20"]],
    ]);
  });

  it("leaves out approved, draft, off-sprint and own pull requests", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: sprintTickets,
      authored: [pr({ number: 34, title: "[ABC-20] mine too" })],
      reviewing: [],
      viewerLogin: "Me",
      team: [
        pr({ number: 30, ...teammate, title: "[ABC-20] done", reviewDecision: "approved" }),
        pr({ number: 31, ...teammate, title: "[ABC-20] wip", isDraft: true }),
        pr({ number: 32, ...teammate, title: "[ABC-99] other team" }),
        pr({ number: 33, authorLogin: "me", title: "[ABC-21] by me, listed by the host only" }),
        pr({ number: 34, title: "[ABC-20] mine too" }),
      ],
    });
    expect(sections.toReview).toEqual([]);
  });

  it("lists a pull request once when it is both requested and team work", () => {
    const shared = pr({
      number: 40,
      ...teammate,
      title: "[ABC-20] x",
      viewerReviewRequested: true,
    });
    const sections = deriveMyWorkSections({
      config,
      sprint: sprintTickets,
      authored: [],
      reviewing: [shared],
      team: [shared],
    });
    expect(sections.toReview).toHaveLength(1);
  });
});

describe("pull requests the viewer already reviewed", () => {
  const actor = (login: string) => ({ login, name: null, avatarUrl: null });
  const comment = (login: string, kind: "review" | "issue-comment", createdAt: string) => ({
    id: `${login}-${kind}-${createdAt}`,
    kind,
    author: actor(login),
    body: "text",
    createdAt,
    url: null,
    path: null,
    reviewState: kind === "review" ? "COMMENTED" : null,
  });
  const threadComment = (login: string, createdAt: string) => ({
    id: `${login}-line-${createdAt}`,
    author: actor(login),
    body: "line",
    createdAt,
    url: null,
  });
  const commit = (committedDate: string) => ({
    oid: `oid-${committedDate}`,
    messageHeadline: "change",
    committedDate,
    authors: [],
  });
  const activity = (input: {
    reviewers?: ReadonlyArray<string>;
    comments?: ReadonlyArray<ReturnType<typeof comment>>;
    lines?: ReadonlyArray<ReturnType<typeof threadComment>>;
    commits?: ReadonlyArray<string>;
  }) => ({
    reviewers: (input.reviewers ?? []).map(actor),
    comments: input.comments ?? [],
    reviewThreads: [
      {
        id: "thread-1",
        path: "src/a.ts",
        line: 1,
        side: "right" as const,
        isResolved: false,
        isOutdated: false,
        comments: input.lines ?? [],
      },
    ],
    commits: (input.commits ?? []).map(commit),
  });

  it("is null when the viewer left no review", () => {
    expect(
      viewerReviewOf(
        activity({
          reviewers: ["alice"],
          comments: [comment("Viewer", "issue-comment", "2026-01-10T10:00:00Z")],
        }),
        "viewer",
      ),
    ).toBeNull();
  });

  it("counts a bodyless review that only lists the viewer as a reviewer", () => {
    expect(
      viewerReviewOf(
        activity({ reviewers: ["Viewer"], commits: ["2026-01-11T10:00:00Z"] }),
        "viewer",
      ),
    ).toEqual({ reviewedAt: null, newCommitsSince: false, openedThreads: 0 });
  });

  it("takes the latest review or line comment and compares commits with it", () => {
    const reviewed = activity({
      reviewers: ["viewer"],
      comments: [comment("viewer", "review", "2026-01-10T09:00:00Z")],
      lines: [
        threadComment("viewer", "2026-01-10T10:00:00Z"),
        threadComment("alice", "2026-01-10T12:00:00Z"),
      ],
      commits: ["2026-01-10T08:00:00Z"],
    });
    expect(viewerReviewOf(reviewed, "viewer")).toEqual({
      reviewedAt: "2026-01-10T10:00:00Z",
      newCommitsSince: false,
      openedThreads: 1,
    });
    expect(
      viewerReviewOf({ ...reviewed, commits: [commit("2026-01-10T11:00:00Z")] }, "viewer"),
    ).toEqual({ reviewedAt: "2026-01-10T10:00:00Z", newCommitsSince: true, openedThreads: 1 });
  });

  it("does not take an open request for a review, but still sees earlier comments", () => {
    expect(viewerReviewOf(activity({ reviewers: ["viewer"] }), "viewer", true)).toBeNull();
    expect(
      viewerReviewOf(
        activity({
          reviewers: ["viewer"],
          lines: [threadComment("viewer", "2026-01-10T10:00:00Z")],
          commits: ["2026-01-10T11:00:00Z"],
        }),
        "viewer",
        true,
      ),
    ).toEqual({ reviewedAt: "2026-01-10T10:00:00Z", newCommitsSince: true, openedThreads: 1 });
  });

  it("does not count a thread the viewer only replied in", () => {
    expect(
      viewerReviewOf(
        activity({
          lines: [
            threadComment("alice", "2026-01-10T09:00:00Z"),
            threadComment("viewer", "2026-01-10T10:00:00Z"),
          ],
        }),
        "viewer",
      )?.openedThreads,
    ).toBe(0);
  });

  it("keeps a pull request reviewed from the card without a sprint ticket", () => {
    const outside = pr({ number: 7, authorLogin: "alice" });
    const numbersWith = (reviewedUrls: ReadonlySet<string>) =>
      deriveMyWorkSections({
        config,
        sprint: sprint([]),
        authored: [],
        reviewing: [],
        team: [outside],
        viewerLogin: "me",
        reviewedUrls,
      }).toReview.length;
    expect(numbersWith(new Set())).toBe(0);
    expect(numbersWith(new Set([outside.url]))).toBe(1);
  });

  it("folds reviewed rows, keeps requested ones and flags new commits", () => {
    const row = (number: number, requested = false): MyWorkRow => ({
      kind: "review",
      pr: pr({ number, authorLogin: "alice" }),
      tickets: [],
      requested,
    });
    const urlOf = (number: number) => pr({ number }).url;
    const reviews = new Map<string, ViewerReview>([
      [urlOf(1), { reviewedAt: "2026-01-10T10:00:00Z", newCommitsSince: false, openedThreads: 0 }],
      [urlOf(2), { reviewedAt: "2026-01-10T10:00:00Z", newCommitsSince: true, openedThreads: 0 }],
      [urlOf(3), { reviewedAt: null, newCommitsSince: false, openedThreads: 0 }],
    ]);
    const { toReview, reviewedByYou } = partitionReviewedRows(
      [row(1), row(2), row(3, true), row(4)],
      reviews,
    );
    expect(toReview.map((entry) => (entry.kind === "review" ? entry.pr.number : 0))).toEqual([
      2, 3, 4,
    ]);
    expect(toReview[0]).toMatchObject({ newCommitsSinceReview: true });
    expect(toReview[1]).not.toHaveProperty("newCommitsSinceReview");
    expect(reviewedByYou.map((entry) => (entry.kind === "review" ? entry.pr.number : 0))).toEqual([
      1,
    ]);
  });
});

describe("drafts", () => {
  it("never puts a draft under needs you, and keeps its problem on the waiting row", () => {
    const sections = deriveMyWorkSections({
      config,
      sprint: null,
      authored: [
        pr({ number: 50, isDraft: true, mergeability: "conflicting" }),
        pr({ number: 51, isDraft: true, checksState: "failing" }),
        pr({ number: 52, mergeability: "conflicting" }),
      ],
      reviewing: [],
    });
    expect(sections.needsYou.map((row) => row.kind === "pull-request" && row.pr.number)).toEqual([
      52,
    ]);
    expect(
      sections.waiting.map((row) =>
        row.kind === "pull-request" ? [row.pr.number, row.state, row.reason] : null,
      ),
    ).toEqual(
      expect.arrayContaining([
        [50, "draft", "conflicting"],
        [51, "draft", "checks-failing"],
      ]),
    );
  });
});

describe("review results", () => {
  it("reads the finding count a review thread wrote", () => {
    expect(parseReviewResult('{"findings":3,"finishedAt":"2026-01-10T10:00:00Z"}')).toEqual({
      findings: 3,
      finishedAt: "2026-01-10T10:00:00Z",
    });
    expect(parseReviewResult('{"findings":"2"}')).toEqual({ findings: 2, finishedAt: null });
  });

  it("treats anything malformed as no result yet", () => {
    expect(parseReviewResult("")).toBeNull();
    expect(parseReviewResult("not json")).toBeNull();
    expect(parseReviewResult('{"findings":-1}')).toBeNull();
    expect(parseReviewResult('{"findings":1.5}')).toBeNull();
    expect(parseReviewResult('{"findings":"<n>"}')).toBeNull();
    expect(parseReviewResult("[]")).toBeNull();
    expect(parseReviewResult('{"findings":0,"finishedAt":"yesterday"}')).toEqual({
      findings: 0,
      finishedAt: null,
    });
  });

  it("ignores a result left by an earlier review of the same pull request", () => {
    const result = { findings: 1, finishedAt: "2026-01-10T10:00:00Z" };
    expect(resultBelongsToRun(result, "2026-01-10T09:00:00Z")).toBe(true);
    expect(resultBelongsToRun(result, "2026-01-10T12:00:00Z")).toBe(false);
    expect(resultBelongsToRun({ findings: 1, finishedAt: null }, "2026-01-10T12:00:00Z")).toBe(
      true,
    );
    expect(resultBelongsToRun(null, "2026-01-10T12:00:00Z")).toBe(false);
  });

  it("fills the result path per pull request and kind", () => {
    expect(reviewResultPath("~/out/{number}-{kind}.json", 12, "swarm")).toBe("~/out/12-swarm.json");
    expect(reviewResultPath("~/out/{number}-{kind}.json", 12, "combined")).toBe(
      "~/out/12-combined.json",
    );
  });
});

describe("promptTitle", () => {
  it("takes the first line and keeps it short", () => {
    expect(promptTitle("  /review 12\n\nDraft only.")).toBe("/review 12");
    expect(promptTitle("x".repeat(100))).toHaveLength(80);
  });
});

describe("parsing", () => {
  it("reads a complete config and rejects a broken one", () => {
    const valid = {
      sprintFile: "~/sprint.json",
      staleAfterMinutes: 120,
      jiraAccountId: ME,
      ticketPattern: "ABC-\\d+",
      workspaceRoot: "/work/repo",
      model: { provider: "claudeAgent", model: "some-model" },
      prompts: {
        pickUp: "start {key}",
        review: "review {number}",
        swarm: "swarm {number}",
        fix: "fix {number}",
      },
    };
    expect(parseMyWorkConfig(JSON.stringify(valid))?.workspaceRoot).toBe("/work/repo");
    const request = { cwd: "/home/me/.sync", relativePath: "request" };
    expect(
      parseMyWorkConfig(JSON.stringify({ ...valid, sprintSyncRequest: request }))
        ?.sprintSyncRequest,
    ).toEqual(request);
    expect(
      parseMyWorkConfig(JSON.stringify({ ...valid, sprintSyncRequest: { cwd: "/x" } })),
    ).toBeNull();
    expect(
      parseMyWorkConfig(
        JSON.stringify({ ...valid, prompts: { ...valid.prompts, combined: "both {number}" } }),
      )?.prompts.combined,
    ).toBe("both {number}");
    expect(parseMyWorkConfig(JSON.stringify(valid))?.prompts.combined).toBeUndefined();
    expect(parseMyWorkConfig(JSON.stringify({ ...valid, prompts: {} }))).toBeNull();
    expect(parseMyWorkConfig("not json")).toBeNull();
  });

  it("reads a sprint file", () => {
    const file = sprint([ticket({ key: "ABC-1" })]);
    expect(parseSprintFile(JSON.stringify(file))?.tickets.map((t) => t.key)).toEqual(["ABC-1"]);
    expect(parseSprintFile(JSON.stringify({ tickets: [] }))).toBeNull();
  });
});

describe("helpers", () => {
  it("finds ticket keys in a title or branch, case-insensitively and once", () => {
    expect(ticketKeysIn("fix: [ABC-12] thing feature/abc-12-x ABC-3", "ABC-\\d+")).toEqual([
      "ABC-12",
      "ABC-3",
    ]);
    expect(ticketKeysIn("anything", "(")).toEqual([]);
  });

  it("formats ages", () => {
    const now = Date.parse("2026-01-10T12:00:00.000Z");
    expect(formatAge("2026-01-10T11:59:50.000Z", now)).toBe("1m");
    expect(formatAge("2026-01-10T09:00:00.000Z", now)).toBe("3h");
    expect(formatAge("2025-12-27T12:00:00.000Z", now)).toBe("14d");
  });

  it("makes initials", () => {
    expect(initials("Alice Example")).toBe("AE");
    expect(initials("alice")).toBe("A");
    expect(initials("Anne van der Berg")).toBe("AB");
  });

  it("calls a sprint file stale past the configured age or when it is missing", () => {
    const now = Date.parse("2026-01-10T15:00:00.000Z");
    expect(isSprintStale({ generatedAt: "2026-01-10T14:00:00.000Z" }, now, 150)).toBe(false);
    expect(isSprintStale({ generatedAt: "2026-01-10T12:00:00.000Z" }, now, 150)).toBe(true);
    expect(isSprintStale(null, now, 150)).toBe(true);
  });

  it("fills prompt placeholders and keeps unknown ones", () => {
    expect(fillPrompt("start {key}, PR {number} {other}", { key: "ABC-1", number: 4 })).toBe(
      "start ABC-1, PR 4 {other}",
    );
  });
});

describe("sprintSyncLanded", () => {
  it("waits while the file still carries the stamp from before the sync", () => {
    expect(sprintSyncLanded("2026-01-01T10:00:00Z", "2026-01-01T10:00:00Z")).toBe(false);
  });

  it("lands once the stamp changes", () => {
    expect(sprintSyncLanded("2026-01-01T10:00:00Z", "2026-01-01T11:00:00Z")).toBe(true);
  });

  it("lands when the first sprint file appears", () => {
    expect(sprintSyncLanded(null, "2026-01-01T11:00:00Z")).toBe(true);
  });

  it("keeps waiting while there is no file at all", () => {
    expect(sprintSyncLanded(null, null)).toBe(false);
  });
});

describe("resolveReviewRunStatus", () => {
  const startedAtMs = Date.parse("2026-01-01T10:00:00Z");
  const base = {
    thread: null,
    startedDirectly: true,
    draftExists: false,
    shellsBootstrapped: true,
    startedAtMs,
    nowMs: startedAtMs + REVIEW_THREAD_GRACE_MS + 1,
  };

  const completed = {
    hasRun: true,
    runCompleted: true,
    atWork: false,
    asksUser: false,
    runFailed: false,
  };

  it("follows the run of a thread that exists", () => {
    const statusOf = (thread: Partial<typeof completed>) =>
      resolveReviewRunStatus({ ...base, thread: { ...completed, ...thread } });
    expect(statusOf({ runCompleted: false, atWork: true })).toBe("running");
    expect(statusOf({})).toBe("done");
    expect(statusOf({ runFailed: true })).toBe("stopped");
    expect(statusOf({ atWork: true, asksUser: true })).toBe("asking");
  });

  it("keeps a review running while its first run ended but its subagents still work", () => {
    expect(resolveReviewRunStatus({ ...base, thread: { ...completed, atWork: true } })).toBe(
      "running",
    );
  });

  it("calls a directly started thread that no longer exists gone instead of running", () => {
    expect(resolveReviewRunStatus(base)).toBe("gone");
  });

  it("keeps a just started thread running while it may still be appearing", () => {
    expect(resolveReviewRunStatus({ ...base, nowMs: startedAtMs + 30_000 })).toBe("running");
  });

  it("does not decide before the thread list has loaded", () => {
    expect(resolveReviewRunStatus({ ...base, shellsBootstrapped: false })).toBe("running");
  });

  it("keeps a prefilled draft drafted while the draft exists", () => {
    expect(resolveReviewRunStatus({ ...base, startedDirectly: false, draftExists: true })).toBe(
      "drafted",
    );
  });

  it("calls a discarded draft gone", () => {
    expect(resolveReviewRunStatus({ ...base, startedDirectly: false })).toBe("gone");
  });
});

describe("resolveReviewMove", () => {
  const run = (overrides: Partial<ReviewRun> = {}): ReviewRun => ({
    status: "done",
    startedAt: "2026-01-10T10:00:00Z",
    result: { findings: 2, finishedAt: "2026-01-10T10:20:00Z" },
    ...overrides,
  });
  const reviewed = (reviewedAt: string | null, newCommitsSince = false): ViewerReview => ({
    reviewedAt,
    newCommitsSince,
    openedThreads: 1,
  });
  const moveOf = (input: Partial<Parameters<typeof resolveReviewMove>[0]>) =>
    resolveReviewMove({ run: null, review: null, canRecheck: true, ...input });

  it("asks for a review when nothing was started, or the thread is gone", () => {
    expect(moveOf({})).toBe("review");
    expect(moveOf({ run: run({ status: "gone" }) })).toBe("review");
  });

  it("waits only while the review has no result yet", () => {
    expect(moveOf({ run: run({ status: "running", result: null }) })).toBe("wait");
    expect(moveOf({ run: run({ status: "running" }) })).toBe("read");
    expect(moveOf({ run: run({ status: "asking", result: null }) })).toBe("answer");
    expect(moveOf({ run: run({ status: "drafted", result: null }) })).toBe("send");
    expect(moveOf({ run: run({ status: "stopped", result: null }) })).toBe("read");
  });

  it("stops offering a result once the viewer posted a review after it", () => {
    expect(moveOf({ run: run(), review: reviewed("2026-01-10T10:10:00Z") })).toBe("read");
    expect(moveOf({ run: run(), review: reviewed("2026-01-10T11:00:00Z") })).toBe("review");
    expect(moveOf({ run: run(), review: reviewed(null) })).toBe("review");
  });

  it("checks fixes for new commits, or reviews again without threads to check", () => {
    const review = reviewed("2026-01-10T11:00:00Z", true);
    expect(moveOf({ run: run(), review })).toBe("check-fixes");
    expect(moveOf({ run: run(), review, canRecheck: false })).toBe("review");
  });
});

describe("queueMyWork", () => {
  const url = (number: number) => pr({ number }).url;
  const label = (row: MyWorkRow) => (row.kind === "ticket" ? row.ticket.key : row.pr.number);
  const other = { authorLogin: "alice", authorName: "Alice Example" };
  const sections = deriveMyWorkSections({
    config,
    sprint: sprint([
      ticket({ key: "ABC-1" }),
      ticket({ key: "ABC-2", assignee: mine }),
      ticket({ key: "ABC-3", assignee: alice }),
    ]),
    authored: [
      pr({ number: 10, mergeability: "conflicting" }),
      pr({ number: 11, reviewDecision: "approved" }),
      pr({ number: 12 }),
    ],
    reviewing: [20, 21, 22, 23].map((number) =>
      pr({ number, ...other, viewerReviewRequested: true }),
    ),
    hostApprovedUrls: new Set([url(11)]),
    openThreads: new Map([[url(11), 0]]),
  });
  const queue = (input: {
    moves?: ReadonlyArray<readonly [number, ReviewMove]>;
    working?: ReadonlyArray<number>;
    reviewedByYou?: ReadonlyArray<MyWorkRow>;
  }) => {
    const reviewedByYou = input.reviewedByYou ?? [];
    const result = queueMyWork({
      sections,
      toReview: sections.toReview.filter((row) => !reviewedByYou.includes(row)),
      reviewedByYou,
      reviewMoves: new Map((input.moves ?? []).map(([number, move]) => [url(number), move])),
      workingUrls: new Set((input.working ?? []).map(url)),
    });
    return {
      yours: result.yours.map(label),
      agents: result.agents.map(label),
      waiting: result.waiting.map(label),
    };
  };

  it("puts what is quickest to finish first and sets agents' work apart", () => {
    const moves = [
      [20, "review"],
      [21, "check-fixes"],
      [22, "read"],
      [23, "wait"],
    ] as const;
    expect(queue({ moves })).toEqual({
      yours: [11, 22, 21, 10, 20, "ABC-2", "ABC-1"],
      agents: [23],
      waiting: [12, "ABC-3"],
    });
  });

  it("sets a pull request apart while an agent fixes it, but never one ready to merge", () => {
    const { yours, agents } = queue({ working: [10, 11, 12] });
    expect(yours[0]).toBe(11);
    expect(agents).toEqual([10]);
  });

  it("brings a reviewed pull request back only for a run started on it since", () => {
    const row = sections.toReview.find((candidate) => label(candidate) === 20)!;
    expect(queue({ reviewedByYou: [row], moves: [[20, "review"]] }).waiting).toContain(20);
    expect(queue({ reviewedByYou: [row], moves: [[20, "read"]] }).yours).toContain(20);
    expect(queue({ reviewedByYou: [row], moves: [[20, "wait"]] }).agents).toEqual([20]);
  });
});

describe("titles", () => {
  it("drops the commit type and ticket key in either order", () => {
    expect(displayTitle("feat: [ABC-12] show the count", "ABC-\\d+")).toBe("Show the count");
    expect(displayTitle("[ABC-12] fix(web)!: show the count", "ABC-\\d+")).toBe("Show the count");
    expect(displayTitle("ABC-12: show the count", "ABC-\\d+")).toBe("Show the count");
  });

  it("keeps other prefixes, later keys and titles that would end up empty", () => {
    expect(displayTitle("Note: follow up on ABC-12", "ABC-\\d+")).toBe("Note: follow up on ABC-12");
    expect(displayTitle("[ABC-12]", "ABC-\\d+")).toBe("[ABC-12]");
    expect(displayTitle("fix: show the count", "(")).toBe("Show the count");
  });

  it("uses the ticket title unless several own pull requests share the ticket", () => {
    const { waiting } = deriveMyWorkSections({
      config,
      sprint: sprint([
        ticket({ key: "ABC-1", title: "Shared story" }),
        ticket({ key: "ABC-2", title: "Own story" }),
      ]),
      authored: [
        pr({ number: 1, title: "feat: [ABC-1] first layer" }),
        pr({ number: 2, title: "feat: [ABC-1] second layer" }),
        pr({ number: 3, title: "feat: [ABC-2] only layer" }),
      ],
      reviewing: [],
    });
    const shared = sharedTicketKeys(waiting);
    expect(
      waiting
        .filter((row) => row.kind === "pull-request")
        .map((row) => rowTitle(row, config.ticketPattern, shared)),
    ).toEqual(["First layer", "Second layer", "Own story"]);
  });
});

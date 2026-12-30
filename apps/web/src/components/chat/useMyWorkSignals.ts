import { useAtomValue } from "@effect/atom-react";
import { threadFollowsConnection } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent, useRef } from "react";

import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAllEnvironmentShellsBootstrapped } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { environmentThreadShells } from "../../state/threads";
import {
  parseReviewResult,
  resolveReviewRunStatus,
  resultBelongsToRun,
  reviewResultPath,
  viewerReviewOf,
  type MyWorkPullRequest,
  type MyWorkRow,
  type ReviewKind,
  type ReviewResult,
  type ReviewRun,
  type ViewerReview,
} from "./myWork.logic";
import { reviewThreadKey, useMyWorkStore, type MyWorkReviewThread } from "./myWorkStore";

const REVIEW_RESULT_POLL_MS = 30_000;
const REVIEW_KINDS: ReadonlyArray<ReviewKind> = ["combined", "review", "swarm", "recheck"];

interface PullRequestKey {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

interface ReviewedCandidate extends PullRequestKey {
  readonly requested: boolean;
}

const pullRequestInput = (key: PullRequestKey) => ({
  projectId: key.projectId as ProjectId,
  repository: key.repository,
  number: key.number,
});

const pullRequestKeyOf = (pr: MyWorkPullRequest): PullRequestKey => ({
  projectId: pr.projectId,
  repository: pr.repository,
  number: pr.number,
  url: pr.url,
});

const activityAtomOf = (environmentId: EnvironmentId, key: PullRequestKey) =>
  pullRequestEnvironment.activity({ environmentId, input: pullRequestInput(key) });

function useRereadActivity(
  environmentId: EnvironmentId,
  pullRequests: ReadonlyArray<MyWorkPullRequest>,
  refreshKey: number,
) {
  const updatedAtByUrl = new Map(pullRequests.map((pr) => [pr.url, pr.updatedAt]));
  const seen = useRef({ refreshKey, updatedAtByUrl });
  const rereadActivity = useEffectEvent((_version: string) => {
    const previous = seen.current;
    seen.current = { refreshKey, updatedAtByUrl };
    for (const pr of pullRequests) {
      const before = previous.updatedAtByUrl.get(pr.url);
      const changed = before !== undefined && before !== pr.updatedAt;
      if (changed || previous.refreshKey !== refreshKey) {
        appAtomRegistry.refresh(activityAtomOf(environmentId, pullRequestKeyOf(pr)));
      }
    }
  });
  const version = JSON.stringify([refreshKey, ...updatedAtByUrl]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads reviews and commits from the host when a pull request changed or the card refreshes
  useEffect(() => {
    rereadActivity(version);
  }, [version]);
}

const openThreadsAtom = Atom.family((key: string) => {
  const { environmentId, pullRequests } = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly pullRequests: ReadonlyArray<PullRequestKey>;
  };
  return Atom.make((get) => {
    const counts = new Map<string, number>();
    for (const pullRequest of pullRequests) {
      const activity = AsyncResult.getOrElse(
        get(activityAtomOf(environmentId, pullRequest)),
        () => null,
      );
      if (activity === null) continue;
      counts.set(
        pullRequest.url,
        activity.reviewThreads.filter((thread) => !thread.isResolved).length,
      );
    }
    return counts as ReadonlyMap<string, number>;
  }).pipe(Atom.withLabel(`my-work:open-threads:${key}`));
});

/** Unresolved review threads on the viewer's approved pull requests, by url once read. */
export function useOpenThreads(
  environmentId: EnvironmentId,
  authored: ReadonlyArray<MyWorkPullRequest>,
  refreshKey: number,
): ReadonlyMap<string, number> {
  const approved = authored.filter((pr) => !pr.isDraft && pr.reviewDecision === "approved");
  useRereadActivity(environmentId, approved, refreshKey);
  const pullRequests = approved.map(pullRequestKeyOf);
  return useAtomValue(openThreadsAtom(JSON.stringify({ environmentId, pullRequests })));
}

const NO_VIEWER_REVIEWS: ReadonlyMap<string, ViewerReview> = new Map();
const noViewerReviewsAtom = Atom.make(NO_VIEWER_REVIEWS);

// Each family is keyed by a JSON string so the same input shares one atom across renders.
const viewerReviewsAtom = Atom.family((key: string) => {
  const { environmentId, viewer, candidates } = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly viewer: string;
    readonly candidates: ReadonlyArray<ReviewedCandidate>;
  };
  return Atom.make((get) => {
    const reviews = new Map<string, ViewerReview>();
    for (const candidate of candidates) {
      // Loading or failed activity counts as not reviewed, so the row stays in to review.
      const activity = AsyncResult.getOrElse(
        get(activityAtomOf(environmentId, candidate)),
        () => null,
      );
      const review =
        activity === null ? null : viewerReviewOf(activity, viewer, candidate.requested);
      if (review !== null) reviews.set(candidate.url, review);
    }
    return reviews as ReadonlyMap<string, ViewerReview>;
  }).pipe(Atom.withLabel(`my-work:viewer-reviews:${key}`));
});

export function useViewerReviews(
  environmentId: EnvironmentId,
  viewer: string | null,
  rows: ReadonlyArray<MyWorkRow>,
  refreshKey: number,
): ReadonlyMap<string, ViewerReview> {
  const candidates = rows.flatMap((row): ReadonlyArray<ReviewedCandidate> =>
    row.kind === "review" ? [{ ...pullRequestKeyOf(row.pr), requested: row.requested }] : [],
  );
  useRereadActivity(
    environmentId,
    rows.flatMap((row) => (row.kind === "review" ? [row.pr] : [])),
    refreshKey,
  );
  return useAtomValue(
    viewer === null || candidates.length === 0
      ? noViewerReviewsAtom
      : viewerReviewsAtom(JSON.stringify({ environmentId, viewer, candidates })),
  );
}

export interface PullRequestThread {
  readonly id: ThreadId;
  readonly working: boolean;
  readonly modelSelection: ModelSelection | null;
}

const pullRequestThreadsAtom = Atom.family((key: string) => {
  const { environmentId, pullRequests } = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly pullRequests: ReadonlyArray<PullRequestKey>;
  };
  return Atom.make((get) => {
    const threads = new Map<string, PullRequestThread>();
    for (const pullRequest of pullRequests) {
      const linked = AsyncResult.getOrElse(
        get(
          pullRequestEnvironment.linkedThreads({
            environmentId,
            input: pullRequestInput(pullRequest),
          }),
        ),
        () => null,
      );
      const candidates = (linked?.threads ?? [])
        .filter((thread) => thread.archivedAt === null)
        .map((thread) => {
          const shell = get(
            environmentThreadShells.quietThreadShellAtom({ environmentId, threadId: thread.id }),
          );
          return {
            id: thread.id,
            working: shell !== null && isThreadWorking(shell),
            modelSelection: shell?.modelSelection ?? null,
          };
        });
      const thread = candidates.find((candidate) => candidate.working) ?? candidates[0];
      if (thread !== undefined) threads.set(pullRequest.url, thread);
    }
    return threads as ReadonlyMap<string, PullRequestThread>;
  }).pipe(Atom.withLabel(`my-work:pull-request-threads:${key}`));
});

/** The thread behind each of the viewer's pull requests, one at work first. By url. */
export function usePullRequestThreads(
  environmentId: EnvironmentId,
  rows: ReadonlyArray<MyWorkRow>,
): ReadonlyMap<string, PullRequestThread> {
  const pullRequests = rows.flatMap((row) =>
    row.kind === "pull-request" ? [pullRequestKeyOf(row.pr)] : [],
  );
  return useAtomValue(pullRequestThreadsAtom(JSON.stringify({ environmentId, pullRequests })));
}

export interface StartedReview extends ReviewRun {
  readonly thread: MyWorkReviewThread;
}

interface RunInput {
  readonly key: string;
  readonly number: number;
  readonly kind: ReviewKind;
  readonly environmentId: string;
  readonly threadId: string;
}

interface RunSignals {
  readonly thread: Parameters<typeof resolveReviewRunStatus>[0]["thread"];
  readonly result: ReviewResult | null;
}

const resultAtomOf = (environmentId: EnvironmentId, resultFile: string, run: RunInput) =>
  projectEnvironment.readFile({
    environmentId,
    input: {
      cwd: "/",
      relativePath: reviewResultPath(resultFile, run.number, run.kind),
      allowMissing: true,
    },
  });

const runThreadOf = (shell: EnvironmentThreadShell): NonNullable<RunSignals["thread"]> => {
  const status = shell.latestRun?.status;
  return {
    hasRun: shell.latestRun !== null,
    runCompleted: shell.latestRun !== null && shell.latestRun.completedAt !== null,
    atWork: threadFollowsConnection(shell),
    asksUser: shell.hasPendingUserInput || shell.hasPendingApprovals,
    runFailed: status === "failed" || status === "interrupted" || status === "cancelled",
  };
};

const runSignalsAtom = Atom.family((key: string) => {
  const { environmentId, resultFile, runs } = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly resultFile: string | null;
    readonly runs: ReadonlyArray<RunInput>;
  };
  return Atom.make((get) => {
    const signals = new Map<string, RunSignals>();
    for (const run of runs) {
      const shell = get(
        environmentThreadShells.quietThreadShellAtom({
          environmentId: run.environmentId as EnvironmentId,
          threadId: run.threadId as ThreadId,
        }),
      );
      const file =
        resultFile === null
          ? null
          : AsyncResult.getOrElse(get(resultAtomOf(environmentId, resultFile, run)), () => null);
      signals.set(run.key, {
        thread: shell === null ? null : runThreadOf(shell),
        result: file !== null && file.exists !== false ? parseReviewResult(file.contents) : null,
      });
    }
    return signals as ReadonlyMap<string, RunSignals>;
  }).pipe(Atom.withLabel(`my-work:review-runs:${key}`));
});

/** The reviews started from the card on each pull request, newest first. By url. */
export function useStartedReviews(input: {
  readonly environmentId: EnvironmentId;
  readonly rows: ReadonlyArray<MyWorkRow>;
  readonly resultFile: string | undefined;
  readonly refreshKey: number;
  readonly nowMs: number;
}): ReadonlyMap<string, ReadonlyArray<StartedReview>> {
  const { environmentId, nowMs, refreshKey } = input;
  const resultFile = input.resultFile ?? null;
  const remembered = useMyWorkStore((state) => state.reviewThreadsByUrl);
  const shellsBootstrapped = useAllEnvironmentShellsBootstrapped();
  const started = input.rows.flatMap((row) =>
    row.kind !== "review"
      ? []
      : REVIEW_KINDS.flatMap((kind) => {
          const key = reviewThreadKey(kind, row.pr.url);
          const thread = remembered[key];
          return thread ? [{ key, url: row.pr.url, number: row.pr.number, thread }] : [];
        }),
  );
  const openDrafts = useComposerDraftStore((state) =>
    started
      .map(({ thread }) => thread.draftId)
      .filter((id) => id !== "" && state.getDraftSession(id as DraftId) !== null)
      .join(" "),
  ).split(" ");
  const runs = started.map(({ key, number, thread }): RunInput => ({
    key,
    number,
    kind: thread.kind,
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  }));
  const signals = useAtomValue(runSignalsAtom(JSON.stringify({ environmentId, resultFile, runs })));

  const byUrl = new Map<string, StartedReview[]>();
  for (const { key, url, thread } of started) {
    const signal = signals.get(key);
    const result = signal?.result ?? null;
    const status = resolveReviewRunStatus({
      thread: signal?.thread ?? null,
      startedDirectly: thread.draftId === "",
      draftExists: openDrafts.includes(thread.draftId) && thread.draftId !== "",
      shellsBootstrapped,
      startedAtMs: Date.parse(thread.startedAt),
      nowMs,
    });
    const review: StartedReview = {
      thread,
      status,
      startedAt: thread.startedAt,
      result: resultBelongsToRun(result, thread.startedAt) ? result : null,
    };
    byUrl.set(url, [...(byUrl.get(url) ?? []), review]);
  }
  for (const reviews of byUrl.values()) {
    reviews.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  const statuses = [...byUrl.values()].flat().map((review) => review.status);
  const rereadResults = useEffectEvent((_version?: string) => {
    if (resultFile === null) return;
    for (const run of runs) appAtomRegistry.refresh(resultAtomOf(environmentId, resultFile, run));
  });
  const version = JSON.stringify([refreshKey, ...statuses]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the result files review threads write when the card refreshes or a run changes state
  useEffect(() => {
    rereadResults(version);
  }, [version]);
  const polls = resultFile !== null && statuses.includes("running");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the result files other threads write while a review runs
  useEffect(() => {
    if (!polls) return;
    const timer = window.setInterval(() => rereadResults(), REVIEW_RESULT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [polls]);
  return byUrl;
}

import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolvePromptLinkModelSelection } from "@t3tools/client-runtime/prompt-links";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthFilesystemWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type PullRequestListEntry,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronRightIcon, ListChecksIcon, PlayIcon, RefreshCwIcon, UsersIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import { useOpenLink } from "../../browser/useOpenLink";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { cn, newMessageId, newThreadId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useQuietThreadShells,
  useThreadShell,
} from "../../state/entities";
import { readEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  usePullRequestHandoffs,
  writeHandoffToComposer,
} from "../pullRequest/usePullRequestActions";
import { toastManager } from "../ui/toast";
import {
  deriveMyWorkSections,
  fillPrompt,
  fixReasonText,
  formatAge,
  formatSprintEnd,
  initials,
  isNewSince,
  isSprintStale,
  MY_WORK_CONFIG_PATH,
  parseMyWorkConfig,
  parseReviewResult,
  parseSprintFile,
  partitionReviewedRows,
  resolveReviewRunStatus,
  type ReviewRunStatus,
  promptTitle,
  resultBelongsToRun,
  reviewResultPath,
  SPRINT_SYNC_TIMEOUT_MS,
  sprintSyncLanded,
  viewerReviewOf,
  type MyWorkConfig,
  type MyWorkPullRequest,
  type MyWorkRow,
  type ReviewKind,
  type SprintTicket,
  type ViewerReview,
} from "./myWork.logic";
import { reviewThreadKey, useMyWorkStore, type MyWorkReviewThread } from "./myWorkStore";

const SPRINT_REFRESH_MS = 5 * 60_000;
const SPRINT_SYNC_POLL_MS = 4_000;
const REVIEW_RESULT_POLL_MS = 30_000;
const TEAM_PULL_REQUEST_LIMIT = 100;

function toMyWorkPullRequest(entry: PullRequestListEntry): MyWorkPullRequest {
  return {
    projectId: entry.projectId,
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    url: entry.url,
    headBranch: entry.headBranch,
    baseBranch: entry.baseBranch,
    isDraft: entry.isDraft,
    mergeability: entry.mergeability,
    rebaseRequired: entry.rebaseRequired,
    reviewDecision: entry.reviewDecision,
    checksState: entry.checksState,
    updatedAt: entry.updatedAt,
    authorLogin: entry.author?.login ?? null,
    authorName: entry.author?.name ?? null,
    viewerReviewRequested: entry.viewerReviewRequested,
  };
}

interface ReviewedCandidate {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly requested: boolean;
}

const activityAtomOf = (environmentId: EnvironmentId, candidate: ReviewedCandidate) =>
  pullRequestEnvironment.activity({
    environmentId,
    input: {
      projectId: candidate.projectId as ProjectId,
      repository: candidate.repository,
      number: candidate.number,
    },
  });

const NO_VIEWER_REVIEWS: ReadonlyMap<string, ViewerReview> = new Map();
const noViewerReviewsAtom = Atom.make(NO_VIEWER_REVIEWS);

// Keyed by a JSON string so the same candidates share one atom across renders.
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

function useViewerReviews(
  environmentId: EnvironmentId,
  viewer: string | null,
  rows: ReadonlyArray<MyWorkRow>,
  refreshKey: number,
): ReadonlyMap<string, ViewerReview> {
  const candidates = rows.flatMap((row): ReadonlyArray<ReviewedCandidate> =>
    row.kind === "review"
      ? [
          {
            projectId: row.pr.projectId,
            repository: row.pr.repository,
            number: row.pr.number,
            url: row.pr.url,
            requested: row.requested,
          },
        ]
      : [],
  );
  const updatedAtByUrl = new Map(
    rows.flatMap((row) => (row.kind === "review" ? [[row.pr.url, row.pr.updatedAt]] : [])),
  );
  const seen = useRef({ refreshKey, updatedAtByUrl });
  const rereadActivity = useEffectEvent((_version: string) => {
    const previous = seen.current;
    seen.current = { refreshKey, updatedAtByUrl };
    for (const candidate of candidates) {
      const before = previous.updatedAtByUrl.get(candidate.url);
      const changed = before !== undefined && before !== updatedAtByUrl.get(candidate.url);
      if (changed || previous.refreshKey !== refreshKey) {
        appAtomRegistry.refresh(activityAtomOf(environmentId, candidate));
      }
    }
  });
  const version = JSON.stringify([refreshKey, ...updatedAtByUrl]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads reviews and commits from the host when a pull request changed or the card refreshes
  useEffect(() => {
    rereadActivity(version);
  }, [version]);
  return useAtomValue(
    viewer === null || candidates.length === 0
      ? noViewerReviewsAtom
      : viewerReviewsAtom(JSON.stringify({ environmentId, viewer, candidates })),
  );
}

/** Hidden entirely until the local config file exists. */
export function ThreadDetailsMyWork(props: { threadRef: ScopedThreadRef }) {
  const environmentId = usePrimaryEnvironmentId() ?? props.threadRef.environmentId;
  const configQuery = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: "/", relativePath: MY_WORK_CONFIG_PATH, allowMissing: true },
    }),
  );
  const file = configQuery.data;
  const config = file && file.exists !== false ? parseMyWorkConfig(file.contents) : null;
  if (config === null) return null;
  return <MyWorkCard config={config} environmentId={environmentId} threadRef={props.threadRef} />;
}

interface CardContext {
  readonly config: MyWorkConfig;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly nowMs: number;
  readonly lastLookedAt: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly launch: (prompt: string) => Promise<{ draftId: DraftId; threadId: ThreadId } | null>;
  /** Starts a worktree thread and sends the prompt at once; falls back to a prefilled draft. */
  readonly launchAndSend: (
    prompt: string,
  ) => Promise<{ threadId: ThreadId; draftId: DraftId | null } | null>;
  /** Bumped by the card's refresh, so rows re-read what they load themselves. */
  readonly refreshKey: number;
  readonly viewerReviews: ReadonlyMap<string, ViewerReview>;
}

function MyWorkCard(props: {
  config: MyWorkConfig;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
}) {
  const { config, environmentId } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const sprintQuery = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: "/", relativePath: config.sprintFile, allowMissing: true },
    }),
  );
  const sprintFile =
    sprintQuery.data && sprintQuery.data.exists !== false
      ? parseSprintFile(sprintQuery.data.contents)
      : null;
  const projects = useProjects();
  const wantedRoot = normalizeProjectPathForComparison(config.workspaceRoot);
  const project =
    projects.find(
      (candidate) =>
        candidate.environmentId === environmentId &&
        candidate.isScratch !== true &&
        normalizeProjectPathForComparison(candidate.workspaceRoot) === wantedRoot,
    ) ?? null;
  const authoredQuery = useEnvironmentQuery(
    project
      ? pullRequestEnvironment.list({
          environmentId,
          input: { state: "open", involvement: "authored", projectId: project.id },
        })
      : null,
  );
  const reviewingQuery = useEnvironmentQuery(
    project
      ? pullRequestEnvironment.list({
          environmentId,
          input: { state: "open", involvement: "reviewing", projectId: project.id },
        })
      : null,
  );
  const teamQuery = useEnvironmentQuery(
    project
      ? pullRequestEnvironment.list({
          environmentId,
          input: {
            state: "open",
            involvement: "all",
            projectId: project.id,
            limit: TEAM_PULL_REQUEST_LIMIT,
          },
        })
      : null,
  );
  const viewerLogin =
    Object.values(teamQuery.data?.viewers ?? authoredQuery.data?.viewers ?? {})[0] ?? null;
  const refsQuery = useEnvironmentQuery(
    project
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: project.workspaceRoot, limit: 10 },
        })
      : null,
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshSprint = sprintQuery.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the sprint file an outside job rewrites, since a file read only refreshes on mount
  useEffect(() => {
    const timer = window.setInterval(refreshSprint, SPRINT_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refreshSprint]);

  // The previous look decides the dots; this look is recorded once the card shows.
  const [lastLookedAt] = useState(() => useMyWorkStore.getState().lastLookedAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records when the card was last seen in the persisted my-work store
  useEffect(() => {
    useMyWorkStore.getState().markLooked(new Date().toISOString());
  }, []);

  const handleNewThread = useNewThreadHandler();
  const launch: CardContext["launch"] = async (prompt) => {
    if (project === null) return null;
    const opened = await handleNewThread(scopeProjectRef(environmentId, project.id), {
      envMode: "worktree",
      prompt,
    }).catch(() => null);
    if (opened === null) {
      toastManager.add({ type: "error", title: gt`Could not open a thread` });
      return null;
    }
    const store = useComposerDraftStore.getState();
    const resolved = resolvePromptLinkModelSelection(
      readEnvironmentProviders(environmentId) ?? [],
      { provider: config.model.provider.toLowerCase(), model: config.model.model },
    );
    if (resolved !== null) {
      store.setModelSelection(opened.draftId, resolved.selection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    const placed = store.getComposerDraft(opened.draftId)?.prompt === prompt;
    toastManager.add({
      type: placed && resolved !== null ? "success" : "warning",
      title: placed ? gt`The prompt is in the composer` : gt`This draft already had text`,
      description: [
        placed
          ? gt`Read it over, then send.`
          : gt`Your text was kept, so the prompt was not added.`,
        resolved === null
          ? gt`The configured model is not set up here, so your default is used.`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    });
    return opened;
  };

  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const launchAndSend: CardContext["launchAndSend"] = async (prompt) => {
    if (project === null) return null;
    const resolved = resolvePromptLinkModelSelection(
      readEnvironmentProviders(environmentId) ?? [],
      { provider: config.model.provider.toLowerCase(), model: config.model.model },
    );
    const baseBranch = resolveDefaultWorktreeBaseBranch(refsQuery.data?.refs ?? []);
    // Without the pinned model or a base branch the composer has to settle them, so it opens.
    if (resolved === null || baseBranch === null) {
      const opened = await launch(prompt);
      return opened === null ? null : { threadId: opened.threadId, draftId: opened.draftId };
    }
    const approval = await ensureWorktreeLayoutApproved({
      environmentId,
      projectId: project.id,
      projectTitle: project.title,
    });
    if (approval.status === "cancelled") return null;
    if (approval.status === "blocked") {
      toastManager.add({
        type: "error",
        title: gt`Could not start the thread`,
        description: approval.message,
      });
      return null;
    }
    const serverSettings =
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings ??
      DEFAULT_SERVER_SETTINGS;
    const projectSettings = resolveProjectSettings(serverSettings, project.id, project).settings;
    const runtimeMode = projectSettings.defaultRuntimeMode;
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const title = promptTitle(prompt);
    const result = await startTurn({
      environmentId,
      input: {
        threadId,
        message: { messageId: newMessageId(), role: "user", text: prompt, attachments: [] },
        modelSelection: resolved.selection,
        titleSeed: title,
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "auto",
        bootstrap: {
          createThread: {
            projectId: project.id,
            title,
            modelSelection: resolved.selection,
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: baseBranch,
            worktreePath: null,
            createdAt,
          },
          prepareWorktree: {
            projectCwd: project.workspaceRoot,
            baseBranch,
            ...(projectSettings.newWorktreesStartFromOrigin ? { startFromOrigin: true } : {}),
          },
          runSetupScript: true,
        },
        createdAt,
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not start the thread`,
          description: String(squashAtomCommandFailure(result)),
        });
      }
      return null;
    }
    toastManager.add({
      type: "success",
      title: gt`Started in a new worktree`,
      description: title,
      actionProps: {
        children: gt`Open thread`,
        onClick: () =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId },
          }),
      },
    });
    return { threadId, draftId: null };
  };

  const reviewThreadsByUrl = useMyWorkStore((state) => state.reviewThreadsByUrl);
  const reviewedUrls = new Set(
    Object.entries(reviewThreadsByUrl).map(([key, thread]) => key.slice(thread.kind.length + 1)),
  );
  const sections = deriveMyWorkSections({
    config,
    sprint: sprintFile,
    authored: (authoredQuery.data?.entries ?? []).map(toMyWorkPullRequest),
    reviewing: (reviewingQuery.data?.entries ?? []).map(toMyWorkPullRequest),
    team: (teamQuery.data?.entries ?? []).map(toMyWorkPullRequest),
    viewerLogin,
    reviewedUrls,
  });
  const viewerReviews = useViewerReviews(environmentId, viewerLogin, sections.toReview, refreshKey);
  const { toReview, reviewedByYou } = partitionReviewedRows(sections.toReview, viewerReviews);
  const stale = isSprintStale(sprintFile, nowMs, config.staleAfterMinutes);
  const context: CardContext = {
    config,
    environmentId,
    project,
    nowMs,
    lastLookedAt,
    threadRef: props.threadRef,
    launch,
    launchAndSend,
    refreshKey,
    viewerReviews,
  };
  const sprintEnd = formatSprintEnd(sprintFile?.sprint.endDate);
  const refreshAll = () => {
    sprintQuery.refresh();
    authoredQuery.refresh();
    reviewingQuery.refresh();
    teamQuery.refresh();
    setRefreshKey((key) => key + 1);
  };

  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const syncRequest = config.sprintSyncRequest;
  const canSync = syncRequest !== undefined && canWriteFiles;
  const [sync, setSync] = useState<{ baseline: string | null; startedAtMs: number } | null>(null);
  const generatedAt = sprintFile?.generatedAt ?? null;
  const syncing = sync !== null && !sprintSyncLanded(sync.baseline, generatedAt);
  const syncSprint = async () => {
    if (syncRequest === undefined || syncing) return;
    authoredQuery.refresh();
    reviewingQuery.refresh();
    teamQuery.refresh();
    setRefreshKey((key) => key + 1);
    setSync({ baseline: generatedAt, startedAtMs: Date.now() });
    // The sync job watches this file, so touching it is the whole request.
    const result = await writeFile({
      environmentId,
      input: { ...syncRequest, contents: `${new Date().toISOString()}\n` },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setSync(null);
      toastManager.add({
        type: "error",
        title: gt`Could not start the sprint sync`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the sprint file an outside agent rewrites while a manual sync runs, and gives up after a while
  useEffect(() => {
    if (sync === null || !syncing) return;
    const poll = window.setInterval(refreshSprint, SPRINT_SYNC_POLL_MS);
    const giveUp = window.setTimeout(
      () => {
        setSync(null);
        toastManager.add({
          type: "warning",
          title: gt`The sprint sync is taking long`,
          description: gt`Check ~/.t3-frontend/sprint-sync.log; the Jira sign-in may have expired.`,
        });
      },
      Math.max(0, sync.startedAtMs + SPRINT_SYNC_TIMEOUT_MS - Date.now()),
    );
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(giveUp);
    };
  }, [sync, syncing, refreshSprint, gt]);

  return (
    <div data-thread-details-my-work className="flex flex-col gap-0.5 px-1 pb-1 text-xs">
      <div className="flex items-baseline justify-between gap-2 px-1.5 pt-1">
        <span className="text-2xs font-medium text-muted-foreground">{gt`My work`}</span>
        <button
          type="button"
          onClick={canSync ? () => void syncSprint() : refreshAll}
          disabled={syncing}
          aria-label={canSync ? gt`Sync the sprint list now` : gt`Refresh my work`}
          className={cn(
            "flex items-center gap-1 rounded-md px-1 text-2xs tabular-nums hover:text-foreground",
            stale ? "text-warning-foreground" : "text-muted-foreground/70",
          )}
        >
          {syncing
            ? gt`syncing sprint…`
            : sprintFile
              ? gt`sprint ${{ age: formatAge(sprintFile.generatedAt, nowMs) }} ago`
              : gt`no sprint list`}
          <RefreshCwIcon className={cn("size-2.5", syncing && "animate-spin")} aria-hidden />
        </button>
      </div>
      {sprintFile ? (
        <div className="px-1.5 text-2xs text-muted-foreground/70">
          {sprintEnd
            ? gt`${{ sprint: sprintFile.sprint.name }} · ends ${{ end: sprintEnd }}`
            : sprintFile.sprint.name}
        </div>
      ) : null}
      {stale ? (
        <div className="px-1.5 text-2xs text-warning-foreground">
          {gt`The sprint sync has not run lately. Check ~/.t3-frontend/sprint-sync.log.`}
        </div>
      ) : null}
      {project === null ? (
        <div className="px-1.5 text-2xs text-muted-foreground">
          {gt`No project here matches the configured workspace, so pull requests and actions are off.`}
        </div>
      ) : null}

      <Section title={gt`Needs you`} rows={sections.needsYou} context={context} />
      <Section
        title={gt`To review`}
        rows={toReview}
        count={toReview.length}
        context={context}
        fold={
          reviewedByYou.length > 0
            ? {
                label: gt`Reviewed by you (${{ count: reviewedByYou.length }})`,
                rows: reviewedByYou,
              }
            : null
        }
      />
      <Section
        title={gt`To pick up`}
        rows={sections.toPickUp}
        context={context}
        fold={
          sections.assignedToOthers.length > 0
            ? {
                label: gt`Assigned to others (${{ count: sections.assignedToOthers.length }})`,
                rows: sections.assignedToOthers,
              }
            : null
        }
      />
      <Section
        title={null}
        rows={[]}
        context={context}
        fold={
          sections.waiting.length > 0
            ? {
                label: gt`Waiting (${{ count: sections.waiting.length }})`,
                rows: sections.waiting,
              }
            : null
        }
      />
    </div>
  );
}

function Section(props: {
  /** Null for a section that is only its fold. */
  title: string | null;
  rows: ReadonlyArray<MyWorkRow>;
  count?: number;
  context: CardContext;
  fold?: { label: string; rows: ReadonlyArray<MyWorkRow> } | null;
}) {
  const [open, setOpen] = useState(false);
  const count = props.count ?? props.rows.length + (props.fold?.rows.length ?? 0);
  if (props.rows.length === 0 && (props.fold?.rows.length ?? 0) === 0) return null;
  return (
    <section className="flex flex-col">
      {props.title === null ? null : (
        <div className="flex items-center gap-1.5 px-1.5 pt-2 pb-1 text-2xs text-muted-foreground">
          {props.title}
          {count > 0 ? (
            <span className="rounded-full bg-muted px-1.5 tabular-nums">{count}</span>
          ) : null}
        </div>
      )}
      <RowList rows={props.rows} context={props.context} />
      {props.fold ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={cn(
            "flex items-center gap-1 self-start rounded-md py-1 text-2xs text-muted-foreground hover:text-foreground",
            props.title === null ? "mt-1 px-1.5" : "px-2.5",
          )}
        >
          <ChevronRightIcon
            className={cn("size-3 transition-transform", open && "rotate-90")}
            aria-hidden
          />
          {props.fold.label}
        </button>
      ) : null}
      {props.fold && open ? <RowList rows={props.fold.rows} context={props.context} /> : null}
    </section>
  );
}

function RowList(props: { rows: ReadonlyArray<MyWorkRow>; context: CardContext }) {
  if (props.rows.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5">
      {props.rows.map((row) => (
        <Row key={rowKey(row)} row={row} context={props.context} />
      ))}
    </ul>
  );
}

function rowKey(row: MyWorkRow): string {
  return row.kind === "ticket" ? `ticket:${row.ticket.key}` : `${row.kind}:${row.pr.url}`;
}

function Row(props: { row: MyWorkRow; context: CardContext }) {
  const { row } = props;
  if (row.kind === "ticket") return <TicketRow row={row} context={props.context} />;
  if (row.kind === "review") return <ReviewRow row={row} context={props.context} />;
  return <PullRequestRow row={row} context={props.context} />;
}

const RAIL_TONE = {
  destructive: "before:bg-destructive",
  warning: "before:bg-warning",
  info: "before:bg-info",
  success: "before:bg-success",
  muted: "before:bg-border",
} as const;

function RowFrame(props: {
  tone: keyof typeof RAIL_TONE;
  isNew: boolean;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  title: string;
  meta: ReactNode;
  extra?: ReactNode;
  actions?: ReactNode;
  pinActions?: boolean;
}) {
  return (
    <li
      className={cn(
        "group/my-work-row relative rounded-lg py-1.5 ps-3 pe-2 before:absolute before:start-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full hover:bg-black/[0.035] dark:hover:bg-white/[0.06]",
        RAIL_TONE[props.tone],
      )}
    >
      {props.isNew ? (
        <span aria-hidden className="absolute end-2 top-2.5 size-1.5 rounded-full bg-info" />
      ) : null}
      <button type="button" onClick={props.onOpen} className="block w-full pe-3 text-start">
        <span className="line-clamp-2 leading-snug text-foreground">{props.title}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
          {props.meta}
        </span>
      </button>
      {props.extra}
      {props.actions ? (
        <div
          className={cn(
            "mt-1.5 gap-1.5",
            props.pinActions
              ? "flex"
              : // Not focus-within: a clicked row would close on the next press and move the rows below.
                "hidden group-hover/my-work-row:flex group-has-focus-visible/my-work-row:flex",
          )}
        >
          {props.actions}
        </div>
      ) : null}
    </li>
  );
}

function ActionButton(props: {
  primary?: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-2xs disabled:opacity-50",
        props.primary
          ? "border-transparent bg-primary text-primary-foreground"
          : "border-border bg-background text-foreground hover:bg-muted",
      )}
    >
      {props.children}
    </button>
  );
}

const Dot = () => <span className="opacity-50">·</span>;

function TicketRow(props: { row: Extract<MyWorkRow, { kind: "ticket" }>; context: CardContext }) {
  const { ticket } = props.row;
  const { context } = props;
  const gt = useGT();
  const openLink = useOpenLink(context.threadRef);
  const [confirming, setConfirming] = useState(false);
  // The card lists a started ticket here only while no pull request of yours names it.
  const pickable = ticket.statusCategory === "new" || props.row.reason === "in-progress";
  const takenBy = ticket.assignee !== null && !props.row.mine ? ticket.assignee.name : null;
  const pickUp = () => {
    void context.launch(fillPrompt(context.config.prompts.pickUp, { key: ticket.key }));
    setConfirming(false);
  };
  const tone = props.row.mine ? (props.row.reason ? "destructive" : "muted") : "warning";
  return (
    <RowFrame
      tone={tone}
      isNew={isNewSince(ticket.updated, context.lastLookedAt)}
      onOpen={(event) => void openLink(ticket.url, { event })}
      title={ticket.title}
      meta={<TicketMeta ticket={ticket} mine={props.row.mine} nowMs={context.nowMs} />}
      pinActions={confirming}
      extra={
        confirming && takenBy ? (
          <div className="mt-1.5 rounded-md bg-warning/10 p-2 text-2xs">
            {gt`${{ name: takenBy }} has this ticket. Pick it up anyway?`}
          </div>
        ) : null
      }
      actions={
        pickable && context.project !== null ? (
          confirming ? (
            <>
              <ActionButton primary onClick={pickUp}>
                {gt`Pick up`}
              </ActionButton>
              <ActionButton onClick={() => setConfirming(false)}>{gt`Cancel`}</ActionButton>
            </>
          ) : (
            <>
              <ActionButton primary onClick={() => (takenBy ? setConfirming(true) : pickUp())}>
                <PlayIcon className="size-2.5" aria-hidden />
                {gt`Pick up`}
              </ActionButton>
              <ActionButton
                onClick={() => void openLink(ticket.url)}
              >{gt`Open ticket`}</ActionButton>
            </>
          )
        ) : null
      }
    />
  );
}

function TicketMeta(props: { ticket: SprintTicket; mine: boolean; nowMs: number }) {
  const gt = useGT();
  const { ticket } = props;
  return (
    <>
      <span>{ticket.key}</span>
      <Dot />
      {ticket.assignee === null ? (
        <span className="text-success-foreground">{gt`Free`}</span>
      ) : props.mine ? (
        <span>{ticket.status}</span>
      ) : (
        <span
          aria-label={ticket.assignee.name}
          className="inline-flex size-4 items-center justify-center rounded-full bg-muted text-foreground/80"
        >
          {initials(ticket.assignee.name)}
        </span>
      )}
      <Dot />
      <span>{formatAge(ticket.updated, props.nowMs)}</span>
    </>
  );
}

function usePullRequestThreads(context: CardContext, pr: MyWorkPullRequest) {
  const linked = useEnvironmentQuery(
    pullRequestEnvironment.linkedThreads({
      environmentId: context.environmentId,
      input: { projectId: pr.projectId as ProjectId, repository: pr.repository, number: pr.number },
    }),
  );
  return (linked.data?.threads ?? []).filter((thread) => thread.archivedAt === null);
}

function PullRequestRow(props: {
  row: Extract<MyWorkRow, { kind: "pull-request" }>;
  context: CardContext;
}) {
  const { row, context } = props;
  const { pr } = row;
  const gt = useGT();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(context.threadRef);
  const threads = usePullRequestThreads(context, pr);
  const threadIds = new Set<string>(threads.map((linked) => linked.id));
  const working = useQuietThreadShells().find(
    (shell) =>
      shell.environmentId === context.environmentId &&
      threadIds.has(shell.id) &&
      isThreadWorking(shell),
  );
  const thread = working ?? threads[0] ?? null;
  const handoffs = usePullRequestHandoffs({
    environmentId: context.environmentId,
    detail: context.project
      ? {
          projectId: pr.projectId as ProjectId,
          workspaceRoot: context.project.workspaceRoot,
          url: pr.url,
        }
      : null,
  });
  const openThread = () =>
    thread
      ? navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: context.environmentId, threadId: thread.id },
        })
      : undefined;
  const fix = async () => {
    const prompt = fillPrompt(context.config.prompts.fix, {
      number: pr.number,
      reason: fixReasonText(row.reason),
    });
    if (thread) {
      await openThread();
      writeHandoffToComposer(
        { environmentId: context.environmentId, threadId: thread.id },
        { prompt },
      );
      toastManager.add({
        type: "success",
        title: gt`The fix is in the thread's composer`,
        description: gt`Read it over, then send.`,
      });
      return;
    }
    await handoffs.startHandoff("my-work-fix", { prompt }, "worktree");
  };
  const reasonLabel =
    row.reason === "conflicting"
      ? gt`Conflicts with its base`
      : row.reason === "checks-failing"
        ? gt`Checks failing`
        : row.reason === "changes-requested"
          ? gt`Changes requested`
          : null;
  const stateLabel =
    row.state === "draft" ? gt`draft` : row.state === "in-review" ? gt`in review` : gt`approved`;
  const ready = row.state === "ready-to-merge";
  const ticket = row.tickets[0];
  // A draft is still being worked on, so its problem is noted, not raised.
  const raised = row.reason !== null && !pr.isDraft;
  return (
    <RowFrame
      tone={ready ? "success" : raised ? "destructive" : "muted"}
      isNew={isNewSince(pr.updatedAt, context.lastLookedAt)}
      onOpen={(event) => {
        // Merging happens on the pull request, so a ready one opens there.
        if (thread && !ready) void openThread();
        else openPrLink(event, pr.url);
      }}
      title={ticket?.title ?? pr.title}
      meta={
        <>
          {ticket ? (
            <>
              <span>{ticket.key}</span>
              <ChainLink />
            </>
          ) : null}
          <span className="rounded bg-muted px-1">
            #{pr.number} {stateLabel}
          </span>
          {thread ? (
            <>
              <ChainLink />
              <span className={cn("rounded bg-muted px-1", working && "text-info-foreground")}>
                {working ? gt`agent working` : gt`thread`}
              </span>
            </>
          ) : null}
          {ready ? (
            <>
              <Dot />
              <span className="text-success-foreground">{gt`Ready to merge`}</span>
            </>
          ) : null}
          {reasonLabel ? (
            <>
              <Dot />
              <span
                className={raised ? "text-destructive-foreground" : "text-warning-foreground/80"}
              >
                {reasonLabel}
              </span>
            </>
          ) : null}
          <Dot />
          <span>{formatAge(pr.updatedAt, context.nowMs)}</span>
        </>
      }
      actions={
        <>
          {row.reason && !working && context.project !== null ? (
            <ActionButton
              primary={raised}
              disabled={handoffs.handoff !== null}
              onClick={() => void fix()}
            >
              <PlayIcon className="size-2.5" aria-hidden />
              {gt`Fix with agent`}
            </ActionButton>
          ) : null}
          {thread ? (
            <ActionButton onClick={() => void openThread()}>{gt`Open thread`}</ActionButton>
          ) : null}
        </>
      }
    />
  );
}

const ChainLink = () => <span className="opacity-50">→</span>;

const REVIEW_KINDS: ReadonlyArray<ReviewKind> = ["combined", "review", "swarm", "recheck"];

function ReviewRow(props: { row: Extract<MyWorkRow, { kind: "review" }>; context: CardContext }) {
  const { row, context } = props;
  const { pr } = row;
  const gt = useGT();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(context.threadRef);
  const reviewThread = useMyWorkStore(
    (state) => state.reviewThreadsByUrl[reviewThreadKey("review", pr.url)] ?? null,
  );
  const swarmThread = useMyWorkStore(
    (state) => state.reviewThreadsByUrl[reviewThreadKey("swarm", pr.url)] ?? null,
  );
  const combinedThread = useMyWorkStore(
    (state) => state.reviewThreadsByUrl[reviewThreadKey("combined", pr.url)] ?? null,
  );
  const recheckThread = useMyWorkStore(
    (state) => state.reviewThreadsByUrl[reviewThreadKey("recheck", pr.url)] ?? null,
  );
  const remembered = {
    review: reviewThread,
    swarm: swarmThread,
    combined: combinedThread,
    recheck: recheckThread,
  };
  const { prompts } = context.config;
  const combinedPrompt = prompts.combined;
  const [starting, setStarting] = useState<ReviewKind | null>(null);
  const start = async (kind: ReviewKind) => {
    if (starting !== null) return;
    const template = prompts[kind];
    if (template === undefined) return;
    setStarting(kind);
    const started = await context
      .launchAndSend(fillPrompt(template, { number: pr.number }))
      .finally(() => setStarting(null));
    if (started === null) return;
    useMyWorkStore.getState().rememberReviewThread(pr.url, {
      environmentId: context.environmentId,
      threadId: started.threadId,
      draftId: started.draftId ?? "",
      kind,
      startedAt: new Date().toISOString(),
    });
  };
  const openReview = (
    thread: MyWorkReviewThread,
    status: ReviewStatus,
    event: MouseEvent<HTMLElement>,
  ) => {
    if (status === "gone") {
      openPrLink(event, pr.url);
      return;
    }
    if (status === "drafted" && thread.draftId !== "") {
      void navigate({ to: "/draft/$draftId", params: { draftId: thread.draftId } });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.threadId },
    });
  };
  const latest =
    Object.values(remembered)
      .filter((thread): thread is MyWorkReviewThread => thread !== null)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null;
  const latestStatus = useReviewStatus(latest, context.nowMs);
  const reviewStatus = useReviewStatus(remembered.review, context.nowMs);
  const combinedStatus = useReviewStatus(remembered.combined, context.nowMs);
  const recheckStatus = useReviewStatus(remembered.recheck, context.nowMs);
  const viewerReview = context.viewerReviews.get(pr.url);
  const canRecheck = prompts.recheck !== undefined && (viewerReview?.openedThreads ?? 0) > 0;
  const recheckFirst =
    canRecheck &&
    viewerReview?.newCommitsSince === true &&
    (remembered.recheck === null || recheckStatus === "gone");
  const author = pr.authorName ?? pr.authorLogin;
  const ticket = row.tickets[0];
  return (
    <RowFrame
      tone="info"
      isNew={isNewSince(pr.updatedAt, context.lastLookedAt)}
      onOpen={(event) =>
        latest ? openReview(latest, latestStatus, event) : openPrLink(event, pr.url)
      }
      title={pr.title}
      meta={
        <>
          {ticket ? (
            <>
              <span>{ticket.key}</span>
              <ChainLink />
            </>
          ) : null}
          <span>#{pr.number}</span>
          {author ? (
            <>
              <Dot />
              <span
                aria-label={author}
                className="inline-flex size-4 items-center justify-center rounded-full bg-muted text-foreground/80"
              >
                {initials(author)}
              </span>
            </>
          ) : null}
          <Dot />
          <span>{formatAge(pr.updatedAt, context.nowMs)}</span>
          {row.requested ? (
            <>
              <Dot />
              <span className="text-info-foreground">{gt`requested`}</span>
            </>
          ) : null}
          {row.newCommitsSinceReview ? (
            <>
              <Dot />
              <span>{gt`new commits since your review`}</span>
            </>
          ) : null}
        </>
      }
      extra={
        REVIEW_KINDS.some((kind) => remembered[kind] !== null) ? (
          <div className="mt-1 flex flex-col gap-0.5 ps-0.5">
            {REVIEW_KINDS.map((kind) => {
              const thread = remembered[kind];
              return thread ? (
                <ReviewRunLine
                  key={kind}
                  kind={kind}
                  pr={pr}
                  thread={thread}
                  context={context}
                  onOpen={openReview}
                />
              ) : null;
            })}
          </div>
        ) : null
      }
      actions={
        context.project !== null ? (
          <>
            {canRecheck ? (
              <ActionButton
                primary={recheckFirst}
                disabled={starting !== null}
                onClick={() => void start("recheck")}
              >
                <ListChecksIcon className="size-2.5" aria-hidden />
                {starting === "recheck" ? gt`Starting…` : gt`Check fixes`}
              </ActionButton>
            ) : null}
            {combinedPrompt !== undefined ? (
              <ActionButton
                primary={
                  !recheckFirst && (remembered.combined === null || combinedStatus === "gone")
                }
                disabled={starting !== null}
                onClick={() => void start("combined")}
              >
                <PlayIcon className="size-2.5" aria-hidden />
                {starting === "combined" ? gt`Starting…` : gt`Review`}
              </ActionButton>
            ) : (
              <>
                <ActionButton
                  primary={!recheckFirst && (remembered.review === null || reviewStatus === "gone")}
                  disabled={starting !== null}
                  onClick={() => void start("review")}
                >
                  <PlayIcon className="size-2.5" aria-hidden />
                  {starting === "review" ? gt`Starting…` : gt`Review`}
                </ActionButton>
                <ActionButton disabled={starting !== null} onClick={() => void start("swarm")}>
                  <UsersIcon className="size-2.5" aria-hidden />
                  {starting === "swarm" ? gt`Starting…` : gt`Gemini swarm`}
                </ActionButton>
              </>
            )}
          </>
        ) : null
      }
    />
  );
}

type ReviewStatus = ReviewRunStatus;

function ReviewRunLine(props: {
  kind: ReviewKind;
  pr: MyWorkPullRequest;
  thread: MyWorkReviewThread;
  context: CardContext;
  onOpen: (
    thread: MyWorkReviewThread,
    status: ReviewStatus,
    event: MouseEvent<HTMLElement>,
  ) => void;
}) {
  const { kind, pr, thread, context } = props;
  const gt = useGT();
  const status = useReviewStatus(thread, context.nowMs);
  const resultTemplate = context.config.reviewResultFile;
  const resultQuery = useEnvironmentQuery(
    resultTemplate
      ? projectEnvironment.readFile({
          environmentId: context.environmentId,
          input: {
            cwd: "/",
            relativePath: reviewResultPath(resultTemplate, pr.number, kind),
            allowMissing: true,
          },
        })
      : null,
  );
  const refreshResult = resultQuery.refresh;
  const rereadResult = useEffectEvent((_refreshKey: number, _status: ReviewStatus) => {
    if (resultTemplate) refreshResult();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the result file the review thread writes when the card refreshes or the run finishes
  useEffect(() => {
    rereadResult(context.refreshKey, status);
  }, [context.refreshKey, status]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the result file another thread writes while that review runs
  useEffect(() => {
    if (!resultTemplate || status !== "running") return;
    const timer = window.setInterval(refreshResult, REVIEW_RESULT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [status, refreshResult, resultTemplate]);
  const file = resultQuery.data;
  const parsed = file && file.exists !== false ? parseReviewResult(file.contents) : null;
  const result = resultBelongsToRun(parsed, thread.startedAt) ? parsed : null;
  const labels: Record<ReviewKind, string> = {
    combined: gt`Review`,
    review: gt`Claude`,
    swarm: gt`Swarm`,
    recheck: gt`Fixes`,
  };
  const label = labels[kind];
  const resultText = (count: number) => {
    if (kind === "recheck") return count === 0 ? gt`all fixed` : gt`${{ count }} still open`;
    return count === 1 ? gt`1 finding` : gt`${{ count }} findings`;
  };
  const state =
    result !== null
      ? resultText(result.findings)
      : status === "running"
        ? gt`running`
        : status === "done"
          ? gt`done`
          : status === "gone"
            ? gt`thread removed`
            : gt`drafted`;
  const age = result?.finishedAt ?? thread.startedAt;
  return (
    <button
      type="button"
      onClick={(event) => props.onOpen(thread, status, event)}
      className="flex items-center gap-1.5 self-start rounded px-1 text-2xs text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground"
    >
      <span className="text-foreground/80">{label}:</span>
      <span className={cn(result !== null && result.findings > 0 && "text-info-foreground")}>
        {state}
      </span>
      <Dot />
      <span>{formatAge(age, context.nowMs)}</span>
    </button>
  );
}

function useReviewStatus(remembered: MyWorkReviewThread | null, nowMs: number): ReviewStatus {
  const shell = useThreadShell(
    remembered
      ? {
          environmentId: remembered.environmentId as EnvironmentId,
          threadId: remembered.threadId as ThreadId,
        }
      : null,
  );
  const shellsBootstrapped = useAllEnvironmentShellsBootstrapped();
  const draftId = remembered?.draftId ?? "";
  const draftExists = useComposerDraftStore((state) =>
    draftId === "" ? false : state.getDraftSession(draftId as DraftId) !== null,
  );
  if (remembered === null) return "drafted";
  return resolveReviewRunStatus({
    thread:
      shell === null
        ? null
        : {
            hasRun: shell.latestRun !== null,
            runCompleted: shell.latestRun !== null && shell.latestRun.completedAt !== null,
          },
    startedDirectly: remembered.draftId === "",
    draftExists,
    shellsBootstrapped,
    startedAtMs: Date.parse(remembered.startedAt),
    nowMs,
  });
}

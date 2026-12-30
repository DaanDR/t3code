import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolvePromptLinkModelSelection } from "@t3tools/client-runtime/prompt-links";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import { resolveDefaultWorktreeBaseBranch } from "@t3tools/client-runtime/state/vcs";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn, newMessageId, newThreadId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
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
import { useAtomCommand } from "../../state/use-atom-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  canRecheckFixes,
  deriveMyWorkSections,
  formatAge,
  formatSprintEnd,
  isSprintStale,
  MY_WORK_CONFIG_PATH,
  MY_WORK_QUEUE_LIMIT,
  parseMyWorkConfig,
  parseSprintFile,
  partitionReviewedRows,
  promptTitle,
  queueMyWork,
  resolveReviewMove,
  sharedTicketKeys,
  SPRINT_SYNC_TIMEOUT_MS,
  sprintSyncLanded,
  type MyWorkConfig,
  type MyWorkPullRequest,
} from "./myWork.logic";
import { useMyWorkStore } from "./myWorkStore";
import { MyWorkFold, MyWorkRowList, type CardContext } from "./ThreadDetailsMyWorkRows";
import {
  useOpenThreads,
  usePullRequestThreads,
  useStartedReviews,
  useViewerReviews,
} from "./useMyWorkSignals";

const SPRINT_REFRESH_MS = 5 * 60_000;
const SPRINT_SYNC_POLL_MS = 4_000;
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
  // The host answers this filter with its own verdict, which the rows' review decision can miss.
  const approvedQuery = useEnvironmentQuery(
    project
      ? pullRequestEnvironment.list({
          environmentId,
          input: {
            state: "open",
            involvement: "authored",
            projectId: project.id,
            filters: { review: "approved" },
          },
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

  const resolveModel: CardContext["resolveModel"] = () =>
    resolvePromptLinkModelSelection(readEnvironmentProviders(environmentId) ?? [], {
      provider: config.model.provider.toLowerCase(),
      model: config.model.model,
    })?.selection ?? null;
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
    const modelSelection = resolveModel();
    if (modelSelection !== null) {
      store.setModelSelection(opened.draftId, modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    const placed = store.getComposerDraft(opened.draftId)?.prompt === prompt;
    toastManager.add({
      type: placed && modelSelection !== null ? "success" : "warning",
      title: placed ? gt`The prompt is in the composer` : gt`This draft already had text`,
      description: [
        placed
          ? gt`Read it over, then send.`
          : gt`Your text was kept, so the prompt was not added.`,
        modelSelection === null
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
    const modelSelection = resolveModel();
    const baseBranch = resolveDefaultWorktreeBaseBranch(refsQuery.data?.refs ?? []);
    // Without the pinned model or a base branch the composer has to settle them, so it opens.
    if (modelSelection === null || baseBranch === null) {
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
        modelSelection,
        titleSeed: title,
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "auto",
        bootstrap: {
          createThread: {
            projectId: project.id,
            title,
            modelSelection,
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
  const authored = (authoredQuery.data?.entries ?? []).map(toMyWorkPullRequest);
  const openThreads = useOpenThreads(environmentId, authored, refreshKey);
  const sections = deriveMyWorkSections({
    config,
    sprint: sprintFile,
    authored,
    hostApprovedUrls: approvedQuery.data
      ? new Set(approvedQuery.data.entries.map((entry) => entry.url))
      : null,
    openThreads,
    reviewing: (reviewingQuery.data?.entries ?? []).map(toMyWorkPullRequest),
    team: (teamQuery.data?.entries ?? []).map(toMyWorkPullRequest),
    viewerLogin,
    reviewedUrls,
  });
  const viewerReviews = useViewerReviews(environmentId, viewerLogin, sections.toReview, refreshKey);
  const startedReviews = useStartedReviews({
    environmentId,
    rows: sections.toReview,
    resultFile: config.reviewResultFile,
    refreshKey,
    nowMs,
  });
  const authoredRows = [...sections.needsYou, ...sections.waiting];
  const pullRequestThreads = usePullRequestThreads(environmentId, authoredRows);
  const reviewMoves = new Map(
    sections.toReview.flatMap((row) => {
      if (row.kind !== "review") return [];
      const { url } = row.pr;
      const review = viewerReviews.get(url) ?? null;
      const run = startedReviews.get(url)?.find(({ status }) => status !== "gone") ?? null;
      const canRecheck = canRecheckFixes(config, review);
      return [[url, resolveReviewMove({ run, review, canRecheck })] as const];
    }),
  );
  const queue = queueMyWork({
    sections,
    ...partitionReviewedRows(sections.toReview, viewerReviews),
    reviewMoves,
    workingUrls: new Set(
      [...pullRequestThreads].flatMap(([url, thread]) => (thread.working ? [url] : [])),
    ),
  });
  const stale = isSprintStale(sprintFile, nowMs, config.staleAfterMinutes);
  const context: CardContext = {
    config,
    environmentId,
    project,
    nowMs,
    threadRef: props.threadRef,
    resolveModel,
    launch,
    launchAndSend,
    sharedTickets: sharedTicketKeys(authoredRows),
    viewerReviews,
    startedReviews,
    reviewMoves,
    pullRequestThreads,
  };
  const refreshAll = () => {
    sprintQuery.refresh();
    authoredQuery.refresh();
    approvedQuery.refresh();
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
    approvedQuery.refresh();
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

  const sprintEnd = formatSprintEnd(sprintFile?.sprint.endDate);
  const sprintAge = sprintFile ? formatAge(sprintFile.generatedAt, nowMs) : null;
  const syncLabel = canSync ? gt`Sync the sprint list now` : gt`Refresh my work`;
  const shown = queue.yours.slice(0, MY_WORK_QUEUE_LIMIT);
  const folded = queue.yours.slice(MY_WORK_QUEUE_LIMIT);
  const loaded =
    sprintFile !== null &&
    authoredQuery.data !== null &&
    reviewingQuery.data !== null &&
    teamQuery.data !== null;

  return (
    <div data-thread-details-my-work className="flex flex-col gap-0.5 px-1 pb-1 text-xs">
      <div className="flex items-baseline justify-between gap-2 px-1.5 pt-1 pb-0.5">
        <span className="text-2xs font-medium text-muted-foreground">{gt`My work`}</span>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={canSync ? () => void syncSprint() : refreshAll}
              disabled={syncing}
              aria-label={syncLabel}
              className={cn(
                "flex items-center gap-1 rounded-md px-1 text-2xs tabular-nums hover:text-foreground",
                stale ? "text-warning-foreground" : "text-muted-foreground/70",
              )}
            />
          }
          label={
            <span className="flex flex-col">
              {sprintFile ? (
                <span>
                  {sprintEnd
                    ? gt`${{ sprint: sprintFile.sprint.name }} · ends ${{ end: sprintEnd }}`
                    : sprintFile.sprint.name}
                </span>
              ) : null}
              <span>{syncLabel}</span>
            </span>
          }
        >
          {syncing ? gt`syncing…` : (sprintAge ?? gt`no sprint list`)}
          <RefreshCwIcon className={cn("size-2.5", syncing && "animate-spin")} aria-hidden />
        </SharedTooltipTrigger>
      </div>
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

      <MyWorkRowList rows={shown} context={context} leads />
      {shown.length === 0 && loaded ? (
        <div className="px-1.5 py-1 text-muted-foreground">{gt`Nothing needs you right now.`}</div>
      ) : null}
      <MyWorkFold label={gt`${{ count: folded.length }} more`} rows={folded} context={context} />
      <MyWorkRowList rows={queue.agents} context={context} />
      <MyWorkFold
        label={gt`${{ count: queue.waiting.length }} waiting`}
        rows={queue.waiting}
        context={context}
      />
    </div>
  );
}

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { ListTodoIcon } from "lucide-react";
import type { ComponentProps } from "react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import GitActionsControl from "../GitActionsControl";
import { resolveDisplayedThreadPr } from "../ThreadStatusIndicators";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./threadDetailsPanelStyles";
import { currentTask, showsThreadChanges } from "./threadWork.logic";

/** What the open thread made and what it still needs from the user. Empty when there is nothing. */
export function ThreadDetailsThreadWork({
  threadRef,
  project,
  composerTarget,
  taskList,
  gitCwd,
  ...git
}: {
  threadRef: ScopedThreadRef;
  project: EnvironmentProject | null;
  composerTarget: ComposerThreadTarget;
  taskList: TaskListPlan | null;
  /** Null where the thread's folder is no repository. */
  gitCwd: string | null;
} & Pick<
  ComponentProps<typeof GitActionsControl>,
  "name" | "workspaceMutationId" | "draftId" | "onOpenChanges"
>) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef);
  const status = useEnvironmentQuery(
    gitCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd: gitCwd },
        }),
  );
  const links = thread?.pullRequests ?? [];
  const branchPr = resolveDisplayedThreadPr({
    threadBranch: thread?.branch ?? null,
    gitStatus: status.data,
    pullRequests: links,
  });
  const task = taskList === null ? null : currentTask(taskList);
  return (
    <>
      {task !== null ? (
        <div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS)}>
          <ListTodoIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <SharedTooltipTrigger
            render={<span className="min-w-0 flex-1 truncate" />}
            label={task.text}
            className="max-w-96 break-words"
          >
            {task.text}
          </SharedTooltipTrigger>
          <span
            role="img"
            aria-label={gt`${{ done: task.done }} of ${{ total: task.total }} tasks done`}
            className="text-2xs text-muted-foreground tabular-nums"
          >
            {task.done}/{task.total}
          </span>
        </div>
      ) : null}
      <ThreadDetailsThreadPrRows
        threadRef={threadRef}
        project={project}
        branchPr={branchPr}
        branchSourceControlProvider={status.data?.sourceControlProvider}
        onActed={status.refresh}
        composerTarget={composerTarget}
        reviewGated
      />
      <ThreadDetailsThreadIssueRows threadRef={threadRef} />
      {gitCwd !== null && showsThreadChanges(links, branchPr) ? (
        <GitActionsControl
          {...git}
          gitCwd={gitCwd}
          activeThreadRef={threadRef}
          showActions={false}
          hideEmptyChanges
        />
      ) : null}
    </>
  );
}

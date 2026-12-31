import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { BriefcaseIcon, ChevronDownIcon, HouseIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { animateSidebarLayoutChanges, sidebarMarkerId } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  CollapsedSides,
  parsePrivateProjects,
  privateProjectKeysOf,
  SIDEBAR_SIDES_CONFIG_PATH,
  SidebarThreadSides,
  type SidebarSide,
  type SidebarSides,
  toggleSide,
  withThreadSide,
} from "./sidebarSides.logic";
import { HiddenThreadsStatus } from "./SidebarThreadGroup";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

const THREAD_SIDES_KEY = "t3code:sidebar-thread-sides";
const NO_THREAD_SIDES: SidebarThreadSides = {};
const COLLAPSED_SIDES_KEY = "t3code:sidebar:collapsed-sides";
const NO_COLLAPSED_SIDES: readonly SidebarSide[] = [];

/** Null without the local config, which leaves the list as it was. */
export function useSidebarSides(enabled: boolean): {
  readonly sides: SidebarSides | null;
  readonly setThreadSide: (thread: EnvironmentThreadShell, side: SidebarSide) => void;
  readonly collapsedSides: readonly SidebarSide[];
  readonly toggleSideCollapsed: (side: SidebarSide) => void;
} {
  const environmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const [threadSides, setThreadSides] = useLocalStorage(
    THREAD_SIDES_KEY,
    NO_THREAD_SIDES,
    SidebarThreadSides,
  );
  const [collapsedSides, setCollapsedSides] = useLocalStorage(
    COLLAPSED_SIDES_KEY,
    NO_COLLAPSED_SIDES,
    CollapsedSides,
  );
  const { data: file } = useEnvironmentQuery(
    enabled && environmentId !== null
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: "/", relativePath: SIDEBAR_SIDES_CONFIG_PATH, allowMissing: true },
        })
      : null,
  );
  const privateProjects =
    enabled && file && file.exists !== false ? parsePrivateProjects(file.contents) : null;
  const privateProjectKeys = privateProjects && privateProjectKeysOf(projects, privateProjects);
  return {
    sides: privateProjectKeys && { privateProjectKeys, threadSides },
    // Without headings nothing could open a collapsed side again.
    collapsedSides: privateProjectKeys ? collapsedSides : NO_COLLAPSED_SIDES,
    toggleSideCollapsed: (side) => setCollapsedSides((current) => toggleSide(current, side)),
    setThreadSide: (thread, side) => {
      if (privateProjectKeys)
        setThreadSides((current) =>
          withThreadSide({ privateProjectKeys, threadSides: current }, thread, side),
        );
    },
  };
}

interface SideHeadingProps {
  /** Every thread of the side, also while it is collapsed. */
  threads: readonly EnvironmentThreadShell[];
  collapsed: boolean;
  onToggle: () => void;
  onNewThread: (() => void) | undefined;
}

function SideHeading(
  props: SideHeadingProps & {
    side: SidebarSide;
    icon: ReactNode;
    label: string;
    newThreadLabel: string;
    isDropTarget?: boolean;
  },
) {
  return (
    <div
      className={cn(
        "flex h-8 items-center text-xs font-medium",
        props.onNewThread && "pr-1",
        props.isDropTarget ? "text-primary" : "text-sidebar-foreground",
      )}
    >
      <div role="heading" aria-level={2} className="h-full min-w-0 flex-1">
        <button
          type="button"
          data-sidebar-row={`side:${props.side}`}
          aria-expanded={!props.collapsed}
          onClick={props.onToggle}
          className="flex size-full cursor-pointer items-center gap-2 rounded-md ps-1.5 pe-2 outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 text-icon-muted", props.collapsed && "-rotate-90")}
          />
          {props.icon}
          <span className="shrink-0">{props.label}</span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
          {props.collapsed ? (
            <span className="flex min-w-3 shrink-0 justify-center font-normal text-secondary-label tabular-nums">
              <HiddenThreadsStatus threads={props.threads} setAside={false}>
                {props.threads.length}
              </HiddenThreadsStatus>
            </span>
          ) : null}
        </button>
      </div>
      {props.onNewThread ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={props.newThreadLabel}
              onClick={props.onNewThread}
            />
          }
          label={props.newThreadLabel}
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}

export function SidebarWorkHeading(props: SideHeadingProps) {
  const gt = useGT();
  return (
    <li className="list-none" data-testid="sidebar-work-heading">
      <SideHeading
        {...props}
        side="work"
        icon={
          <BriefcaseIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        }
        label={gt({ context: "sidebar section" })`Work`}
        newThreadLabel={gt`New work thread`}
      />
    </li>
  );
}

function SideMarker(props: {
  marker: "private-band" | "private-end";
  className: string;
  children?: ReactNode;
}) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-testid={`sidebar-${props.marker}`}
      className={cn("list-none", props.className)}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {props.children}
    </li>
  );
}

export function SidebarPrivateHeading(props: SideHeadingProps & { isDropTarget: boolean }) {
  const gt = useGT();
  return (
    <SideMarker marker="private-band" className="pt-3">
      <SideHeading
        {...props}
        side="private"
        icon={<HouseIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />}
        label={gt({ context: "sidebar section" })`Private`}
        newThreadLabel={gt`New private thread`}
      />
    </SideMarker>
  );
}

/** The row a drag is over while it points at Private, which spans many rows or none. */
export function SidebarPrivateEnd() {
  return <SideMarker marker="private-end" className="h-0" />;
}

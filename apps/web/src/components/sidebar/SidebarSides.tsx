import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { BriefcaseIcon, HouseIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { animateSidebarLayoutChanges, sidebarMarkerId } from "../Sidebar.logic";
import {
  parsePrivateProjects,
  privateProjectKeysOf,
  SIDEBAR_SIDES_CONFIG_PATH,
  SidebarThreadSides,
  type SidebarSide,
  type SidebarSides,
  withThreadSide,
} from "./sidebarSides.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

const THREAD_SIDES_KEY = "t3code:sidebar-thread-sides";
const NO_THREAD_SIDES: SidebarThreadSides = {};

/** Null without the local config, which leaves the list as it was. */
export function useSidebarSides(enabled: boolean): {
  readonly sides: SidebarSides | null;
  readonly setThreadSide: (thread: EnvironmentThreadShell, side: SidebarSide) => void;
} {
  const environmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const [threadSides, setThreadSides] = useLocalStorage(
    THREAD_SIDES_KEY,
    NO_THREAD_SIDES,
    SidebarThreadSides,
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
    setThreadSide: (thread, side) => {
      if (privateProjectKeys)
        setThreadSides((current) =>
          withThreadSide({ privateProjectKeys, threadSides: current }, thread, side),
        );
    },
  };
}

function SideHeading(props: { icon: ReactNode; label: string; isDropTarget?: boolean }) {
  return (
    <div
      role="heading"
      aria-level={2}
      className={cn(
        "flex h-8 items-center gap-2 px-2.5 text-xs font-medium",
        props.isDropTarget ? "text-primary" : "text-sidebar-foreground",
      )}
    >
      {props.icon}
      <span className="shrink-0">{props.label}</span>
      <span
        aria-hidden
        className={cn(
          "h-px flex-1",
          props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
        )}
      />
    </div>
  );
}

export function SidebarWorkHeading() {
  const gt = useGT();
  return (
    <li className="list-none" data-testid="sidebar-work-heading">
      <SideHeading
        icon={
          <BriefcaseIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        }
        label={gt({ context: "sidebar section" })`Work`}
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

export function SidebarPrivateHeading(props: { isDropTarget: boolean }) {
  const gt = useGT();
  return (
    <SideMarker marker="private-band" className="pt-3">
      <SideHeading
        icon={<HouseIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />}
        label={gt({ context: "sidebar section" })`Private`}
        isDropTarget={props.isDropTarget}
      />
    </SideMarker>
  );
}

/** The row a drag is over while it points at Private, which spans many rows or none. */
export function SidebarPrivateEnd() {
  return <SideMarker marker="private-end" className="h-0" />;
}

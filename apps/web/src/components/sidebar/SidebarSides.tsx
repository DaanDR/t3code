import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { BriefcaseIcon, HouseIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { animateSidebarLayoutChanges } from "../Sidebar.logic";
import {
  parsePrivateProjects,
  PRIVATE_BAND_ID,
  privateProjectKeysOf,
  SIDEBAR_SIDES_CONFIG_PATH,
} from "./sidebarSides.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

const NO_PROJECT_KEYS: ReadonlySet<string> = new Set();

/** Empty until the local config names private projects, which leaves the list as it was. */
export function usePrivateProjectKeys(enabled: boolean): ReadonlySet<string> {
  const environmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const { data: file } = useEnvironmentQuery(
    enabled && environmentId !== null
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: "/", relativePath: SIDEBAR_SIDES_CONFIG_PATH, allowMissing: true },
        })
      : null,
  );
  return enabled && file && file.exists !== false
    ? privateProjectKeysOf(projects, parsePrivateProjects(file.contents))
    : NO_PROJECT_KEYS;
}

function SideHeading(props: { icon: ReactNode; label: string }) {
  return (
    <div
      role="heading"
      aria-level={2}
      className="flex h-8 items-center gap-2 px-2.5 text-xs font-medium text-sidebar-foreground"
    >
      {props.icon}
      <span className="shrink-0">{props.label}</span>
      <span aria-hidden className="h-px flex-1 bg-sidebar-foreground/25" />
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

/** One row to the drag layout, so a drag above it moves the private threads as a block. */
export function SidebarPrivateBand(props: { children: ReactNode }) {
  const gt = useGT();
  const { setNodeRef, transform, transition } = useSortable({
    id: PRIVATE_BAND_ID,
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-testid="sidebar-private-band"
      className="list-none pt-3"
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <SideHeading
        icon={<HouseIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />}
        label={gt({ context: "sidebar section" })`Private`}
      />
      <ul role="presentation" className="flex flex-col gap-px">
        {props.children}
      </ul>
    </li>
  );
}

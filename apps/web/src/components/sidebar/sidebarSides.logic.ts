import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sidebarMarkerId, type SidebarListItem } from "../Sidebar.logic";

// Which projects are private is personal, so it comes from this local file and never from code.
export const SIDEBAR_SIDES_CONFIG_PATH = "~/.t3-frontend/sidebar.json";

const decodeSidebarSidesConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ privateProjects: Schema.Array(Schema.String) })),
);

/** Private project names, lowercased. Empty when the file is missing or malformed. */
export function parsePrivateProjects(contents: string): ReadonlySet<string> {
  const config = Option.getOrNull(decodeSidebarSidesConfig(contents));
  return new Set(config?.privateProjects.map((name) => name.trim().toLowerCase()) ?? []);
}

export function privateProjectKeysOf(
  projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id" | "title">>,
  privateProjects: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    projects
      .filter((project) => privateProjects.has(project.title.trim().toLowerCase()))
      .map((project) => `${project.environmentId}:${project.id}`),
  );
}

interface SidebarLists {
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly draggableThreadKeys: ReadonlySet<string>;
}

/**
 * Takes private threads out of Pinned and Active into lists of their own. A group that mixes both
 * sides stays whole under Work, since a section lists each group once. Private rows keep their
 * order but do not drag: their neighbors in the list belong to the other side.
 */
export function splitPrivateThreads<T extends SidebarLists>(
  lists: T,
  privateProjectKeys: ReadonlySet<string>,
) {
  const isPrivate = (thread: EnvironmentThreadShell) =>
    privateProjectKeys.has(`${thread.environmentId}:${thread.projectId}`);
  const split = (threads: readonly EnvironmentThreadShell[]) => {
    if (!threads.some(isPrivate)) return { work: threads, private: [] };
    const groups = threadGroups(threads);
    const listsPrivate = (thread: EnvironmentThreadShell) =>
      ((thread.group && groups.get(thread.group.id)) || [thread]).every(isPrivate);
    return {
      work: threads.filter((thread) => !listsPrivate(thread)),
      private: threads.filter(listsPrivate),
    };
  };
  const pinned = split(lists.pinnedThreads);
  const active = split(lists.activeThreads);
  const fixed = new Set(
    [...pinned.private, ...active.private].map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  );
  return {
    ...lists,
    pinnedThreads: pinned.work,
    activeThreads: active.work,
    privatePinnedThreads: pinned.private,
    privateActiveThreads: active.private,
    draggableThreadKeys:
      fixed.size === 0
        ? lists.draggableThreadKeys
        : new Set([...lists.draggableThreadKeys].filter((key) => !fixed.has(key))),
  };
}

/** The private rows follow the private marker up to the next marker. Drags see the rest only. */
export function splitPrivateListItems(items: readonly SidebarListItem[]): {
  readonly sidebarListItems: readonly SidebarListItem[];
  readonly privateListItems: readonly SidebarListItem[];
} {
  const band = items.findIndex((item) => item.kind === "marker" && item.marker === "private-band");
  if (band < 0) return { sidebarListItems: items, privateListItems: [] };
  let end = band + 1;
  while (end < items.length && items[end]!.kind !== "marker") end += 1;
  return {
    sidebarListItems: [...items.slice(0, band + 1), ...items.slice(end)],
    privateListItems: items.slice(band + 1, end),
  };
}

export const PRIVATE_BAND_ID = sidebarMarkerId("private-band");

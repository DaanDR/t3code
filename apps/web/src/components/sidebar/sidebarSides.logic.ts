import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sidebarMarkerId } from "../Sidebar.logic";

// Which projects are private is personal, so it comes from this local file and never from code.
export const SIDEBAR_SIDES_CONFIG_PATH = "~/.t3-frontend/sidebar.json";
export const PRIVATE_END_ID = sidebarMarkerId("private-end");

const decodeSidebarSidesConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ privateProjects: Schema.Array(Schema.String) })),
);

/** Private project names, lowercased. Null when the file is malformed. */
export function parsePrivateProjects(contents: string): ReadonlySet<string> | null {
  const config = Option.getOrNull(decodeSidebarSidesConfig(contents));
  return config && new Set(config.privateProjects.map((name) => name.trim().toLowerCase()));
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

/** The threads someone dragged to the other side, by thread key. Their project decides the rest. */
export const SidebarThreadSides = Schema.Record(
  Schema.String,
  Schema.Literals(["work", "private"]),
);
export type SidebarThreadSides = typeof SidebarThreadSides.Type;
export type SidebarSide = SidebarThreadSides[string];

export interface SidebarSides {
  readonly privateProjectKeys: ReadonlySet<string>;
  readonly threadSides: SidebarThreadSides;
}

type SidedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">;

const threadKeyOf = (thread: SidedThread) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const projectSideOf = (thread: SidedThread, sides: SidebarSides): SidebarSide =>
  sides.privateProjectKeys.has(`${thread.environmentId}:${thread.projectId}`) ? "private" : "work";

/** Stores a side only while it differs from the project's, so a thread dragged back follows it. */
export function withThreadSide(
  sides: SidebarSides,
  thread: SidedThread,
  side: SidebarSide,
): SidebarThreadSides {
  const { [threadKeyOf(thread)]: _previous, ...others } = sides.threadSides;
  return side === projectSideOf(thread, sides)
    ? others
    : { ...others, [threadKeyOf(thread)]: side };
}

interface SidebarLists {
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
}

/**
 * Takes private threads out of Pinned and Active into lists of their own. A group that mixes both
 * sides stays whole under Work, since a section lists each group once.
 */
export function splitPrivateThreads<T extends SidebarLists>(lists: T, sides: SidebarSides | null) {
  const isPrivate = (thread: EnvironmentThreadShell) =>
    sides !== null &&
    (sides.threadSides[threadKeyOf(thread)] ?? projectSideOf(thread, sides)) === "private";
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
  return {
    ...lists,
    pinnedThreads: pinned.work,
    activeThreads: active.work,
    privatePinnedThreads: pinned.private,
    privateActiveThreads: active.private,
  };
}

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

const projectSideOf = (
  thread: Pick<SidedThread, "environmentId" | "projectId">,
  sides: SidebarSides,
): SidebarSide =>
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

type SideProject = Pick<EnvironmentProject, "environmentId" | "id" | "archivedAt">;

/**
 * The project a new thread on `side` starts in: the viewed one, else the one last written to, else
 * the first. Only a project of that side counts, since the project decides where the thread lists.
 */
export function newThreadProjectOn<T extends SideProject>(
  side: SidebarSide,
  input: {
    readonly sides: SidebarSides;
    readonly projects: readonly T[];
    readonly threads: ReadonlyArray<
      Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "latestUserMessageAt">
    >;
    readonly viewed: Pick<EnvironmentThreadShell, "environmentId" | "projectId"> | null;
    readonly connectedEnvironmentIds: readonly EnvironmentId[];
  },
): T | null {
  const candidates = new Map(
    input.projects
      .filter(
        (project) =>
          project.archivedAt == null &&
          input.connectedEnvironmentIds.includes(project.environmentId) &&
          projectSideOf({ ...project, projectId: project.id }, input.sides) === side,
      )
      .map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">) =>
    candidates.get(`${thread.environmentId}:${thread.projectId}`);
  const viewed = input.viewed && projectOf(input.viewed);
  if (viewed) return viewed;
  let latest: { readonly at: number; readonly project: T } | null = null;
  for (const thread of input.threads) {
    const project = projectOf(thread);
    if (!project || thread.latestUserMessageAt === null) continue;
    const at = Date.parse(thread.latestUserMessageAt);
    if (latest === null || at > latest.at) latest = { at, project };
  }
  return latest?.project ?? candidates.values().next().value ?? null;
}

export const CollapsedSides = Schema.Array(Schema.Literals(["work", "private"]));

export const toggleSide = (
  collapsed: readonly SidebarSide[],
  side: SidebarSide,
): readonly SidebarSide[] =>
  collapsed.includes(side) ? collapsed.filter((other) => other !== side) : [...collapsed, side];

/** The rows a collapsed side leaves out: all but the open thread's, so it shows where you are. */
export function hiddenSideThreadKeys(
  threads: Readonly<Record<SidebarSide, readonly SidedThread[]>>,
  collapsed: readonly SidebarSide[],
  openThreadKey: string | null,
): ReadonlySet<string> {
  return new Set(
    collapsed
      .flatMap((side) => threads[side])
      .map(threadKeyOf)
      .filter((key) => key !== openThreadKey),
  );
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

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createSidebarSortingStrategy } from "../Sidebar.drag";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "../Sidebar.logic";
import {
  parsePrivateProjects,
  PRIVATE_BAND_ID,
  privateProjectKeysOf,
  splitPrivateListItems,
  splitPrivateThreads,
} from "./sidebarSides.logic";

const ENV = EnvironmentId.make("env");
const HOME = new Set(["env:home"]);

const shell = (id: string, project: string, group?: string) =>
  ({
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make(project),
    group: group === undefined ? null : { id: group, name: group },
  }) as unknown as EnvironmentThreadShell;

const lists = (
  pinnedThreads: readonly EnvironmentThreadShell[],
  activeThreads: readonly EnvironmentThreadShell[],
) => ({
  pinnedThreads,
  activeThreads,
  draggableThreadKeys: new Set([...pinnedThreads, ...activeThreads].map((t) => `env:${t.id}`)),
});

const ids = (threads: readonly EnvironmentThreadShell[]) => threads.map((thread) => thread.id);

describe("private projects", () => {
  it("matches project titles without case and reads a bad file as none", () => {
    const projects = [
      { environmentId: ENV, id: ProjectId.make("home"), title: "Home Stuff" },
      { environmentId: ENV, id: ProjectId.make("office"), title: "Office" },
    ];
    const keys = (contents: string) => [
      ...privateProjectKeysOf(projects, parsePrivateProjects(contents)),
    ];
    expect(keys('{"privateProjects":[" home stuff "]}')).toEqual(["env:home"]);
    expect(keys("{")).toEqual([]);
    expect(keys('{"privateProjects":"home stuff"}')).toEqual([]);
  });
});

describe("splitPrivateThreads", () => {
  it("moves private threads out of pinned and active in their own order", () => {
    const split = splitPrivateThreads(
      lists(
        [shell("p1", "home"), shell("p2", "office")],
        [shell("a1", "office"), shell("a2", "home")],
      ),
      HOME,
    );
    expect(ids(split.pinnedThreads)).toEqual(["p2"]);
    expect(ids(split.activeThreads)).toEqual(["a1"]);
    expect(ids(split.privatePinnedThreads)).toEqual(["p1"]);
    expect(ids(split.privateActiveThreads)).toEqual(["a2"]);
    expect([...split.draggableThreadKeys]).toEqual(["env:p2", "env:a1"]);
  });

  it("keeps a group whole: private when every member is, otherwise under work", () => {
    const split = splitPrivateThreads(
      lists(
        [],
        [
          shell("m1", "home", "mixed"),
          shell("m2", "office", "mixed"),
          shell("h1", "home", "home-only"),
          shell("h2", "home", "home-only"),
        ],
      ),
      HOME,
    );
    expect(ids(split.activeThreads)).toEqual(["m1", "m2"]);
    expect(ids(split.privateActiveThreads)).toEqual(["h1", "h2"]);
  });
});

describe("dragging next to the private threads", () => {
  const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
  const row = (key: string, section: SidebarSection): SidebarListItem => ({
    kind: "thread",
    key,
    section,
  });
  const { sidebarListItems: items, privateListItems } = splitPrivateListItems([
    marker("pinned-header"),
    marker("pinned-divider"),
    marker("active-placeholder"),
    row("a1", "active"),
    row("a2", "active"),
    marker("private-band"),
    row("home", "active"),
    marker("settled-header"),
    marker("settled-placeholder"),
    row("s1", "settled"),
  ]);

  it("hides private rows from the drag and refuses a drop on them", () => {
    expect(privateListItems.map(sidebarListItemId)).toEqual(["home"]);
    expect(items.map(sidebarListItemId)).not.toContain("home");
    expect(resolveSidebarDropTarget(items, "a1", PRIVATE_BAND_ID)).toBeNull();
    expect(resolveSidebarDropTarget(items, "a1", "a2")?.activeOrder).toEqual(["a2", "a1"]);
  });

  it("moves the private block up with the list when a work thread settles", () => {
    const heights = [0, 0, 0, 82, 82, 120, 32, 0, 36];
    let top = 0;
    const rects = heights.map((height) => {
      const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
      top += height + 1;
      return rect;
    });
    const strategy = createSidebarSortingStrategy({
      items,
      settledOrder: ["s1", "a1"],
      settledExpanded: true,
    });
    const offsetOf = (id: string) => {
      const index = items.findIndex((item) => sidebarListItemId(item) === id);
      return strategy({
        rects,
        index,
        activeIndex: 3,
        overIndex: items.length - 1,
        activeNodeRect: rects[3]!,
      });
    };
    const band = offsetOf(PRIVATE_BAND_ID);
    expect(band?.scaleY).toBe(1);
    expect(band?.y).toBe(offsetOf("a2")?.y);
    expect(band?.y).toBe(offsetOf(sidebarMarkerId("settled-header"))?.y);
    expect(band?.y).toBeLessThan(0);
  });
});

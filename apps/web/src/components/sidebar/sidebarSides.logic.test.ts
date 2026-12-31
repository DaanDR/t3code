import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  hiddenSideThreadKeys,
  newThreadProjectOn,
  parsePrivateProjects,
  PRIVATE_END_ID,
  privateProjectKeysOf,
  type SidebarThreadSides,
  splitPrivateThreads,
  toggleSide,
  withThreadSide,
} from "./sidebarSides.logic";

const ENV = EnvironmentId.make("env");
const home = (threadSides: SidebarThreadSides = {}) => ({
  privateProjectKeys: new Set(["env:home"]),
  threadSides,
});

const shell = (id: string, project: string, group?: string) =>
  ({
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make(project),
    group: group === undefined ? null : { id: group, name: group },
  }) as unknown as EnvironmentThreadShell;

const ids = (threads: readonly EnvironmentThreadShell[]) => threads.map((thread) => thread.id);

describe("private projects", () => {
  it("matches project titles without case and reads a bad file as none", () => {
    const projects = [
      { environmentId: ENV, id: ProjectId.make("home"), title: "Home Stuff" },
      { environmentId: ENV, id: ProjectId.make("office"), title: "Office" },
    ];
    const names = parsePrivateProjects('{"privateProjects":[" home stuff "]}');
    expect([...privateProjectKeysOf(projects, names!)]).toEqual(["env:home"]);
    expect(parsePrivateProjects("{")).toBeNull();
    expect(parsePrivateProjects('{"privateProjects":"home stuff"}')).toBeNull();
  });
});

describe("newThreadProjectOn", () => {
  const project = (id: string, environmentId = ENV, archivedAt: string | null = null) => ({
    environmentId,
    id: ProjectId.make(id),
    archivedAt,
  });
  const wrote = (projectId: string, latestUserMessageAt: string | null) => ({
    environmentId: ENV,
    projectId: ProjectId.make(projectId),
    latestUserMessageAt,
  });
  const sides = { privateProjectKeys: new Set(["env:home", "env:garden"]), threadSides: {} };
  const input = {
    sides,
    projects: [project("office"), project("home"), project("garden"), project("lab")],
    threads: [
      wrote("home", "2026-01-01T00:00:00Z"),
      wrote("garden", "2026-01-02T00:00:00Z"),
      wrote("lab", "2026-01-03T00:00:00Z"),
      wrote("office", null),
    ],
    viewed: null,
    connectedEnvironmentIds: [ENV],
  };

  it("takes the viewed project only on its own side, then the last one written to", () => {
    const viewed = wrote("home", null);
    expect(newThreadProjectOn("private", { ...input, viewed })?.id).toBe("home");
    expect(newThreadProjectOn("work", { ...input, viewed })?.id).toBe("lab");
    expect(newThreadProjectOn("private", input)?.id).toBe("garden");
    expect(newThreadProjectOn("private", { ...input, threads: [] })?.id).toBe("home");
  });

  it("offers nothing when the side has no open project on a connected machine", () => {
    const away = EnvironmentId.make("away");
    const projects = [
      project("office"),
      project("home", ENV, "2026-01-01T00:00:00Z"),
      project("garden", away),
    ];
    const privateProjectKeys = new Set(["env:home", "away:garden"]);
    expect(
      newThreadProjectOn("private", {
        ...input,
        projects,
        sides: { privateProjectKeys, threadSides: {} },
      }),
    ).toBeNull();
  });
});

describe("splitPrivateThreads", () => {
  it("moves private threads out of pinned and active in their own order", () => {
    const split = splitPrivateThreads(
      {
        pinnedThreads: [shell("p1", "home"), shell("p2", "office")],
        activeThreads: [shell("a1", "office"), shell("a2", "home")],
      },
      home(),
    );
    expect(ids(split.pinnedThreads)).toEqual(["p2"]);
    expect(ids(split.activeThreads)).toEqual(["a1"]);
    expect(ids(split.privatePinnedThreads)).toEqual(["p1"]);
    expect(ids(split.privateActiveThreads)).toEqual(["a2"]);
  });

  it("keeps a group whole: private when every member is, otherwise under work", () => {
    const split = splitPrivateThreads(
      {
        pinnedThreads: [],
        activeThreads: [
          shell("m1", "home", "mixed"),
          shell("m2", "office", "mixed"),
          shell("h1", "home", "home-only"),
          shell("h2", "home", "home-only"),
        ],
      },
      home(),
    );
    expect(ids(split.activeThreads)).toEqual(["m1", "m2"]);
    expect(ids(split.privateActiveThreads)).toEqual(["h1", "h2"]);
  });

  it("puts a dragged thread on its own side, and back on its project's when dragged back", () => {
    const office = shell("a1", "office");
    const personal = shell("a2", "home");
    let sides = home();
    sides = home(withThreadSide(sides, office, "private"));
    sides = home(withThreadSide(sides, personal, "work"));
    const split = splitPrivateThreads(
      { pinnedThreads: [], activeThreads: [office, personal] },
      sides,
    );
    expect(ids(split.activeThreads)).toEqual(["a2"]);
    expect(ids(split.privateActiveThreads)).toEqual(["a1"]);
    sides = home(withThreadSide(sides, office, "work"));
    sides = home(withThreadSide(sides, personal, "private"));
    expect(sides.threadSides).toEqual({});
  });
});

describe("collapsed sides", () => {
  const threads = {
    work: [shell("w1", "office"), shell("w2", "office", "team")],
    private: [shell("h1", "home")],
  };

  it("hides the rows of a collapsed side and leaves the other side alone", () => {
    expect([...hiddenSideThreadKeys(threads, [], null)]).toEqual([]);
    expect([...hiddenSideThreadKeys(threads, ["private"], null)]).toEqual(["env:h1"]);
    expect([...hiddenSideThreadKeys(threads, ["work", "private"], null)]).toEqual([
      "env:w1",
      "env:w2",
      "env:h1",
    ]);
  });

  it("keeps the open thread's row", () => {
    expect([...hiddenSideThreadKeys(threads, ["work"], "env:w2")]).toEqual(["env:w1"]);
  });

  it("toggles each side on its own", () => {
    expect(toggleSide([], "work")).toEqual(["work"]);
    expect(toggleSide(["work"], "private")).toEqual(["work", "private"]);
    expect(toggleSide(["work", "private"], "work")).toEqual(["private"]);
  });
});

describe("dragging next to the private threads", () => {
  const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
  const row = (key: string, section: SidebarSection): SidebarListItem => ({
    kind: "thread",
    key,
    section,
  });
  const items = [
    marker("pinned-header"),
    marker("pinned-divider"),
    marker("active-placeholder"),
    row("a1", "active"),
    row("a2", "active"),
    marker("private-band"),
    row("home", "pinned"),
    marker("private-end"),
    marker("settled-header"),
    marker("settled-placeholder"),
    row("s1", "settled"),
  ];
  const BAND = sidebarMarkerId("private-band");

  it("gives a private row a place in work and gives nothing a place in private", () => {
    expect(resolveSidebarDropTarget(items, "home", "a2")?.activeOrder).toEqual([
      "a1",
      "home",
      "a2",
    ]);
    expect(resolveSidebarDropTarget(items, "home", BAND)?.activeOrder).toEqual([
      "a1",
      "a2",
      "home",
    ]);
    expect(resolveSidebarDropTarget(items, "a1", "a2")?.activeOrder).toEqual(["a2", "a1"]);
    expect(
      resolveSidebarDropTarget(items, "home", sidebarMarkerId("settled-header"))?.section,
    ).toBe("settled");
    for (const over of [BAND, "home", PRIVATE_END_ID])
      expect(resolveSidebarDropTarget(items, "a1", over)).toBeNull();
    for (const over of ["home", PRIVATE_END_ID])
      expect(resolveSidebarDropTarget(items, "s1", over)).toBeNull();
  });

  it("moves the private rows with the list around a drag", () => {
    const heights = [0, 0, 0, 82, 82, 44, 82, 0, 32, 0, 36];
    let top = 0;
    const rects = heights.map((height) => {
      const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
      top += height + 1;
      return rect;
    });
    const indexOf = (id: string) => items.findIndex((item) => sidebarListItemId(item) === id);
    const offsets = (active: string, over: string) => {
      const strategy = createSidebarSortingStrategy({
        items,
        settledOrder: ["s1", active],
        settledExpanded: true,
      });
      return (id: string) =>
        strategy({
          rects,
          index: indexOf(id),
          activeIndex: indexOf(active),
          overIndex: indexOf(over),
          activeNodeRect: rects[indexOf(active)]!,
        })?.y;
    };

    const settling = offsets("a1", "s1");
    expect(settling(BAND)).toBeLessThan(0);
    expect(settling("home")).toBe(settling(BAND));
    expect(settling(PRIVATE_END_ID)).toBe(settling(BAND));

    const toWork = offsets("home", "a2");
    expect(toWork("a2")! - toWork("a1")!).toBe(83);
    expect(toWork(BAND)).toBe(toWork("a2"));
    expect(toWork(PRIVATE_END_ID)).toBe(toWork("a1"));
  });
});

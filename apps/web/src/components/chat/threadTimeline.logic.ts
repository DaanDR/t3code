import {
  idleCompactionOf,
  type ChatAttachment,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";

/**
 * Who started a user-role turn. Only "you" is something the person typed in this chat; the rest
 * are sent for them: a guest, a scheduled task, another agent, T3 Code itself, an automatic
 * compaction, a finished subagent, a background wake, or a workflow script.
 */
export type TimelineTurnSource =
  | "you"
  | "guest"
  | "scheduled"
  | "agent"
  | "t3code"
  | "compaction"
  | "subagent"
  | "wake"
  | "workflow";

/** The fields of a conversation message the timeline reads. */
export interface TimelineSourceMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly runId: string | null;
  readonly createdAtMs: number;
  /** Who sent a user message; absent means the person typed it. */
  readonly source?: TimelineTurnSource;
}

export type TimelineClassifiableMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "role"
  | "text"
  | "attachments"
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "senderThreadId"
  | "idleCompaction"
  | "notification"
  | "delegatedCompletion"
  | "workflowScript"
  | "context"
>;

/**
 * Who sent a message and the text a person should read for it. A wake shows its notification's
 * summary and a guest message the guest's own words, not the note written for the agent.
 */
export function classifyTimelineMessage(message: TimelineClassifiableMessage): {
  readonly source: TimelineTurnSource | undefined;
  readonly text: string;
} {
  if (message.role !== "user") return { source: undefined, text: message.text };
  if (idleCompactionOf(message) !== undefined) return { source: "compaction", text: message.text };
  if (message.delegatedCompletion !== undefined) {
    return { source: "subagent", text: message.text };
  }
  if (message.notification !== undefined) {
    const kind = message.notification.source.kind;
    return {
      source: kind === "delegated_task" || kind === "subagent" ? "subagent" : "wake",
      text: message.notification.summary,
    };
  }
  if (message.workflowScript === true) return { source: "workflow", text: message.text };
  const presentation = resolveUserMessagePresentation(message);
  switch (presentation.attribution) {
    case "guest":
      return { source: "guest", text: presentation.text };
    case "automation":
      return { source: "scheduled", text: presentation.text };
    case "agent":
      return { source: "agent", text: presentation.text };
    case "t3code":
      return { source: "t3code", text: presentation.text };
    case null:
      return { source: "you", text: presentation.text };
  }
}

export interface TimelineTurn {
  /** The message the row shows: the user's message, or the last assistant message of a run. */
  readonly messageId: string;
  readonly runId: string | null;
  readonly role: "user" | "assistant";
  /** Who started a user turn; null for the agent's own replies. */
  readonly source: TimelineTurnSource | null;
  readonly createdAtMs: number;
  readonly text: string;
  /** Earlier assistant messages of the same run that the row folds away. */
  readonly foldedCount: number;
  readonly imageAttachments: ReadonlyArray<ChatAttachment>;
  /** Time since the turn below it, when long enough to mark as a break. */
  readonly gapBeforeMs: number | null;
}

export interface TimelineDay {
  readonly dayStartMs: number;
  readonly turns: ReadonlyArray<TimelineTurn>;
}

export interface TimelineLink {
  readonly url: string;
  readonly host: string;
  readonly path: string;
  readonly seenAtMs: number;
}

export const TIMELINE_GAP_THRESHOLD_MS = 10 * 60 * 1000;

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?*_~]+$/;

/**
 * Newest first. Assistant messages of one run fold into the run's last one, which is
 * the answer a person reads; system messages are left out.
 */
export function deriveTimelineTurns(
  messages: ReadonlyArray<TimelineSourceMessage>,
): ReadonlyArray<TimelineTurn> {
  const ordered = messages
    .filter((message) => message.role !== "system")
    .toSorted((a, b) => a.createdAtMs - b.createdAtMs);
  const oldestFirst: Array<Omit<TimelineTurn, "gapBeforeMs">> = [];
  for (const message of ordered) {
    const role = message.role === "user" ? "user" : "assistant";
    const previous = oldestFirst.at(-1);
    const images = message.attachments.filter((attachment) => attachment.type === "image");
    if (
      role === "assistant" &&
      previous?.role === "assistant" &&
      message.runId !== null &&
      previous.runId === message.runId
    ) {
      oldestFirst[oldestFirst.length - 1] = {
        ...previous,
        messageId: message.id,
        createdAtMs: message.createdAtMs,
        text: message.text.trim().length > 0 ? message.text : previous.text,
        foldedCount: previous.foldedCount + 1,
        imageAttachments: [...previous.imageAttachments, ...images],
      };
      continue;
    }
    oldestFirst.push({
      messageId: message.id,
      role,
      source: role === "user" ? (message.source ?? "you") : null,
      runId: message.runId,
      createdAtMs: message.createdAtMs,
      text: message.text,
      foldedCount: 0,
      imageAttachments: images,
    });
  }
  return oldestFirst
    .map((turn, index) => {
      const below = oldestFirst[index - 1];
      const gap = below ? turn.createdAtMs - below.createdAtMs : null;
      return {
        ...turn,
        gapBeforeMs: gap !== null && gap >= TIMELINE_GAP_THRESHOLD_MS ? gap : null,
      };
    })
    .toReversed();
}

/** Groups newest-first turns by local calendar day, newest day first. */
export function groupTimelineByDay(
  turns: ReadonlyArray<TimelineTurn>,
  timeZone?: string,
): ReadonlyArray<TimelineDay> {
  const days: Array<{ dayStartMs: number; key: string; turns: TimelineTurn[] }> = [];
  for (const turn of turns) {
    const key = localDayKey(turn.createdAtMs, timeZone);
    const current = days.at(-1);
    if (current?.key === key) current.turns.push(turn);
    else days.push({ key, dayStartMs: turn.createdAtMs, turns: [turn] });
  }
  return days.map(({ dayStartMs, turns: dayTurns }) => ({ dayStartMs, turns: dayTurns }));
}

function localDayKey(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  }).format(ms);
}

/** One line of plain text: markdown marks and code fences dropped, whitespace collapsed. */
export function summarizeMessageText(text: string, maxLength = 160): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // A heading reads as a label for what follows it.
    .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm, (_, heading: string) =>
      /[.:!?]$/.test(heading) ? heading : `${heading}:`,
    )
    .replace(/^\s{0,3}(>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > maxLength ? `${plain.slice(0, maxLength - 1).trimEnd()}…` : plain;
}

/** The first sentence of a message, for the "what happened" line. */
export function firstSentence(text: string, maxLength = 140): string {
  const plain = summarizeMessageText(text, 1000);
  const match = /^(.+?[.!?])(\s|$)/.exec(plain);
  const sentence = match?.[1] ?? plain;
  return sentence.length > maxLength ? `${sentence.slice(0, maxLength - 1).trimEnd()}…` : sentence;
}

/**
 * URLs the conversation mentions, most recently seen first, each once. URLs in `exclude`
 * (such as linked pull requests, which have their own row) are left out.
 */
export function extractTimelineLinks(
  messages: ReadonlyArray<Pick<TimelineSourceMessage, "text" | "createdAtMs" | "role">>,
  options: { readonly exclude?: ReadonlyArray<string>; readonly limit?: number } = {},
): ReadonlyArray<TimelineLink> {
  const excluded = new Set((options.exclude ?? []).map(normalizeUrlKey));
  const seen = new Map<string, TimelineLink>();
  for (const message of messages) {
    if (message.role === "system") continue;
    for (const raw of message.text.match(URL_PATTERN) ?? []) {
      const url = raw.replace(TRAILING_PUNCTUATION, "");
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        continue;
      }
      const key = normalizeUrlKey(url);
      if (excluded.has(key)) continue;
      const existing = seen.get(key);
      if (existing && existing.seenAtMs >= message.createdAtMs) continue;
      seen.set(key, {
        url,
        host: parsed.host,
        path: `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`,
        seenAtMs: message.createdAtMs,
      });
    }
  }
  return [...seen.values()]
    .toSorted((a, b) => b.seenAtMs - a.seenAtMs)
    .slice(0, options.limit ?? 5);
}

function normalizeUrlKey(url: string): string {
  return url.replace(/\/+$/, "").replace(/#.*$/, "").toLowerCase();
}

/** "1h 2m", "13m", "2d 4h": the two largest units. */
export function formatGap(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

/** Where a screenshot's bytes come from: a file the agent opened, or an image a tool returned. */
export type TimelineShotSource =
  | { readonly kind: "viewed"; readonly path: string }
  | { readonly kind: "output"; readonly itemId: string; readonly index: number };

export interface TimelineShot {
  readonly key: string;
  readonly source: TimelineShotSource;
  readonly title: string;
  readonly atMs: number;
  readonly runId: string | null;
}

/** The fields of a tool call the screenshot list reads. */
export interface TimelineShotSourceItem {
  readonly id: string;
  readonly runId: string | null;
  readonly status: string;
  readonly title: string | null;
  readonly toolName: string | null;
  /** The image file the tool opened, already checked as previewable. */
  readonly viewedImagePath: string | null;
  /** How many images the tool returned in its output. */
  readonly outputImageCount: number;
  readonly atMs: number;
}

/**
 * Images the agent looked at, newest first: each opened file once (at its latest viewing)
 * and every image a finished tool returned. Running and failed calls have no image yet.
 */
export function collectTimelineShots(
  items: ReadonlyArray<TimelineShotSourceItem>,
): ReadonlyArray<TimelineShot> {
  const viewed = new Map<string, TimelineShot>();
  const output: TimelineShot[] = [];
  for (const item of items) {
    if (item.status !== "completed") continue;
    if (item.viewedImagePath !== null) {
      const previous = viewed.get(item.viewedImagePath);
      if (previous && previous.atMs >= item.atMs) continue;
      viewed.set(item.viewedImagePath, {
        key: `viewed:${item.viewedImagePath}`,
        source: { kind: "viewed", path: item.viewedImagePath },
        title: fileNameOf(item.viewedImagePath),
        atMs: item.atMs,
        runId: item.runId,
      });
      continue;
    }
    for (let index = 0; index < item.outputImageCount; index += 1) {
      output.push({
        key: `output:${item.id}:${index}`,
        source: { kind: "output", itemId: item.id, index },
        title: item.title?.trim() || item.toolName?.trim() || "",
        atMs: item.atMs,
        runId: item.runId,
      });
    }
  }
  return [...viewed.values(), ...output].toSorted((a, b) => b.atMs - a.atMs);
}

/**
 * Puts each screenshot under the turn it belongs to: the agent's answer of the same run, or
 * else the latest turn at or before it. Keys are message ids; each list stays newest first.
 */
export function attachShotsToTurns(
  turns: ReadonlyArray<TimelineTurn>,
  shots: ReadonlyArray<TimelineShot>,
): ReadonlyMap<string, ReadonlyArray<TimelineShot>> {
  const byTurn = new Map<string, TimelineShot[]>();
  const oldest = turns.at(-1);
  for (const shot of shots) {
    const owner =
      (shot.runId !== null
        ? turns.find((turn) => turn.role === "assistant" && turn.runId === shot.runId)
        : undefined) ??
      turns.find((turn) => turn.createdAtMs <= shot.atMs) ??
      oldest;
    if (!owner) continue;
    const list = byTurn.get(owner.messageId);
    if (list) list.push(shot);
    else byTurn.set(owner.messageId, [shot]);
  }
  return byTurn;
}

function fileNameOf(path: string): string {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  return (
    name
      .replace(/\.(png|jpe?g|gif|webp|avif|bmp)$/i, "")
      .replace(/[-_]+/g, " ")
      .trim() || name
  );
}

/** The newest agent reply that says something; a run that just started has no text yet. */
export function latestAnswerTurn(turns: ReadonlyArray<TimelineTurn>): TimelineTurn | null {
  return turns.find((turn) => turn.role === "assistant" && turn.text.trim().length > 0) ?? null;
}

/** Whether two moments fall on the same local calendar day. */
export function isSameLocalDay(aMs: number, bMs: number, timeZone?: string): boolean {
  return localDayKey(aMs, timeZone) === localDayKey(bMs, timeZone);
}

/**
 * The turn the "since last visit" divider goes above: the newest turn from before the visit.
 * Null when there was no earlier visit, nothing is newer, or nothing is older.
 */
export function visitDividerTurnId(
  turns: ReadonlyArray<Pick<TimelineTurn, "messageId" | "createdAtMs">>,
  lastVisitedAtMs: number | null,
): string | null {
  if (lastVisitedAtMs === null || Number.isNaN(lastVisitedAtMs)) return null;
  const firstOlder = turns.findIndex((turn) => turn.createdAtMs <= lastVisitedAtMs);
  if (firstOlder <= 0) return null;
  return turns[firstOlder]?.messageId ?? null;
}

export type TimelineNextStep =
  | {
      readonly kind: "asked";
      /** Null when a subagent is the one asking, so the question is in its thread. */
      readonly text: string | null;
      readonly atMs: number;
    }
  | { readonly kind: "approval"; readonly text: string | null; readonly atMs: number }
  | { readonly kind: "request" }
  | { readonly kind: "connection"; readonly status: "connecting" | "reconnecting" | "offline" }
  | { readonly kind: "running"; readonly subagents: number }
  | { readonly kind: "waiting"; readonly on: "thread" | "background"; readonly subagents: number }
  | { readonly kind: "failed"; readonly error: string | null }
  | { readonly kind: "limited"; readonly resetsAtMs: number | null }
  | { readonly kind: "plan" }
  | { readonly kind: "idle"; readonly subagents: number };

/**
 * What the thread needs next, following the sidebar's status so the two never disagree. The
 * pending question or approval adds its words; the run's error only shows while the run failed.
 */
export function resolveTimelineNextStep(input: {
  /** The sidebar's status for the thread, from `resolveThreadListStatus`. */
  readonly status: ThreadListStatus;
  readonly question: { readonly text: string; readonly atMs: number | null } | null;
  readonly approval: { readonly text: string | null; readonly atMs: number | null } | null;
  readonly pendingUserInputAtMs: number | null;
  readonly blockedOnThreadWait: boolean;
  readonly lastError: string | null;
  readonly usageLimitResetAtMs: number | null;
  readonly planReady: boolean;
  readonly runningSubagentCount: number;
  readonly nowMs: number;
}): TimelineNextStep {
  const subagents = input.runningSubagentCount;
  switch (input.status) {
    case "approval":
      return {
        kind: "approval",
        text: input.approval?.text ?? null,
        atMs: input.approval?.atMs ?? input.nowMs,
      };
    case "input":
      return {
        kind: "asked",
        text: input.question?.text ?? null,
        atMs: input.question?.atMs ?? input.pendingUserInputAtMs ?? input.nowMs,
      };
    case "request":
      return { kind: "request" };
    case "connecting":
    case "reconnecting":
    case "offline":
      return { kind: "connection", status: input.status };
    case "preparing":
    case "working":
      return { kind: "running", subagents };
    case "waiting":
      return {
        kind: "waiting",
        on: input.blockedOnThreadWait ? "thread" : "background",
        subagents,
      };
    case "failed": {
      const error = input.lastError?.trim();
      return { kind: "failed", error: error ? error : null };
    }
    case "limited":
      return {
        kind: "limited",
        resetsAtMs:
          input.usageLimitResetAtMs !== null && input.usageLimitResetAtMs > input.nowMs
            ? input.usageLimitResetAtMs
            : null,
      };
    case "ready":
      return input.planReady ? { kind: "plan" } : { kind: "idle", subagents };
  }
}

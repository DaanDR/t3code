import {
  PROVIDER_DISPLAY_NAMES,
  type AssetResource,
  type EnvironmentId,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { turnItemOutputImages } from "@t3tools/client-runtime/work-log/item-detail";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ClipboardListIcon,
  Link2Icon,
  MessageCircleQuestionIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";

import { useOpenLink } from "../../browser/useOpenLink";
import { useAssetUrls } from "../../assets/assetUrls";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { selectMessageImageResources } from "../../session-logic";
import { revealTimelineMessage } from "../../speech/readAloudHighlight";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { formatShortTimestamp } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import { openExpandedImagePreview } from "./ExpandedImageDialog";
import type { ExpandedImageItem } from "./ExpandedImagePreview";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  attachShotsToTurns,
  classifyTimelineMessage,
  collectTimelineShots,
  deriveTimelineTurns,
  extractTimelineLinks,
  firstSentence,
  formatGap,
  groupTimelineByDay,
  isSameLocalDay,
  latestAnswerTurn,
  resolveTimelineNextStep,
  summarizeMessageText,
  visitDividerTurnId,
  type TimelineDay,
  type TimelineLink,
  type TimelineNextStep,
  type TimelineShot,
  type TimelineShotSourceItem,
  type TimelineSourceMessage,
  type TimelineTurn,
  type TimelineTurnSource,
} from "./threadTimeline.logic";

const MAX_IMAGES_PER_TURN = 3;
const MAX_SHOTS_PER_TURN = 4;
const VISIBLE_LINKS = 2;

export interface TimelinePullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged" | null;
}

/** A screenshot with its resolved image; `src` is null while the URL loads or when unreadable. */
export interface TimelineShotView extends TimelineShot {
  readonly src: string | null;
}

export interface ThreadTimelineViewProps {
  readonly agentLabel: string;
  readonly lastAnswer: string | null;
  readonly next: TimelineNextStep;
  /** The run producing output now; its empty reply reads as working. */
  readonly activeRunId: string | null;
  readonly pullRequests: ReadonlyArray<TimelinePullRequest>;
  readonly links: ReadonlyArray<TimelineLink>;
  readonly days: ReadonlyArray<TimelineDay>;
  /** Attachment id to image URL; a missing or null entry shows a placeholder. */
  readonly imageUrls: ReadonlyMap<string, string | null>;
  /** Message id to the screenshots shown under that turn, newest first. */
  readonly shotsByTurn: ReadonlyMap<string, ReadonlyArray<TimelineShotView>>;
  /** The turn the "since last visit" divider sits above. */
  readonly visitDividerTurnId: string | null;
  readonly nowMs: number;
  readonly formatTime: (ms: number) => string;
  readonly onOpenUrl: (url: string, event: MouseEvent) => void;
  readonly onOpenShot: (key: string) => void;
  readonly onOpenImages: (images: ReadonlyArray<ExpandedImageItem>, index: number) => void;
  readonly onJumpToTurn: (messageId: string) => void;
  readonly onAnswer: () => void;
}

/** The thread at a glance: what happened, what comes next, links, and every turn with its images. */
export function ThreadDetailsTimeline(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly onComposerFocusRequest: () => void;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = scopedThreadKey(ref);
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const shell = useQuietThreadShell(ref);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const openLink = useOpenLink(ref);
  const localVisitedAt = useUiStateStore((store) => store.threadLastVisitedAtById[threadKey]);
  // The minute tick is a UTC "YYYY-MM-DDTHH:mm" string.
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  // Opening the thread moves the visit watermark, so the divider keeps the visit from before.
  const visitedAt = resolveThreadLastVisitedAt(shell?.lastVisitedAt, localVisitedAt);
  const [visitLatch, setVisitLatch] = useState<{
    readonly key: string;
    readonly atMs: number | null;
  } | null>(null);
  if (shell !== null && visitLatch?.key !== threadKey) {
    setVisitLatch({ key: threadKey, atMs: visitedAt ? Date.parse(visitedAt) : null });
  }
  const previousVisitAtMs = visitLatch?.key === threadKey ? visitLatch.atMs : null;

  const messages: ReadonlyArray<TimelineSourceMessage> = (projection?.messages ?? []).map(
    (message) => {
      const { source, text } = classifyTimelineMessage(message);
      return {
        id: message.id,
        role: message.role,
        text,
        attachments: message.attachments,
        runId: message.runId,
        createdAtMs: DateTime.toEpochMillis(message.createdAt),
        ...(source === undefined ? {} : { source }),
      };
    },
  );
  const turns = deriveTimelineTurns(messages);
  const days = groupTimelineByDay(turns);
  const pullRequests: ReadonlyArray<TimelinePullRequest> = (shell?.pullRequests ?? []).map(
    (link) => ({ number: link.number, url: link.url, state: link.snapshot?.state ?? null }),
  );
  const links = extractTimelineLinks(messages, {
    exclude: pullRequests.map((pr) => pr.url),
    limit: 8,
  });

  const imageAttachments = turns.flatMap((turn) =>
    turn.imageAttachments.slice(0, MAX_IMAGES_PER_TURN),
  );
  const imageResources = selectMessageImageResources(imageAttachments);
  const resolvedUrls = useAssetUrls(props.environmentId, imageResources);
  const imageUrls = new Map(
    imageResources.map((resource, index) => [resource.attachmentId, resolvedUrls[index] ?? null]),
  );

  const workspaceRoot = props.workspaceRoot ?? undefined;
  const toolItems = (projection?.turnItems ?? []).filter((item) => item.type === "dynamic_tool");
  const outputImagesByItem = new Map<string, ReadonlyArray<AssetResource>>(
    toolItems.map((item) => [item.id, turnItemOutputImages(item)]),
  );
  const shotSourceItems: ReadonlyArray<TimelineShotSourceItem> = toolItems.map((item) => ({
    id: item.id,
    runId: item.runId,
    status: item.status,
    title: item.title,
    toolName: item.toolName,
    viewedImagePath: viewedImagePreviewPath(item.viewedImagePath) ?? null,
    outputImageCount: outputImagesByItem.get(item.id)?.length ?? 0,
    atMs: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
  }));
  const resolvedShots = collectTimelineShots(shotSourceItems).flatMap((shot) => {
    if (shot.source.kind === "viewed") {
      const asset = resolveViewedImageAsset(shot.source.path, {
        threadId: props.threadId,
        workspaceRoot,
      });
      return asset
        ? [{ shot, resource: asset.resource as AssetResource, fragment: asset.srcFragment }]
        : [];
    }
    const resource = outputImagesByItem.get(shot.source.itemId)?.[shot.source.index];
    return resource ? [{ shot, resource, fragment: "" }] : [];
  });
  const shotUrls = useAssetUrls(
    props.environmentId,
    resolvedShots.map(({ resource }) => resource),
  );
  const shots: ReadonlyArray<TimelineShotView> = resolvedShots.map(({ shot, fragment }, index) => {
    const url = shotUrls[index];
    return { ...shot, src: url ? url + fragment : null };
  });
  const shotsByTurn = attachShotsToTurns(turns, shots) as ReadonlyMap<
    string,
    ReadonlyArray<TimelineShotView>
  >;
  const fallbackShotName = gt`Screenshot`;
  const openShot = (key: string) => {
    const images: ExpandedImageItem[] = [];
    let index = 0;
    resolvedShots.forEach(({ shot, resource }, position) => {
      const src = shots[position]?.src ?? null;
      if (src === null) return;
      if (shot.key === key) index = images.length;
      const name = shot.title || fallbackShotName;
      images.push({
        src,
        name,
        actionsSource: assetMediaActionsSource({
          environmentId: props.environmentId,
          resource: resource as Parameters<typeof assetMediaActionsSource>[0]["resource"],
          kind: "image",
          name,
          src,
          workspaceRoot,
        }),
      });
    });
    if (images.length > 0) openExpandedImagePreview(threadKey, { images, index });
  };

  const lastAnswer = latestAnswerTurn(turns);
  const question = pending?.userInputs[0]?.questions[0];
  const approval = pending?.approvals[0];
  const next: TimelineNextStep = resolveTimelineNextStep({
    status: shell ? resolveThreadListStatus(shell) : "ready",
    question: question
      ? {
          text: question.question,
          atMs: Date.parse(pending?.userInputs[0]?.createdAt ?? "") || null,
        }
      : null,
    approval: approval
      ? {
          text: approval.detail ?? approval.reason ?? null,
          atMs: Date.parse(approval.createdAt) || null,
        }
      : null,
    pendingUserInputAtMs: Date.parse(shell?.pendingUserInputAt ?? "") || null,
    blockedOnThreadWait: shell?.blockedOnThreadWait === true,
    lastError: shell?.runtime?.lastError ?? null,
    usageLimitResetAtMs: Date.parse(shell?.runtime?.usageLimitResetAt ?? "") || null,
    planReady: shell?.interactionMode === "plan" && shell.hasActionableProposedPlan,
    runningSubagentCount: shell?.runningSubagentCount ?? 0,
    nowMs,
  });

  if (turns.length === 0) return null;

  return (
    <ThreadDetailsSection headingId="thread-details-timeline-heading" title={gt`Timeline`}>
      <ThreadTimelineView
        agentLabel={
          shell?.runtime?.providerName ?? agentLabelFor(shell?.providerInstanceId, gt`Agent`)
        }
        lastAnswer={lastAnswer ? firstSentence(lastAnswer.text) : null}
        next={next}
        activeRunId={shell?.runtime?.activeRunId ?? null}
        pullRequests={pullRequests}
        links={links}
        days={days}
        imageUrls={imageUrls}
        shotsByTurn={shotsByTurn}
        visitDividerTurnId={visitDividerTurnId(turns, previousVisitAtMs)}
        nowMs={nowMs}
        formatTime={(ms) => formatShortTimestamp(new Date(ms).toISOString(), timestampFormat)}
        onOpenUrl={(url, event) => void openLink(url, { event })}
        onOpenShot={openShot}
        onOpenImages={(images, index) =>
          openExpandedImagePreview(threadKey, { images: [...images], index })
        }
        onJumpToTurn={(messageId) => void revealTimelineMessage(`${threadKey}:${messageId}`)}
        onAnswer={props.onComposerFocusRequest}
      />
    </ThreadDetailsSection>
  );
}

function agentLabelFor(providerInstanceId: string | undefined, fallback: string): string {
  // A default instance's id is its driver kind; a named instance falls back to the generic label.
  const name = providerInstanceId
    ? PROVIDER_DISPLAY_NAMES[providerInstanceId as ProviderDriverKind]
    : undefined;
  return name ?? fallback;
}

export function ThreadTimelineView(props: ThreadTimelineViewProps) {
  const gt = useGT();
  const [showAllLinks, setShowAllLinks] = useState(false);
  const visibleLinks = showAllLinks ? props.links : props.links.slice(0, VISIBLE_LINKS);
  const hiddenLinks = props.links.length - visibleLinks.length;

  // A pending question or approval is the newest event, so it opens today.
  const pendingRow =
    props.next.kind === "asked" || props.next.kind === "approval" ? (
      <PendingRow
        key="pending"
        next={props.next}
        agentLabel={props.agentLabel}
        formatTime={props.formatTime}
        onAnswer={props.onAnswer}
      />
    ) : null;
  const newestDay = props.days[0];
  const newestDayIsToday =
    newestDay !== undefined && isSameLocalDay(newestDay.dayStartMs, props.nowMs);

  return (
    <div data-thread-details-timeline className="flex flex-col gap-2 px-1 text-xs">
      <div className="flex flex-col gap-1.5 rounded-xl border border-border/65 bg-muted/30 p-2.5">
        {props.lastAnswer ? (
          <SummaryRow icon={<CheckIcon className="size-3" />} tone="done">
            {props.lastAnswer}
          </SummaryRow>
        ) : null}
        <NextStepRow
          next={props.next}
          agentLabel={props.agentLabel}
          formatTime={props.formatTime}
        />
        {props.pullRequests.length > 0 ? (
          <div className="flex flex-wrap gap-1 ps-7">
            {props.pullRequests.map((pr) => (
              <button
                key={pr.url}
                type="button"
                onClick={(event) => props.onOpenUrl(pr.url, event)}
                className={cn(
                  "rounded-full bg-muted px-2 py-0.5 text-2xs font-medium tabular-nums",
                  PULL_REQUEST_STATE_PRESENTATION[pr.state ?? "open"].toneClassName,
                )}
              >
                #{pr.number}
              </button>
            ))}
          </div>
        ) : null}
        {visibleLinks.map((link) => (
          <button
            key={link.url}
            type="button"
            aria-label={link.url}
            onClick={(event) => props.onOpenUrl(link.url, event)}
            className="flex min-w-0 items-center gap-2 rounded-md py-0.5 text-start hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
          >
            <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
              <Link2Icon className="size-3" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">
              <span className="text-foreground/90">{link.host}</span>
              <span className="text-muted-foreground/70">{link.path}</span>
            </span>
            <span className="shrink-0 text-2xs text-muted-foreground/70 tabular-nums">
              {props.formatTime(link.seenAtMs)}
            </span>
          </button>
        ))}
        {hiddenLinks > 0 ? (
          <button
            type="button"
            onClick={() => setShowAllLinks(true)}
            className="ms-7 self-start rounded-md px-1 text-2xs text-muted-foreground hover:text-foreground"
          >
            {gt`${{ count: hiddenLinks }} more links`}
          </button>
        ) : null}
      </div>

      <ol
        aria-label={gt`Turns`}
        className="relative ms-1 flex max-h-96 flex-col overflow-y-auto pe-1"
      >
        {pendingRow && !newestDayIsToday
          ? [
              <DayHeading key="day:today" dayStartMs={props.nowMs} nowMs={props.nowMs} />,
              pendingRow,
            ]
          : null}
        {props.days.flatMap((day, dayIndex) => [
          <DayHeading
            key={`day:${day.dayStartMs}`}
            dayStartMs={day.dayStartMs}
            nowMs={props.nowMs}
          />,
          dayIndex === 0 && newestDayIsToday ? pendingRow : null,
          ...day.turns.flatMap((turn) => [
            turn.messageId === props.visitDividerTurnId ? (
              <li
                key="visit-divider"
                className="relative flex items-center gap-2 py-1 ps-5 text-2xs font-medium text-info-foreground before:absolute before:start-[5px] before:top-0 before:h-full before:border-s before:border-border"
              >
                <span aria-hidden className="h-px flex-1 bg-info/40" />
                {gt`Since your last visit`}
                <span aria-hidden className="h-px flex-1 bg-info/40" />
              </li>
            ) : null,
            <TurnRow key={turn.messageId} turn={turn} view={props} />,
            <TimelineShotsRow
              key={`shots:${turn.messageId}`}
              shots={props.shotsByTurn.get(turn.messageId) ?? []}
              formatTime={props.formatTime}
              onOpenShot={props.onOpenShot}
            />,
            turn.gapBeforeMs !== null ? (
              <li
                key={`gap:${turn.messageId}`}
                aria-hidden
                className="relative flex h-5 items-center ps-5 text-2xs text-muted-foreground/60 tabular-nums before:absolute before:start-[5px] before:top-0 before:h-full before:border-s before:border-dashed before:border-border"
              >
                ({formatGap(turn.gapBeforeMs)})
              </li>
            ) : null,
          ]),
        ])}
      </ol>
    </div>
  );
}

function TurnRow({ turn, view }: { turn: TimelineTurn; view: ThreadTimelineViewProps }) {
  const gt = useGT();
  const summary = summarizeMessageText(turn.text);
  const working =
    turn.role === "assistant" &&
    summary.length === 0 &&
    turn.runId !== null &&
    turn.runId === view.activeRunId;
  const automated = turn.source !== null && turn.source !== "you";
  const images = turn.imageAttachments.slice(0, MAX_IMAGES_PER_TURN);
  const gallery: ExpandedImageItem[] = images.flatMap((image) => {
    const src = view.imageUrls.get(image.id) ?? null;
    return src ? [{ src, name: image.name }] : [];
  });
  return (
    <TimelineRow dot={turn.role === "assistant" ? "assistant" : automated ? "auto" : "user"}>
      <button
        type="button"
        onClick={() => view.onJumpToTurn(turn.messageId)}
        className="-mx-1 block w-[calc(100%+0.5rem)] rounded-md px-1 text-start hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
      >
        <span className="line-clamp-2">
          <span
            className={cn(
              "font-medium",
              turn.role === "assistant"
                ? "text-foreground/80"
                : automated
                  ? "text-muted-foreground"
                  : "text-foreground",
            )}
          >
            {turn.role === "assistant" ? view.agentLabel : sourceLabel(turn.source, gt)}
          </span>{" "}
          <span className="text-muted-foreground/70 tabular-nums">
            {view.formatTime(turn.createdAtMs)}
          </span>{" "}
          <span className={automated ? "text-muted-foreground" : "text-foreground/80"}>
            {summary || (working ? gt`Working…` : gt`(no text)`)}
          </span>
          {turn.foldedCount > 0 ? (
            <span className="ms-1 rounded-full bg-muted px-1.5 text-2xs text-muted-foreground tabular-nums">
              +{turn.foldedCount}
            </span>
          ) : null}
        </span>
      </button>
      {images.length > 0 ? (
        <span className="mt-1.5 flex gap-1.5">
          {images.map((image) => {
            const url = view.imageUrls.get(image.id) ?? null;
            return url ? (
              <button
                key={image.id}
                type="button"
                aria-label={image.name}
                onClick={() =>
                  view.onOpenImages(
                    gallery,
                    gallery.findIndex((item) => item.src === url),
                  )
                }
                className="overflow-hidden rounded-md border border-border/65 bg-background"
              >
                <img
                  src={url}
                  alt={image.name}
                  loading="lazy"
                  className="h-14 w-20 object-cover object-top"
                />
              </button>
            ) : (
              <span
                key={image.id}
                aria-hidden
                className="h-14 w-20 rounded-md border border-border/65 bg-muted"
              />
            );
          })}
        </span>
      ) : null}
    </TimelineRow>
  );
}

function sourceLabel(source: TimelineTurnSource | null, gt: ReturnType<typeof useGT>): string {
  switch (source) {
    case "guest":
      return gt`Guest`;
    case "scheduled":
      return gt({ context: "timeline: a message a scheduled task sent" })`Scheduled`;
    case "agent":
      return gt({ context: "timeline: a message another agent sent" })`Other agent`;
    case "t3code":
      return gt`T3 Code`;
    case "compaction":
      return gt({ context: "timeline: an automatic context compaction" })`Compacted`;
    case "subagent":
      return gt({ context: "timeline: a finished subagent reported back" })`Subagent`;
    case "wake":
      return gt({ context: "timeline: background work woke the agent" })`Wake`;
    case "workflow":
      return gt({ context: "timeline: a workflow script started the turn" })`Workflow`;
    case "you":
    case null:
      return gt`You`;
  }
}

function PendingRow(props: {
  readonly next: Extract<TimelineNextStep, { kind: "asked" | "approval" }>;
  readonly agentLabel: string;
  readonly formatTime: (ms: number) => string;
  readonly onAnswer: () => void;
}) {
  const gt = useGT();
  const { next } = props;
  return (
    <TimelineRow dot="asked">
      <button
        type="button"
        onClick={props.onAnswer}
        className="-mx-1 block w-[calc(100%+0.5rem)] rounded-md px-1 text-start hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
      >
        <span className="line-clamp-3">
          <span className="font-medium text-destructive">
            {next.kind === "approval"
              ? gt`Approval needed`
              : next.text === null
                ? gt`A subagent asked`
                : gt`${{ agent: props.agentLabel }} asked`}
          </span>{" "}
          <span className="text-muted-foreground/70 tabular-nums">
            {props.formatTime(next.atMs)}
          </span>{" "}
          {next.text ? <span className="text-foreground/80">{next.text}</span> : null}
        </span>
      </button>
    </TimelineRow>
  );
}

function TimelineShotsRow(props: {
  readonly shots: ReadonlyArray<TimelineShotView>;
  readonly formatTime: (ms: number) => string;
  readonly onOpenShot: (key: string) => void;
}) {
  const gt = useGT();
  const newest = props.shots[0];
  if (!newest) return null;
  const firstHidden = props.shots[MAX_SHOTS_PER_TURN];
  const hidden = props.shots.length - MAX_SHOTS_PER_TURN;
  return (
    <TimelineRow dot="shot">
      <span className="font-medium text-foreground/80">
        {props.shots.length === 1 ? gt`Shot` : gt`${{ count: props.shots.length }} shots`}
      </span>{" "}
      <span className="text-muted-foreground/70 tabular-nums">{props.formatTime(newest.atMs)}</span>{" "}
      {props.shots.length === 1 && newest.title ? (
        <span className="text-foreground/80">{newest.title}</span>
      ) : null}
      <span className="mt-1.5 flex flex-wrap gap-1.5">
        {props.shots.slice(0, MAX_SHOTS_PER_TURN).map((shot) => (
          <ShotThumbnail key={shot.key} shot={shot} onOpen={() => props.onOpenShot(shot.key)} />
        ))}
        {firstHidden ? (
          <button
            type="button"
            aria-label={gt`Show ${{ count: hidden }} more shots`}
            onClick={() => props.onOpenShot(firstHidden.key)}
            className="flex h-14 w-12 items-center justify-center rounded-md border border-border/65 bg-muted text-2xs text-muted-foreground tabular-nums hover:text-foreground"
          >
            +{hidden}
          </button>
        ) : null}
      </span>
    </TimelineRow>
  );
}

function ShotThumbnail(props: { readonly shot: TimelineShotView; readonly onOpen: () => void }) {
  const gt = useGT();
  const label = props.shot.title || gt`Screenshot`;
  if (props.shot.src === null) {
    return <span aria-hidden className="h-14 w-20 rounded-md border border-border/65 bg-muted" />;
  }
  return (
    <button
      type="button"
      aria-label={label}
      onClick={props.onOpen}
      className="h-14 w-20 shrink-0 overflow-hidden rounded-md border border-border/65 bg-background"
    >
      <img
        src={props.shot.src}
        alt={label}
        loading="lazy"
        className="size-full object-cover object-top"
      />
    </button>
  );
}

function SummaryRow({
  icon,
  tone,
  children,
}: {
  readonly icon: ReactNode;
  readonly tone: "done" | "next" | "asked" | "warn";
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span
        aria-hidden
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md",
          tone === "done" && "bg-primary/10 text-primary",
          tone === "next" && "bg-info/10 text-info-foreground",
          tone === "asked" && "bg-destructive/10 text-destructive",
          tone === "warn" && "bg-warning/10 text-warning-foreground",
        )}
      >
        {icon}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 pt-0.5 leading-snug wrap-anywhere",
          tone === "done" ? "text-muted-foreground" : "text-foreground/90",
        )}
      >
        {children}
      </span>
    </div>
  );
}

function NextStepRow({
  next,
  agentLabel,
  formatTime,
}: {
  next: TimelineNextStep;
  agentLabel: string;
  formatTime: (ms: number) => string;
}) {
  const gt = useGT();
  const question = <MessageCircleQuestionIcon className="size-3" />;
  const arrow = <ArrowRightIcon className="size-3" />;
  const alert = <TriangleAlertIcon className="size-3" />;
  const subagents = (count: number) =>
    count > 0 ? ` · ${gt`Subagents running: ${{ count }}`}` : "";
  switch (next.kind) {
    case "asked":
      return (
        <SummaryRow icon={question} tone="asked">
          {next.text === null
            ? gt`A subagent is waiting for your answer`
            : gt`${{ agent: agentLabel }} is waiting for your answer: ${{ question: next.text }}`}
        </SummaryRow>
      );
    case "approval":
      return (
        <SummaryRow icon={question} tone="asked">
          {next.text
            ? gt`Approval needed: ${{ detail: next.text }}`
            : gt`${{ agent: agentLabel }} needs your approval`}
        </SummaryRow>
      );
    case "request":
      return (
        <SummaryRow icon={question} tone="asked">
          {gt`A guest message is waiting for you`}
        </SummaryRow>
      );
    case "connection":
      return (
        <SummaryRow icon={alert} tone="warn">
          {next.status === "connecting"
            ? gt`Connecting…`
            : next.status === "reconnecting"
              ? gt`Reconnecting…`
              : gt`Offline`}
        </SummaryRow>
      );
    case "running":
      return (
        <SummaryRow icon={arrow} tone="next">
          {gt`${{ agent: agentLabel }} is working`}
          {subagents(next.subagents)}
        </SummaryRow>
      );
    case "waiting":
      return (
        <SummaryRow icon={arrow} tone="next">
          {next.on === "thread" ? gt`Waiting on another thread` : gt`Waiting on background work`}
          {subagents(next.subagents)}
        </SummaryRow>
      );
    case "failed":
      return (
        <SummaryRow icon={alert} tone="asked">
          <span className="line-clamp-3">
            {next.error ? gt`Run failed: ${{ error: next.error }}` : gt`Run failed`}
          </span>
        </SummaryRow>
      );
    case "limited":
      return (
        <SummaryRow icon={alert} tone="warn">
          {next.resetsAtMs !== null
            ? gt`Usage limit reached, resets at ${{ time: formatTime(next.resetsAtMs) }}`
            : gt`Usage limit reached`}
        </SummaryRow>
      );
    case "plan":
      return (
        <SummaryRow icon={<ClipboardListIcon className="size-3" />} tone="next">
          {gt`Plan ready for your review`}
        </SummaryRow>
      );
    case "idle":
      return (
        <SummaryRow icon={arrow} tone="next">
          {gt`Your turn`}
          {subagents(next.subagents)}
        </SummaryRow>
      );
  }
}

function DayHeading({ dayStartMs, nowMs }: { dayStartMs: number; nowMs: number }) {
  const gt = useGT();
  const days = Math.round((startOfDay(nowMs) - startOfDay(dayStartMs)) / 86_400_000);
  const label =
    days === 0
      ? gt`Today`
      : days === 1
        ? gt`Yesterday`
        : new Intl.DateTimeFormat(undefined, {
            weekday: "long",
            day: "numeric",
            month: "short",
          }).format(dayStartMs);
  return (
    <li className="relative ps-5 pt-2 pb-1 text-2xs text-muted-foreground before:absolute before:start-[5px] before:top-0 before:h-full before:border-s before:border-border">
      {label}
    </li>
  );
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function TimelineRow({
  dot,
  children,
}: {
  readonly dot: "asked" | "user" | "auto" | "assistant" | "shot";
  readonly children: ReactNode;
}) {
  return (
    <li className="relative py-1 ps-5 leading-snug before:absolute before:start-[5px] before:top-0 before:h-full before:border-s before:border-border">
      <span
        aria-hidden
        className={cn(
          "absolute start-0 top-[0.45rem] size-[11px] rounded-full border-2",
          dot === "asked" && "border-destructive bg-destructive",
          dot === "user" && "border-foreground/80 bg-background",
          dot === "auto" && "border-dashed border-muted-foreground/60 bg-background",
          dot === "assistant" && "border-muted-foreground/60 bg-muted",
          dot === "shot" && "rounded-xs border-info bg-info/20",
        )}
      />
      <span className="block min-w-0 wrap-anywhere">{children}</span>
    </li>
  );
}

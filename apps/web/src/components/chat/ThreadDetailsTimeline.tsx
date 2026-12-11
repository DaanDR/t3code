import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { turnItemOutputImages } from "@t3tools/client-runtime/work-log/item-detail";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  Columns2Icon,
  Link2Icon,
  MessageCircleQuestionIcon,
} from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";
import type { AssetResource } from "@t3tools/contracts";

import { useOpenLink } from "../../browser/useOpenLink";
import { useAssetUrls } from "../../assets/assetUrls";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { selectMessageImageResources } from "../../session-logic";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { formatShortTimestamp } from "../../timestampFormat";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import { openExpandedImagePreview } from "./ExpandedImageDialog";
import type { ExpandedImageItem } from "./ExpandedImagePreview";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  attachShotsToTurns,
  collectTimelineShots,
  deriveTimelineTurns,
  extractTimelineLinks,
  firstSentence,
  formatGap,
  groupTimelineByDay,
  summarizeMessageText,
  type TimelineDay,
  type TimelineLink,
  type TimelineShot,
  type TimelineShotSourceItem,
  type TimelineSourceMessage,
} from "./threadTimeline.logic";

const MAX_IMAGES_PER_TURN = 3;
const MAX_SHOTS_PER_TURN = 4;
// Mirrors the run statuses the sidebar counts as working.
const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export type TimelineNextStep =
  | { readonly kind: "asked"; readonly text: string; readonly atMs: number }
  | { readonly kind: "approval"; readonly text: string | null; readonly atMs: number }
  | { readonly kind: "running" }
  | { readonly kind: "idle" };

export interface TimelinePullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged" | null;
}

/** A screenshot with its resolved image; `src` is null while the URL loads or when unreadable. */
export interface TimelineShotView extends TimelineShot {
  readonly src: string | null;
}

export type ThreadTimelineMode = "timeline" | "shots";

export interface ThreadTimelineViewProps {
  readonly mode: ThreadTimelineMode;
  readonly agentLabel: string;
  readonly lastAnswer: string | null;
  readonly next: TimelineNextStep;
  readonly pullRequests: ReadonlyArray<TimelinePullRequest>;
  readonly links: ReadonlyArray<TimelineLink>;
  readonly days: ReadonlyArray<TimelineDay>;
  /** Attachment id to image URL; a missing or null entry shows a placeholder. */
  readonly imageUrls: ReadonlyMap<string, string | null>;
  /** Every screenshot, newest first. */
  readonly shots: ReadonlyArray<TimelineShotView>;
  /** Message id to the screenshots shown under that turn, newest first. */
  readonly shotsByTurn: ReadonlyMap<string, ReadonlyArray<TimelineShotView>>;
  readonly nowMs: number;
  readonly formatTime: (ms: number) => string;
  readonly onOpenUrl: (url: string, event: MouseEvent) => void;
  readonly onOpenShot: (key: string) => void;
  readonly onShowShots: () => void;
}

/** The thread at a glance: what happened, what comes next, links, and every turn with its images. */
export function ThreadDetailsTimeline(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<ThreadTimelineMode>("timeline");
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const shell = useQuietThreadShell(ref);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const openLink = useOpenLink(ref);
  // The minute tick is a UTC "YYYY-MM-DDTHH:mm" string.
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  const messages: ReadonlyArray<TimelineSourceMessage> = (projection?.messages ?? []).map(
    (message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      attachments: message.attachments,
      runId: message.runId,
      createdAtMs: DateTime.toEpochMillis(message.createdAt),
    }),
  );
  const turns = deriveTimelineTurns(messages);
  const days = groupTimelineByDay(turns);
  const pullRequests: ReadonlyArray<TimelinePullRequest> = (shell?.pullRequests ?? []).map(
    (link) => ({ number: link.number, url: link.url, state: link.snapshot?.state ?? null }),
  );
  const links = extractTimelineLinks(messages, {
    exclude: pullRequests.map((pr) => pr.url),
    limit: 5,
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
  const shotSourceItems: ReadonlyArray<TimelineShotSourceItem> = toolItems.map((item) => ({
    id: item.id,
    runId: item.runId,
    status: item.status,
    title: item.title,
    toolName: item.toolName,
    viewedImagePath: viewedImagePreviewPath(item.viewedImagePath) ?? null,
    outputImageCount: turnItemOutputImages(item).length,
    atMs: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
  }));
  const outputImagesByItem = new Map<string, ReadonlyArray<AssetResource>>(
    toolItems.map((item) => [item.id, turnItemOutputImages(item)]),
  );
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
    return resource ? [{ shot, resource: resource as AssetResource, fragment: "" }] : [];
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
    if (images.length > 0) openExpandedImagePreview(scopedThreadKey(ref), { images, index });
  };

  const lastAnswer = turns.find((turn) => turn.role === "assistant");
  const question = pending?.userInputs[0]?.questions[0];
  const approval = pending?.approvals[0];
  const running = ACTIVE_RUN_STATUSES.has(shell?.runtime?.status ?? "idle");
  const next: TimelineNextStep = question
    ? {
        kind: "asked",
        text: question.question,
        atMs: Date.parse(pending?.userInputs[0]?.createdAt ?? "") || nowMs,
      }
    : approval
      ? {
          kind: "approval",
          text: approval.detail ?? approval.reason ?? null,
          atMs: Date.parse(approval.createdAt) || nowMs,
        }
      : running
        ? { kind: "running" }
        : { kind: "idle" };

  if (turns.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-timeline-heading"
      title={gt`Timeline`}
      actions={
        shots.length > 0 ? (
          <ToggleGroup
            aria-label={gt`Timeline view`}
            variant="segmented"
            value={[mode]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "timeline" || value === "shots") setMode(value);
            }}
          >
            <Toggle value="timeline">
              <T>Turns</T>
            </Toggle>
            <Toggle value="shots">{gt`Shots ${{ count: shots.length }}`}</Toggle>
          </ToggleGroup>
        ) : null
      }
    >
      <ThreadTimelineView
        mode={shots.length > 0 ? mode : "timeline"}
        agentLabel={
          shell?.runtime?.providerName ?? agentLabelFor(shell?.providerInstanceId, gt`Agent`)
        }
        lastAnswer={lastAnswer ? firstSentence(lastAnswer.text) : null}
        next={next}
        pullRequests={pullRequests}
        links={links}
        days={days}
        imageUrls={imageUrls}
        shots={shots}
        shotsByTurn={shotsByTurn}
        nowMs={nowMs}
        formatTime={(ms) => formatShortTimestamp(new Date(ms).toISOString(), timestampFormat)}
        onOpenUrl={(url, event) => void openLink(url, { event })}
        onOpenShot={openShot}
        onShowShots={() => setMode("shots")}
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
  if (props.mode === "shots") {
    return (
      <div data-thread-details-timeline className="px-1 text-xs">
        <TimelineShotsGrid
          shots={props.shots}
          formatTime={props.formatTime}
          onOpenShot={props.onOpenShot}
        />
      </div>
    );
  }
  return (
    <div data-thread-details-timeline className="flex flex-col gap-2 px-1 text-xs">
      <div className="flex flex-col gap-1.5 rounded-xl border border-border/65 bg-muted/30 p-2.5">
        {props.lastAnswer ? (
          <SummaryRow icon={<CheckIcon className="size-3" />} tone="done">
            {props.lastAnswer}
          </SummaryRow>
        ) : null}
        <NextStepRow next={props.next} agentLabel={props.agentLabel} />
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
        {props.links.map((link) => (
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
      </div>

      <ol
        aria-label={gt`Turns`}
        className="relative ms-1 flex max-h-96 flex-col overflow-y-auto pe-1"
      >
        <TimelineRow dot="now">
          <span className="font-medium text-foreground/90">
            <T>Now</T>
          </span>{" "}
          <span className="text-muted-foreground/70 tabular-nums">
            {props.formatTime(props.nowMs)}
          </span>
        </TimelineRow>
        {props.days.flatMap((day, dayIndex) => [
          <DayHeading
            key={`day:${day.dayStartMs}`}
            dayStartMs={day.dayStartMs}
            nowMs={props.nowMs}
          />,
          // A pending question is the newest event, so it opens the newest day.
          dayIndex === 0 && props.next.kind === "asked" ? (
            <TimelineRow key="asked" dot="asked">
              <span className="font-medium text-destructive">
                {gt`${{ agent: props.agentLabel }} asked`}
              </span>{" "}
              <span className="text-muted-foreground/70 tabular-nums">
                {props.formatTime(props.next.atMs)}
              </span>{" "}
              <span className="text-foreground/80">{props.next.text}</span>
            </TimelineRow>
          ) : null,
          ...day.turns.flatMap((turn) => [
            <TimelineRow key={turn.messageId} dot={turn.role}>
              <span className="line-clamp-2">
                <span
                  className={cn(
                    "font-medium",
                    turn.role === "user" ? "text-foreground" : "text-foreground/80",
                  )}
                >
                  {turn.role === "user" ? gt`You` : props.agentLabel}
                </span>{" "}
                <span className="text-muted-foreground/70 tabular-nums">
                  {props.formatTime(turn.createdAtMs)}
                </span>{" "}
                <span className="text-foreground/80">
                  {summarizeMessageText(turn.text) || gt`(no text)`}
                </span>
                {turn.foldedCount > 0 ? (
                  <span className="ms-1 rounded-full bg-muted px-1.5 text-2xs text-muted-foreground tabular-nums">
                    +{turn.foldedCount}
                  </span>
                ) : null}
              </span>
              {turn.imageAttachments.length > 0 ? (
                <span className="mt-1.5 flex gap-1.5">
                  {turn.imageAttachments.slice(0, MAX_IMAGES_PER_TURN).map((image) => {
                    const url = props.imageUrls.get(image.id) ?? null;
                    return url ? (
                      <button
                        key={image.id}
                        type="button"
                        aria-label={image.name}
                        onClick={(event) => props.onOpenUrl(url, event)}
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
            </TimelineRow>,
            <TimelineShotsRow
              key={`shots:${turn.messageId}`}
              shots={props.shotsByTurn.get(turn.messageId) ?? []}
              formatTime={props.formatTime}
              onOpenShot={props.onOpenShot}
              onShowShots={props.onShowShots}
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

function TimelineShotsRow(props: {
  readonly shots: ReadonlyArray<TimelineShotView>;
  readonly formatTime: (ms: number) => string;
  readonly onOpenShot: (key: string) => void;
  readonly onShowShots: () => void;
}) {
  const gt = useGT();
  const newest = props.shots[0];
  if (!newest) return null;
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
          <ShotThumbnail
            key={shot.key}
            shot={shot}
            className="h-14 w-20"
            onOpen={() => props.onOpenShot(shot.key)}
          />
        ))}
        {hidden > 0 ? (
          <button
            type="button"
            onClick={props.onShowShots}
            className="flex h-14 w-12 items-center justify-center rounded-md border border-border/65 bg-muted text-2xs text-muted-foreground tabular-nums hover:text-foreground"
          >
            +{hidden}
          </button>
        ) : null}
      </span>
    </TimelineRow>
  );
}

function ShotThumbnail(props: {
  readonly shot: TimelineShotView;
  readonly className: string;
  readonly selected?: "before" | "after" | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const label = props.shot.title || gt`Screenshot`;
  if (props.shot.src === null) {
    return (
      <span
        aria-hidden
        className={cn("rounded-md border border-border/65 bg-muted", props.className)}
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={props.selected === undefined ? undefined : props.selected !== null}
      onClick={props.onOpen}
      className={cn(
        "relative shrink-0 overflow-hidden rounded-md border bg-background",
        props.selected ? "border-primary ring-2 ring-primary/40" : "border-border/65",
        props.className,
      )}
    >
      <img
        src={props.shot.src}
        alt={label}
        loading="lazy"
        className="size-full object-cover object-top"
      />
      {props.selected ? (
        <span className="absolute start-1 top-1 rounded bg-primary px-1 text-2xs font-medium text-primary-foreground">
          {props.selected === "before" ? gt`Before` : gt`After`}
        </span>
      ) : null}
    </button>
  );
}

/** Every screenshot as a grid; pick two to compare them with a slider. */
function TimelineShotsGrid(props: {
  readonly shots: ReadonlyArray<TimelineShotView>;
  readonly formatTime: (ms: number) => string;
  readonly onOpenShot: (key: string) => void;
}) {
  const gt = useGT();
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlyArray<string>>([]);
  const [comparing, setComparing] = useState<{
    readonly before: TimelineShotView;
    readonly after: TimelineShotView;
  } | null>(null);
  const readable = props.shots.filter((shot) => shot.src !== null);

  const pick = (shot: TimelineShotView) => {
    if (picked.includes(shot.key)) {
      setPicked(picked.filter((key) => key !== shot.key));
      return;
    }
    const first = props.shots.find((candidate) => candidate.key === picked[0]);
    if (!first) {
      setPicked([shot.key]);
      return;
    }
    // The older shot is the "before", whichever was picked first.
    const [before, after] = first.atMs <= shot.atMs ? [first, shot] : [shot, first];
    setComparing({ before, after });
    setPicked([]);
    setPicking(false);
  };
  const pickedRole = (shot: TimelineShotView): "before" | "after" | null => {
    if (!picking) return null;
    return picked[0] === shot.key ? "before" : null;
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-6 items-center justify-between gap-2 px-1 text-2xs text-muted-foreground">
        <span>
          {picking
            ? picked.length === 0
              ? gt`Pick the first shot`
              : gt`Pick the second shot`
            : gt`Newest first`}
        </span>
        {readable.length >= 2 ? (
          <Button
            variant="ghost-muted"
            size="micro"
            onClick={() => {
              setPicking(!picking);
              setPicked([]);
            }}
          >
            <Columns2Icon className="size-3" aria-hidden />
            {picking ? gt`Cancel` : gt`Compare`}
          </Button>
        ) : null}
      </div>
      <ul
        aria-label={gt`Shots`}
        className="grid max-h-[28rem] grid-cols-2 gap-2 overflow-y-auto pe-1"
      >
        {props.shots.map((shot) => (
          <li key={shot.key} className="flex min-w-0 flex-col gap-1">
            <ShotThumbnail
              shot={shot}
              className="aspect-[4/3] w-full"
              {...(picking ? { selected: pickedRole(shot) } : {})}
              onOpen={() => (picking ? pick(shot) : props.onOpenShot(shot.key))}
            />
            <span className="min-w-0 truncate text-2xs">
              <span className="text-muted-foreground/70 tabular-nums">
                {props.formatTime(shot.atMs)}
              </span>{" "}
              <span className="text-foreground/80">{shot.title}</span>
            </span>
          </li>
        ))}
      </ul>
      {comparing ? (
        <ShotCompareDialog
          before={comparing.before}
          after={comparing.after}
          formatTime={props.formatTime}
          onClose={() => setComparing(null)}
        />
      ) : null}
    </div>
  );
}

function ShotCompareDialog(props: {
  readonly before: TimelineShotView;
  readonly after: TimelineShotView;
  readonly formatTime: (ms: number) => string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [split, setSplit] = useState(50);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            <T>Compare shots</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex justify-between gap-4 text-xs">
              <span className="min-w-0 truncate">
                <span className="font-medium">{gt`Before`}</span>{" "}
                <span className="text-muted-foreground tabular-nums">
                  {props.formatTime(props.before.atMs)}
                </span>{" "}
                <span className="text-muted-foreground">{props.before.title}</span>
              </span>
              <span className="min-w-0 truncate text-end">
                <span className="font-medium">{gt`After`}</span>{" "}
                <span className="text-muted-foreground tabular-nums">
                  {props.formatTime(props.after.atMs)}
                </span>{" "}
                <span className="text-muted-foreground">{props.after.title}</span>
              </span>
            </div>
            <div className="relative mx-auto w-fit overflow-hidden rounded-lg border border-border bg-muted">
              <img
                src={props.after.src ?? undefined}
                alt={props.after.title || gt`After`}
                className="block max-h-[70vh] w-auto max-w-full select-none"
                draggable={false}
              />
              <img
                src={props.before.src ?? undefined}
                alt={props.before.title || gt`Before`}
                className="absolute inset-0 size-full object-contain select-none"
                style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
                draggable={false}
              />
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-background shadow"
                style={{ left: `${split}%` }}
              />
              <input
                type="range"
                min={0}
                max={100}
                value={split}
                aria-label={gt`Before and after split`}
                onChange={(event) => setSplit(Number(event.currentTarget.value))}
                className="absolute inset-0 size-full cursor-ew-resize opacity-0"
              />
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function SummaryRow({
  icon,
  tone,
  children,
}: {
  readonly icon: ReactNode;
  readonly tone: "done" | "next" | "asked";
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

function NextStepRow({ next, agentLabel }: { next: TimelineNextStep; agentLabel: string }) {
  const gt = useGT();
  switch (next.kind) {
    case "asked":
      return (
        <SummaryRow icon={<MessageCircleQuestionIcon className="size-3" />} tone="asked">
          {gt`${{ agent: agentLabel }} is waiting for your answer: ${{ question: next.text }}`}
        </SummaryRow>
      );
    case "approval":
      return (
        <SummaryRow icon={<MessageCircleQuestionIcon className="size-3" />} tone="asked">
          {next.text
            ? gt`Approval needed: ${{ detail: next.text }}`
            : gt`${{ agent: agentLabel }} needs your approval`}
        </SummaryRow>
      );
    case "running":
      return (
        <SummaryRow icon={<ArrowRightIcon className="size-3" />} tone="next">
          {gt`${{ agent: agentLabel }} is working`}
        </SummaryRow>
      );
    case "idle":
      return (
        <SummaryRow icon={<ArrowRightIcon className="size-3" />} tone="next">
          {gt`Your turn`}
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
  readonly dot: "now" | "asked" | "user" | "assistant" | "shot";
  readonly children: ReactNode;
}) {
  return (
    <li className="relative py-1 ps-5 leading-snug before:absolute before:start-[5px] before:top-0 before:h-full before:border-s before:border-border">
      <span
        aria-hidden
        className={cn(
          "absolute start-0 top-[0.45rem] size-[11px] rounded-full border-2",
          dot === "now" && "border-foreground/70 bg-background",
          dot === "asked" && "border-destructive bg-destructive",
          dot === "user" && "border-foreground/80 bg-background",
          dot === "assistant" && "border-muted-foreground/60 bg-muted",
          dot === "shot" && "rounded-xs border-info bg-info/20",
        )}
      />
      <span className="block min-w-0 wrap-anywhere">{children}</span>
    </li>
  );
}

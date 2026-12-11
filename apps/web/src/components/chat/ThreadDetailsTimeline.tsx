import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { ArrowRightIcon, CheckIcon, Link2Icon, MessageCircleQuestionIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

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
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  deriveTimelineTurns,
  extractTimelineLinks,
  firstSentence,
  formatGap,
  groupTimelineByDay,
  summarizeMessageText,
  type TimelineDay,
  type TimelineLink,
  type TimelineSourceMessage,
} from "./threadTimeline.logic";

const MAX_IMAGES_PER_TURN = 3;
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

export interface ThreadTimelineViewProps {
  readonly agentLabel: string;
  readonly lastAnswer: string | null;
  readonly next: TimelineNextStep;
  readonly pullRequests: ReadonlyArray<TimelinePullRequest>;
  readonly links: ReadonlyArray<TimelineLink>;
  readonly days: ReadonlyArray<TimelineDay>;
  /** Attachment id to image URL; a missing or null entry shows a placeholder. */
  readonly imageUrls: ReadonlyMap<string, string | null>;
  readonly nowMs: number;
  readonly formatTime: (ms: number) => string;
  readonly onOpenUrl: (url: string, event: MouseEvent) => void;
}

/** The thread at a glance: what happened, what comes next, links, and every turn with its images. */
export function ThreadDetailsTimeline(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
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
    <ThreadDetailsSection headingId="thread-details-timeline-heading" title={gt`Timeline`}>
      <ThreadTimelineView
        agentLabel={
          shell?.runtime?.providerName ?? agentLabelFor(shell?.providerInstanceId, gt`Agent`)
        }
        lastAnswer={lastAnswer ? firstSentence(lastAnswer.text) : null}
        next={next}
        pullRequests={pullRequests}
        links={links}
        days={days}
        imageUrls={imageUrls}
        nowMs={nowMs}
        formatTime={(ms) => formatShortTimestamp(new Date(ms).toISOString(), timestampFormat)}
        onOpenUrl={(url, event) => void openLink(url, { event })}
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
  readonly dot: "now" | "asked" | "user" | "assistant";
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
        )}
      />
      <span className="block min-w-0 wrap-anywhere">{children}</span>
    </li>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { request } from "@t3tools/client-runtime/rpc";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  closingQuestions,
  selectUnansweredReply,
  sessionStatus,
  turnEnded,
} from "../components/chat/threadWork.logic";
import { connectionAtomRuntime } from "../connection/runtime";

/**
 * Whether a thread's last reply ends on a question. Thread rows carry no message text, so this
 * reads the messages once for every finished turn and keeps only the answer.
 */
const asksInReplyAtom = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:orchestration:asks-in-reply",
  staleTimeMs: Number.POSITIVE_INFINITY,
  idleTtlMs: 30 * 60_000,
  // The end of the turn is part of the key, so a later turn is read again.
  execute: (input: { readonly threadId: ThreadId; readonly completedAt: string }) =>
    request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
      threadId: input.threadId,
      fields: ["messages"],
      acceptPrunedOffWindowMessages: true,
    }).pipe(
      Effect.map((projection) => {
        const reply = selectUnansweredReply(projection);
        return reply !== null && closingQuestions(reply).length > 0;
      }),
    ),
});

type Target = readonly [environmentId: EnvironmentId, threadId: ThreadId, completedAt: string];

const askingThreadKeysAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlySet<string> => {
    const asking = new Set<string>();
    for (const [environmentId, threadId, completedAt] of JSON.parse(key) as Target[]) {
      const asks = get(asksInReplyAtom({ environmentId, input: { threadId, completedAt } }));
      if (AsyncResult.getOrElse(asks, () => false)) {
        asking.add(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
      }
    }
    return asking;
  }).pipe(Atom.withLabel(`environment-data:orchestration:asking-threads:${key}`)),
);

/** The keys of the threads whose finished turn ended on a question the user has not answered. */
export function useAskingThreadKeys(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  const targets = threads.flatMap((thread): Target[] => {
    const completedAt = thread.latestRun?.completedAt ?? null;
    const status = completedAt === null ? null : sessionStatus(thread);
    return completedAt !== null && status !== null && turnEnded(status, thread)
      ? [[thread.environmentId, thread.id, completedAt]]
      : [];
  });
  return useAtomValue(askingThreadKeysAtom(JSON.stringify(targets)));
}

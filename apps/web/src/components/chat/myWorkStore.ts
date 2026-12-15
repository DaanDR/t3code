import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { createMemoryStorage, resolveStorage } from "../../lib/storage";

export interface MyWorkReviewThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly draftId: string;
  readonly kind: "review" | "swarm" | "combined" | "recheck";
  readonly startedAt: string;
}

/** One thread of each kind can run for the same pull request. */
export function reviewThreadKey(kind: MyWorkReviewThread["kind"], url: string): string {
  return `${kind}:${url}`;
}

interface MyWorkStoreState {
  lastLookedAt: string | null;
  /** Keyed by `reviewThreadKey`. */
  reviewThreadsByUrl: Record<string, MyWorkReviewThread>;
  markLooked: (at: string) => void;
  rememberReviewThread: (url: string, thread: MyWorkReviewThread) => void;
}

const MAX_REVIEW_THREADS = 50;

export const useMyWorkStore = create<MyWorkStoreState>()(
  persist(
    (set) => ({
      lastLookedAt: null,
      reviewThreadsByUrl: {},
      markLooked: (at) => set({ lastLookedAt: at }),
      rememberReviewThread: (url, thread) =>
        set((state) => {
          const entries = Object.entries({
            ...state.reviewThreadsByUrl,
            [reviewThreadKey(thread.kind, url)]: thread,
          })
            .sort(([, a], [, b]) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, MAX_REVIEW_THREADS);
          return { reviewThreadsByUrl: Object.fromEntries(entries) };
        }),
    }),
    {
      name: "t3code:my-work:v1",
      storage: createJSONStorage(() => {
        try {
          return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
        } catch {
          return createMemoryStorage();
        }
      }),
      version: 2,
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Partial<MyWorkStoreState>;
        if (version >= 2) return state as MyWorkStoreState;
        const byUrl = state.reviewThreadsByUrl ?? {};
        return {
          ...state,
          reviewThreadsByUrl: Object.fromEntries(
            Object.entries(byUrl).map(([url, thread]) => [
              reviewThreadKey(thread.kind, url),
              thread,
            ]),
          ),
        } as MyWorkStoreState;
      },
      partialize: (state) => ({
        lastLookedAt: state.lastLookedAt,
        reviewThreadsByUrl: state.reviewThreadsByUrl,
      }),
    },
  ),
);

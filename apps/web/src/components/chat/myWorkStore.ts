import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { createMemoryStorage, resolveStorage } from "../../lib/storage";

export interface MyWorkReviewThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly draftId: string;
  readonly kind: "review" | "swarm";
  readonly startedAt: string;
}

interface MyWorkStoreState {
  lastLookedAt: string | null;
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
          const entries = Object.entries({ ...state.reviewThreadsByUrl, [url]: thread })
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
      version: 1,
      partialize: (state) => ({
        lastLookedAt: state.lastLookedAt,
        reviewThreadsByUrl: state.reviewThreadsByUrl,
      }),
    },
  ),
);

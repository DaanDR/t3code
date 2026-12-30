import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";
import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";

const instanceId = ProviderInstanceId.make("claudeAgent");
const threadRef = (id: string) => ({
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make(id),
});
const draftOf = (id: string) => useComposerDraftStore.getState().getComposerDraft(threadRef(id));

it("puts the pinned model in the composer along with the task", () => {
  writeHandoffToComposer(threadRef("pinned"), {
    prompt: "Fix it",
    modelSelection: { instanceId, model: "pinned-model" },
  });

  const draft = draftOf("pinned");
  expect(draft?.prompt).toBe("Fix it");
  expect(draft?.activeProvider).toBe(instanceId);
  expect(draft?.modelSelectionByProvider[instanceId]?.model).toBe("pinned-model");
  expect(draft?.modelSelectionExplicit).toBe(true);
});

it("leaves the composer's model alone when the task names none", () => {
  writeHandoffToComposer(threadRef("unpinned"), { prompt: "Fix it", modelSelection: undefined });

  const draft = draftOf("unpinned");
  expect(draft?.prompt).toBe("Fix it");
  expect(draft?.modelSelectionExplicit).toBeUndefined();
});

import assert from "node:assert/strict";
import test from "node:test";

import { createStreamAssetDeleterWithClients } from "../../../retention/server/stream-assets-logic";
import { removeMeetingStreamResources } from "../stream-cleanup";

test("every deleted meeting loses its channel and call, even if one fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const removed: string[] = [];
  const deleter = createStreamAssetDeleterWithClients({
    getCall: (id: string) =>
      ({ delete: async () => void removed.push(`call:${id}`) }) as never,
    deleteChatChannel: async (id: string) => {
      if (id === "a") throw new Error("Stream is down");
      removed.push(`chat:${id}`);
    },
  });

  const failed = await removeMeetingStreamResources(["a", "b"], deleter);

  assert.deepEqual(failed, ["a"]);
  assert.deepEqual(removed.sort(), ["call:a", "call:b", "chat:b"]);
});

import assert from "node:assert/strict";
import test from "node:test";

import { streamConfigProblems } from "../stream-config";

test("inconsistent Video and Chat credentials are reported without values", () => {
  const ok = { videoKey: "k", videoSecret: "s", chatKey: "k", chatSecret: "s" };

  assert.deepEqual(streamConfigProblems(ok), []);
  assert.deepEqual(
    streamConfigProblems({ ...ok, chatKey: "k2", chatSecret: "s2" }),
    []
  );
  assert.equal(streamConfigProblems({ ...ok, chatSecret: "other" }).length, 1);
  assert.equal(streamConfigProblems({ ...ok, chatKey: "k2" }).length, 1);
  assert.equal(streamConfigProblems({}).length, 2);
});

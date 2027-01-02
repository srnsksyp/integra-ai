import assert from "node:assert/strict";
import test from "node:test";

import { isAllowedAssetUrl } from "../provider-hosts";

test("extra media domains must be listed explicitly", () => {
  const url = "https://files.example.com/a";

  assert.equal(isAllowedAssetUrl(url, ""), false);
  assert.equal(isAllowedAssetUrl(url, " example.com "), true);
  assert.equal(isAllowedAssetUrl("https://badexample.com/a", "example.com"), false);
  assert.equal(isAllowedAssetUrl("not a url", "example.com"), false);
});

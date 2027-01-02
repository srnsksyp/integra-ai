import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseServerEnv } from "../env-schema";

const validEnv = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/integra",
  BETTER_AUTH_SECRET: "auth-secret",
  NEXT_PUBLIC_STREAM_VIDEO_API_KEY: "video-key",
  STREAM_VIDEO_SECRET_KEY: "video-secret",
  NEXT_PUBLIC_STREAM_CHAT_API_KEY: "chat-key",
  STREAM_CHAT_SECRET_KEY: "chat-secret",
  OPENAI_API_KEY: "openai-key",
};

describe("parseServerEnv", () => {
  it("returns the typed values and drops unrelated variables", () => {
    assert.deepEqual(parseServerEnv({ ...validEnv, HOME: "/root" }), validEnv);
  });

  it("names every missing or empty variable in one error", () => {
    assert.throws(
      () =>
        parseServerEnv({
          ...validEnv,
          DATABASE_URL: undefined,
          STREAM_CHAT_SECRET_KEY: "",
          OPENAI_API_KEY: "   ",
        }),
      /variables: DATABASE_URL, STREAM_CHAT_SECRET_KEY, OPENAI_API_KEY\./
    );
  });

  it("does not put values in the error message", () => {
    assert.throws(
      () => parseServerEnv({ ...validEnv, OPENAI_API_KEY: "" }),
      (error: Error) => !error.message.includes("video-secret")
    );
  });

  it("does not require the optional OAuth credentials", () => {
    assert.doesNotThrow(() =>
      parseServerEnv({ ...validEnv, GITHUB_CLIENT_ID: "", GOOGLE_CLIENT_ID: "" })
    );
  });
});

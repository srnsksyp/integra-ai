import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/** Lowest versions this project may resolve to. Raise, never lower. */
const FLOORS: Record<string, string> = {
  next: "15.5.31",
  react: "19.3.1",
  "react-dom": "19.3.1",
  "better-auth": "1.7.32",
  "drizzle-orm": "0.45.4",
  inngest: "3.54.2",
  "@trpc/server": "11.37.2",
  "@trpc/client": "11.37.2",
  "@stream-io/node-sdk": "0.7.64",
  "@stream-io/video-react-sdk": "1.48.2",
  "stream-chat": "9.56.2",
  zod: "4.6.7",
};

const parts = (version: string) => version.split("-")[0].split(".").map(Number);

function isAtLeast(version: string, floor: string) {
  const [a, b] = [parts(version), parts(floor)];
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

test("the lockfile does not go back below the patched versions", () => {
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));

  for (const [name, floor] of Object.entries(FLOORS)) {
    const version = packages[`node_modules/${name}`]?.version;
    assert.ok(version && isAtLeast(version, floor), `${name} ${version} < ${floor}`);
  }
});

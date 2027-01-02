import assert from "node:assert/strict";
import test from "node:test";
import { DrizzleQueryError } from "drizzle-orm";

import { clientSafeMessage, isUniqueViolation } from "../db-errors";

test("a unique violation is found on the driver error and through Drizzle's wrapper", () => {
  const driver = Object.assign(new Error("duplicate"), { code: "23505" });

  assert.ok(isUniqueViolation(driver));
  assert.ok(isUniqueViolation(new DrizzleQueryError("insert", [], driver)));
  assert.equal(isUniqueViolation(new Error("other")), false);
  assert.equal(isUniqueViolation(null), false);
});

test("SQL and parameters are not passed to clients", () => {
  const query = new DrizzleQueryError('insert into "user"', ["secret"], new Error("x"));
  const wrapped = new Error(query.message, { cause: query });

  assert.equal(clientSafeMessage(query), "Internal server error");
  assert.equal(clientSafeMessage(wrapped), "Internal server error");
  assert.equal(clientSafeMessage(new Error("Meeting not found")), "Meeting not found");
});

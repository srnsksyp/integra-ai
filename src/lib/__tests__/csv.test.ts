import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { escapeCsvCell, serializeCsv } from "../csv";
import {
  buildUsageCsv,
  buildUsageCsvFilename,
} from "@/modules/dashboard/server/usage-telemetry";

describe("CSV serialization (#364)", () => {
  it("outputs header-only CSV for empty datasets", () => {
    const csv = buildUsageCsv([]);
    assert.strictEqual(
      csv,
      '"Timestamp","Meeting ID","Pipeline","Model","Prompt tokens","Completion tokens","Total tokens","Latency (ms)","Estimated cost (USD)","Status","Retries"'
    );
  });

  it("escapes commas, quotes, newlines, and preserves Unicode", () => {
    const csv = serializeCsv(
      [
        { key: "name", header: "Name" },
        { key: "note", header: "Note" },
      ],
      [
        {
          name: 'Alpha, "Beta"',
          note: "Line 1\nLine 2 — café 🚀",
        },
      ]
    );

    assert.strictEqual(
      csv,
      '"Name","Note"\r\n"Alpha, ""Beta""","Line 1\nLine 2 — café 🚀"'
    );
  });

  it("neutralizes spreadsheet formula-injection prefixes", () => {
    assert.strictEqual(escapeCsvCell("=CMD('calc')"), `"'=CMD('calc')"`);
    assert.strictEqual(escapeCsvCell("+1+2"), `"'+\x31+2"`.replace("\x31", "1"));
    assert.strictEqual(escapeCsvCell("-10"), `"'-10"`);
    assert.strictEqual(escapeCsvCell("@SUM(A1:A2)"), `"'@SUM(A1:A2)"`);
    assert.strictEqual(escapeCsvCell("\tfoo"), `"'\tfoo"`);
  });

  it("serializes usage metadata rows with missing meetingId and null token/cost fields safely", () => {
    const csv = buildUsageCsv([
      {
        createdAt: new Date("2026-12-30T10:15:30.000Z"),
        meetingId: "mtg_123",
        pipeline: "summary",
        model: "gpt-4o",
        promptTokens: 2_000,
        completionTokens: 500,
        totalTokens: 2_500,
        latencyMs: 1_420,
        estimatedCostUsdMicros: 10_000,
        status: "succeeded",
        retryCount: 0,
      },
      {
        createdAt: "2026-12-30T11:00:00.000Z",
        meetingId: null,
        pipeline: "ask_ai",
        model: "=custom-model",
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        latencyMs: 850,
        estimatedCostUsdMicros: null,
        status: "failed",
        retryCount: 2,
      },
    ]);

    const lines = csv.split("\r\n");
    assert.strictEqual(lines.length, 3);
    assert.strictEqual(
      lines[1],
      '"2026-12-30T10:15:30.000Z","mtg_123","summary","gpt-4o","2000","500","2500","1420","0.010000","succeeded","0"'
    );
    assert.strictEqual(
      lines[2],
      '"2026-12-30T11:00:00.000Z","","ask_ai","\'=custom-model","","","","850","","failed","2"'
    );
  });

  it("generates deterministic owner-facing filenames", () => {
    const fixedNow = new Date("2026-12-31T12:00:00.000Z");
    assert.strictEqual(
      buildUsageCsvFilename(
        "2026-12-24T08:00:00.000Z", "2026-12-31T07:59:59.999Z", fixedNow,
        { localFrom: "2026-12-24", localTo: "2026-12-30" }
      ),
      "integra-ai-usage-2026-12-24-to-2026-12-30.csv"
    );
    assert.strictEqual(
      buildUsageCsvFilename(null, null, fixedNow),
      "integra-ai-usage-2026-12-31.csv"
    );
    assert.strictEqual(
      buildUsageCsvFilename("2026-12-01", "2026-12-31", fixedNow),
      "integra-ai-usage-2026-12-01-to-2026-12-31.csv"
    );
  });
});

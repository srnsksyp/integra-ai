import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AI_MODEL_PRICING,
  estimateAiCostMicros,
  formatUsdMicros,
  getAiModelPricing,
  isKnownAiModelPricing,
  microsToUsdDecimalString,
} from "../ai-pricing";

describe("AI pricing engine (#364)", () => {
  it("documents official pricing metadata for gpt-4o and gpt-4o-mini", () => {
    for (const model of ["gpt-4o", "gpt-4o-mini"]) {
      const pricing = getAiModelPricing(model);
      assert.ok(pricing);
      assert.ok(pricing.source.startsWith("https://developers.openai.com/api/docs/models/"));
      assert.ok(pricing.verifiedAt.length > 0);
      assert.ok(AI_MODEL_PRICING[model]);
    }
  });

  it("computes zero cost for zero tokens on known models", () => {
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", { promptTokens: 0, completionTokens: 0 }),
      0
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", { promptTokens: 0, completionTokens: 0 }),
      0
    );
  });

  it("computes input-only and output-only usage accurately", () => {
    // gpt-4o: $2.50 / 1M input (2.5 micros/token), $10.00 / 1M output (10 micros/token)
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", { promptTokens: 1_000, completionTokens: 0 }),
      2_500
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", { promptTokens: 0, completionTokens: 1_000 }),
      10_000
    );

    // gpt-4o-mini: $0.15 / 1M input (0.15 micros/token), $0.60 / 1M output (0.60 micros/token)
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", { promptTokens: 1_000, completionTokens: 0 }),
      150
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", { promptTokens: 0, completionTokens: 1_000 }),
      600
    );
  });

  it("supports combined usage and dated OpenAI snapshot aliases", () => {
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", {
        promptTokens: 2_000,
        completionTokens: 500,
      }),
      10_000
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-2024-08-06", {
        promptTokens: 2_000,
        completionTokens: 500,
      }),
      10_000
    );
    assert.strictEqual(
      estimateAiCostMicros("  GPT-4O-MINI-2024-07-18  ", {
        promptTokens: 4_000,
        completionTokens: 1_000,
      }),
      1_200
    );
  });

  it("charges the reduced rate only for the cached subset of prompt tokens", () => {
    const usage = { promptTokens: 2_000, completionTokens: 500, cachedTokens: 1_200 };
    assert.strictEqual(estimateAiCostMicros("gpt-4o", usage), 8_500);
    assert.strictEqual(estimateAiCostMicros("gpt-4o-mini", usage), 510);
    assert.strictEqual(estimateAiCostMicros("gpt-4o", { ...usage, cachedTokens: 2_001 }), null);
    assert.strictEqual(estimateAiCostMicros("gpt-4o", { ...usage, cachedTokens: -1 }), null);
  });

  it("treats inherited object keys as unknown models", () => {
    for (const name of ["constructor", "__proto__"]) {
      assert.strictEqual(getAiModelPricing(name), null);
      assert.strictEqual(estimateAiCostMicros(name, { promptTokens: 5, completionTokens: 2 }), 0);
    }
  });

  it("falls back safely to 0 for unknown custom models when usage is valid", () => {
    assert.strictEqual(isKnownAiModelPricing("custom-fine-tune-v1"), false);
    assert.strictEqual(
      estimateAiCostMicros("custom-fine-tune-v1", {
        promptTokens: 1_500,
        completionTokens: 500,
      }),
      0
    );
  });

  it("applies half-up integer rounding without premature per-component rounding", () => {
    // 3 * 0.15 = 0.45 micros -> rounds to 0
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", {
        promptTokens: 3,
        completionTokens: 0,
      }),
      0
    );
    // 4 * 0.15 = 0.60 micros -> rounds to 1
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", {
        promptTokens: 4,
        completionTokens: 0,
      }),
      1
    );
    // Combined: 1 * 0.15 + 1 * 0.60 = 0.75 micros -> rounds to 1
    // (Premature rounding of 0.15 -> 0 and 0.60 -> 1 works here, whereas
    // 3 * 0.15 (0.45) + 1 * 0.60 (0.60) = 1.05 -> 1;
    // 2 * 0.15 (0.30) + 2 * 0.60 (1.20) = 1.50 -> rounds half-up to 2)
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o-mini", {
        promptTokens: 2,
        completionTokens: 2,
      }),
      2
    );
  });

  it("handles large valid token counts deterministically without float drift", () => {
    const usage = {
      promptTokens: 123_456_789,
      completionTokens: 98_765_432,
    };
    const first = estimateAiCostMicros("gpt-4o", usage);
    const second = estimateAiCostMicros("gpt-4o", usage);
    // (123_456_789 * 2_500_000 + 98_765_432 * 10_000_000 + 500_000) / 1_000_000
    // = 308_641_972.5 + 987_654_320 = 1_296_296_292.5 -> 1_296_296_293
    assert.strictEqual(first, 1_296_296_293);
    assert.strictEqual(second, first);
  });

  it("returns null for missing or invalid usage metadata", () => {
    assert.strictEqual(estimateAiCostMicros("gpt-4o", null), null);
    assert.strictEqual(estimateAiCostMicros("gpt-4o", undefined), null);
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", { promptTokens: -1, completionTokens: 10 }),
      null
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", {
        promptTokens: Number.NaN,
        completionTokens: 10,
      }),
      null
    );
    assert.strictEqual(
      estimateAiCostMicros("gpt-4o", {
        promptTokens: 10.5,
        completionTokens: 10,
      }),
      null
    );
  });

  it("formats micro-USD values cleanly without collapsing small positive costs to $0.00", () => {
    assert.strictEqual(microsToUsdDecimalString(null), "");
    assert.strictEqual(microsToUsdDecimalString(0), "0.000000");
    assert.strictEqual(microsToUsdDecimalString(1_250), "0.001250");

    assert.strictEqual(formatUsdMicros(null), "—");
    assert.strictEqual(formatUsdMicros(0), "$0.00");
    assert.strictEqual(formatUsdMicros(42), "$0.000042");
    assert.strictEqual(formatUsdMicros(500), "$0.0005");
    assert.strictEqual(formatUsdMicros(12_500), "$0.0125");
    assert.strictEqual(formatUsdMicros(1_250_000), "$1.25");
  });
});

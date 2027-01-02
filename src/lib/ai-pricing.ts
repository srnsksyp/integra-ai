/**
 * Pure, deterministic AI model pricing calculator in integer micro-USD
 * (1 USD = 1,000,000 micro-USD).
 *
 * Pricing source: OpenAI API standard-tier pricing
 * https://developers.openai.com/api/docs/pricing
 * Verified: 2026-12-31
 */

export interface AiModelPricing {
  /** Input rate in micro-USD per 1,000,000 tokens (e.g. $2.50 => 2_500_000). */
  readonly inputMicroUsdPerMillionTokens: number;
  readonly cachedInputMicroUsdPerMillionTokens: number;
  /** Output rate in micro-USD per 1,000,000 tokens (e.g. $10.00 => 10_000_000). */
  readonly outputMicroUsdPerMillionTokens: number;
  readonly source: string;
  readonly verifiedAt: string;
}

const TOKENS_PER_MILLION = BigInt(1_000_000);
const HALF_MILLION = TOKENS_PER_MILLION / BigInt(2);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const GPT_4O_PRICING: AiModelPricing = {
  inputMicroUsdPerMillionTokens: 2_500_000,
  cachedInputMicroUsdPerMillionTokens: 1_250_000,
  outputMicroUsdPerMillionTokens: 10_000_000,
  source: "https://developers.openai.com/api/docs/models/gpt-4o",
  verifiedAt: "2026-12-31",
};

const GPT_4O_MINI_PRICING: AiModelPricing = {
  inputMicroUsdPerMillionTokens: 150_000,
  cachedInputMicroUsdPerMillionTokens: 75_000,
  outputMicroUsdPerMillionTokens: 600_000,
  source: "https://developers.openai.com/api/docs/models/gpt-4o-mini",
  verifiedAt: "2026-12-31",
};

export const AI_MODEL_PRICING: Readonly<Record<string, AiModelPricing>> = {
  "gpt-4o": GPT_4O_PRICING,
  "gpt-4o-2024-08-06": GPT_4O_PRICING,
  "gpt-4o-2024-11-20": GPT_4O_PRICING,
  "gpt-4o-mini": GPT_4O_MINI_PRICING,
  "gpt-4o-mini-2024-07-18": GPT_4O_MINI_PRICING,
};

export interface TokenUsageInput {
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
}

export function normalizeModelIdentifier(model: string): string {
  return model.trim().toLowerCase();
}

export function getAiModelPricing(model: string): AiModelPricing | null {
  if (typeof model !== "string") return null;
  const normalized = normalizeModelIdentifier(model);
  return Object.hasOwn(AI_MODEL_PRICING, normalized)
    ? AI_MODEL_PRICING[normalized]
    : null;
}

export function isKnownAiModelPricing(model: string): boolean {
  return getAiModelPricing(model) !== null;
}

function isValidNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

/**
 * Estimates total AI request cost in integer micro-USD using exact BigInt
 * rational arithmetic with half-up rounding applied once at the end.
 *
 * Returns:
 * - `null` when token usage metadata is missing or invalid (so unknown
 *   consumption is never misrepresented as verified zero).
 * - `0` when token usage is valid for an unknown custom model.
 * - Non-negative safe integer micro-USD for known models.
 */
export function estimateAiCostMicros(
  model: string,
  usage: TokenUsageInput | null | undefined
): number | null {
  if (
    !usage ||
    !isValidNonNegativeSafeInt(usage.promptTokens) ||
    !isValidNonNegativeSafeInt(usage.completionTokens)
  ) {
    return null;
  }

  const { cachedTokens = 0 } = usage;
  if (!isValidNonNegativeSafeInt(cachedTokens) || cachedTokens > usage.promptTokens) {
    return null;
  }

  const pricing = getAiModelPricing(model);
  if (!pricing) {
    return 0;
  }

  const numerator =
    BigInt(usage.promptTokens - cachedTokens) * BigInt(pricing.inputMicroUsdPerMillionTokens) +
    BigInt(cachedTokens) * BigInt(pricing.cachedInputMicroUsdPerMillionTokens) +
    BigInt(usage.completionTokens) * BigInt(pricing.outputMicroUsdPerMillionTokens);

  const micros = (numerator + HALF_MILLION) / TOKENS_PER_MILLION;

  if (micros > MAX_SAFE_BIGINT) {
    return null;
  }

  return Number(micros);
}

/**
 * Formats integer micro-USD as an exact 6-decimal USD string (without `$`)
 * using pure integer arithmetic for CSV exports and precise displays.
 */
export function microsToUsdDecimalString(
  micros: number | null | undefined
): string {
  if (
    micros === null ||
    micros === undefined ||
    !Number.isFinite(micros) ||
    !Number.isSafeInteger(micros) ||
    micros < 0
  ) {
    return "";
  }

  const value = BigInt(micros);
  const whole = value / TOKENS_PER_MILLION;
  const fractional = (value % TOKENS_PER_MILLION).toString().padStart(6, "0");
  return `${whole.toString()}.${fractional}`;
}

/**
 * Formats integer micro-USD for UI display without collapsing small non-zero
 * costs into misleading `$0.00` strings.
 */
export function formatUsdMicros(micros: number | null | undefined): string {
  if (
    micros === null ||
    micros === undefined ||
    !Number.isFinite(micros) ||
    !Number.isSafeInteger(micros) ||
    micros < 0
  ) {
    return "—";
  }

  if (micros === 0) {
    return "$0.00";
  }

  const exact = microsToUsdDecimalString(micros);
  const [whole, frac] = exact.split(".");

  if (micros < 10_000) {
    const trimmed = frac.replace(/0+$/, "");
    const padded = trimmed.length < 4 ? trimmed.padEnd(4, "0") : trimmed;
    return `$${whole}.${padded}`;
  }

  if (micros < 1_000_000) {
    const fourDecimals = frac.slice(0, 4).replace(/0+$/, "");
    const padded = fourDecimals.length < 2 ? fourDecimals.padEnd(2, "0") : fourDecimals;
    return `$${whole}.${padded}`;
  }

  const twoDecimals = frac.slice(0, 2);
  return `$${Number(whole).toLocaleString("en-US")}.${twoDecimals}`;
}

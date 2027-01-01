/** Ownership is checked independently before exposing any meeting state. */
export function regenerationEligibility(meeting: {
  status: string;
  transcriptUrl: string | null;
  transcriptPurgedAt: unknown;
  redactedAt: unknown;
}): "eligible" | "conflict" | "unavailable" {
  if (meeting.status === "processing") return "conflict";
  if (meeting.status !== "completed" || !meeting.transcriptUrl?.trim() ||
      meeting.transcriptPurgedAt || meeting.redactedAt) return "unavailable";
  return "eligible";
}

/**
 * Dispatch a claimed run. The rollback must condition on the precise run ID,
 * so an ambiguous send failure cannot undo a newer generation.
 */
export async function dispatchClaimedSummary(
  dispatch: () => Promise<unknown>,
  rollback: () => Promise<unknown>
): Promise<boolean> {
  try {
    await dispatch();
    return true;
  } catch {
    await rollback();
    return false;
  }
}

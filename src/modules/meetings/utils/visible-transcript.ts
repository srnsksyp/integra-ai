// Disabled queries can still contain the previous successful response.
export function hasVisibleTranscript(meeting: {
  hasTranscript: boolean;
  transcriptPurgedAt: Date | string | null;
  redactedAt: Date | string | null;
}) {
  return meeting.hasTranscript && !meeting.transcriptPurgedAt && !meeting.redactedAt;
}

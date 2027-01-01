import type { SummaryStyle } from "./summary-templates";

/** Legacy queued events may omit runId and summaryStyle. */
export interface SummaryProcessingEvent {
  meetingId: string;
  transcriptUrl: string;
  summaryStyle?: SummaryStyle;
  runId?: string;
}

import { and, eq, inArray, lt } from "drizzle-orm";
import JSONL from "jsonl-parse-stringify";
import { createAgent, openai, TextMessage } from "@inngest/agent-kit";

import { db } from "@/db";
import { agents, meetings, user } from "@/db/schema";
import { inngest } from "@/inngest/client";
import {
  decideStaleActiveAction,
  decideStaleProcessingAction,
  STALE_ACTIVE_THRESHOLD_MS,
  STALE_PROCESSING_THRESHOLD_MS,
  SUMMARY_FAILURE_MESSAGE,
} from "@/inngest/stale-recovery";
import { streamVideo } from "@/lib/stream-video";

import { StreamTranscriptItem } from "@/modules/meetings/types";
import { buildMeetingAgentInstructions } from "@/modules/meetings/utils/build-meeting-agent-instructions";

export { SUMMARY_FAILURE_MESSAGE };

const summarizerInstructions = `
        You are an expert summarizer. You write readable, concise, simple content. You are given a transcript of a meeting and you need to summarize it.

        Use the following markdown structure for every output:

        ### Overview
        Provide a detailed, engaging summary of the session's content. Focus on major features, user workflows, and any key takeaways. Write in a narrative style, using full sentences. Highlight unique or powerful aspects of the product, platform, or discussion.

        ### Notes
        Break down key content into thematic sections with timestamp ranges. Each section should summarize key points, actions, or demos in bullet format.

        Example:
        #### Section Name
        - Main point or demo shown here
        - Another key insight or interaction
        - Follow-up tool or explanation provided

        #### Next Section
        - Feature X automatically does Y
        - Mention of integration with Z
    `.trim();

export const meetingsProcessing = inngest.createFunction(
  {
    id: "meetings/processing",
    onFailure: async ({ event, error }) => {
      console.error("Meeting summary generation failed", {
        meetingId: event.data.event.data.meetingId,
        error: error instanceof Error ? error.message : String(error),
      });

      await db
        .update(meetings)
        .set({ status: "cancelled", summary: SUMMARY_FAILURE_MESSAGE })
        .where(
          and(
            eq(meetings.id, event.data.event.data.meetingId),
            eq(meetings.status, "processing")
          )
        );
    },
  },
  { event: "meetings/processing" },
  async ({ event, step }) => {
    const response = await step.run("fetch-transcript", async () => {
      const result = await fetch(event.data.transcriptUrl);
      if (!result.ok) {
        throw new Error(`Transcript fetch failed with status ${result.status}`);
      }
      const text = await result.text();
      if (!text.trim()) throw new Error("Transcript response was empty");
      return text;
    });

    const transcript = await step.run("parse-transcript", async () => {
      const parsed = JSONL.parse<StreamTranscriptItem>(response);
      if (!parsed.length) throw new Error("Transcript contained no entries");
      return parsed;
    });

    const transcriptWithSpeakers = await step.run("add-speakers", async () => {
      const speakerIds = [
        ...new Set(transcript.map((item) => item.speaker_id)),
      ];

      const userSpeakers = await db
        .select()
        .from(user)
        .where(inArray(user.id, speakerIds))
        .then((users) =>
          users.map((user) => ({
            ...user,
          }))
        );

      const agentSpeakers = await db
        .select()
        .from(agents)
        .where(inArray(agents.id, speakerIds))
        .then((agents) =>
          agents.map((agent) => ({
            ...agent,
          }))
        );

      const speakers = [...userSpeakers, ...agentSpeakers];

      return transcript.map((item) => {
        const speaker = speakers.find(
          (speaker) => speaker.id === item.speaker_id
        );

        if (!speaker) {
          return {
            ...item,
            user: {
              name: "Unknown",
            },
          };
        }

        return {
          ...item,
          user: {
            name: speaker.name,
          },
        };
      });
    });

    const meetingContext = await step.run("load-meeting-context", async () => {
      const [meeting] = await db
        .select({ name: meetings.name, agenda: meetings.agenda })
        .from(meetings)
        .where(eq(meetings.id, event.data.meetingId));

      return meeting ?? null;
    });

    const summarizer = createAgent({
      name: "summarizer",
      system: buildMeetingAgentInstructions(
        summarizerInstructions,
        meetingContext?.name ?? "",
        meetingContext?.agenda
      ),
      model: openai({ model: "gpt-4o", apiKey: process.env.OPENAI_API_KEY }),
    });

    const { output } = await summarizer.run(
      "Summarize the following transcript: " +
        JSON.stringify(transcriptWithSpeakers)
    );

    await step.run("save-summary", async () => {
      await db
        .update(meetings)
        .set({
          summary: (output[0] as TextMessage).content as string,
          status: "completed",
        })
        .where(
          and(
            eq(meetings.id, event.data.meetingId),
            eq(meetings.status, "processing")
          )
        );
    });
  }
);

export const reconcileStaleMeetings = inngest.createFunction(
  { id: "meetings/reconcile-stale" },
  { cron: "*/15 * * * *" },
  async ({ step }) => {
    const now = new Date();
    const activeCutoff = new Date(now.getTime() - STALE_ACTIVE_THRESHOLD_MS);
    const processingCutoff = new Date(
      now.getTime() - STALE_PROCESSING_THRESHOLD_MS
    );

    const staleActiveCandidates = await step.run(
      "find-stale-active-meetings",
      async () => {
        return db
          .select({
            id: meetings.id,
            startedAt: meetings.startedAt,
            updatedAt: meetings.updatedAt,
            transcriptUrl: meetings.transcriptUrl,
          })
          .from(meetings)
          .where(
            and(
              eq(meetings.status, "active"),
              lt(meetings.updatedAt, activeCutoff)
            )
          );
      }
    );

    let reconciledActive = 0;
    for (const meeting of staleActiveCandidates) {
      const callState = await step.run(
        `check-stream-call-${meeting.id}`,
        async () => {
          try {
            const response = await streamVideo.video
              .call("default", meeting.id)
              .get();
            const endedAt = response?.call?.ended_at ?? null;
            const participants = response?.call?.session?.participants ?? [];
            return {
              callEnded: Boolean(endedAt),
              activeParticipants: Array.isArray(participants)
                ? participants.length
                : 0,
            };
          } catch {
            return { callEnded: true, activeParticipants: 0 };
          }
        }
      );

      const decision = decideStaleActiveAction({
        startedAt: meeting.startedAt,
        updatedAt: meeting.updatedAt,
        transcriptUrl: meeting.transcriptUrl,
        callEnded: callState.callEnded,
        activeParticipants: callState.activeParticipants,
        now,
      });

      if (decision.action === "transition_processing") {
        await step.run(`reconcile-active-processing-${meeting.id}`, async () => {
          await db
            .update(meetings)
            .set({ status: "processing", endedAt: now, updatedAt: now })
            .where(
              and(eq(meetings.id, meeting.id), eq(meetings.status, "active"))
            );
        });
        reconciledActive += 1;
      } else if (decision.action === "cancel") {
        await step.run(`reconcile-active-cancel-${meeting.id}`, async () => {
          await db
            .update(meetings)
            .set({
              status: "cancelled",
              summary: decision.summary,
              endedAt: now,
              updatedAt: now,
            })
            .where(
              and(eq(meetings.id, meeting.id), eq(meetings.status, "active"))
            );
        });
        reconciledActive += 1;
      }
    }

    const staleProcessingCandidates = await step.run(
      "find-stale-processing-meetings",
      async () => {
        return db
          .select({
            id: meetings.id,
            endedAt: meetings.endedAt,
            updatedAt: meetings.updatedAt,
            transcriptUrl: meetings.transcriptUrl,
            summary: meetings.summary,
          })
          .from(meetings)
          .where(
            and(
              eq(meetings.status, "processing"),
              lt(meetings.updatedAt, processingCutoff)
            )
          );
      }
    );

    let reconciledProcessing = 0;
    for (const meeting of staleProcessingCandidates) {
      const decision = decideStaleProcessingAction({
        endedAt: meeting.endedAt,
        updatedAt: meeting.updatedAt,
        transcriptUrl: meeting.transcriptUrl,
        summary: meeting.summary,
        now,
      });

      if (decision.action === "complete") {
        await step.run(`reconcile-processing-complete-${meeting.id}`, async () => {
          await db
            .update(meetings)
            .set({ status: "completed", updatedAt: now })
            .where(
              and(
                eq(meetings.id, meeting.id),
                eq(meetings.status, "processing")
              )
            );
        });
        reconciledProcessing += 1;
      } else if (
        decision.action === "mark_retryable_failure" ||
        decision.action === "cancel_no_transcript"
      ) {
        await step.run(`reconcile-processing-fail-${meeting.id}`, async () => {
          await db
            .update(meetings)
            .set({
              status: "cancelled",
              summary: decision.summary,
              updatedAt: now,
            })
            .where(
              and(
                eq(meetings.id, meeting.id),
                eq(meetings.status, "processing")
              )
            );
        });
        reconciledProcessing += 1;
      }
    }

    return { reconciledActive, reconciledProcessing };
  }
);

"use client";

import { useQuery } from "@tanstack/react-query";

import { useTRPC } from "@/trpc/client";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { getBlockedMeetingState } from "../../utils/meeting-join-state";
import { CallProvider } from "../components/call-provider";

interface Props {
  meetingId: string;
}

export const CallView = ({ meetingId }: Props) => {
  const trpc = useTRPC();
  const { data, isFetching, isError, isFetchedAfterMount } = useQuery(
    trpc.meetings.getOne.queryOptions({ id: meetingId }, { refetchOnMount: "always", refetchOnWindowFocus: "always", staleTime: 0 })
  );

  if (isFetching || !isFetchedAfterMount || !data || isError) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-zinc-950 p-4 text-white">
        <section role="status">
          <p>{isError ? "Unable to verify meeting status." : "Checking meeting status…"}</p>
          <Link href="/meetings">Back to meetings</Link>
        </section>
      </main>
    );
  }
  const blockedState = getBlockedMeetingState(data.status);

  if (blockedState) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-zinc-950 p-4 text-white">
        <section aria-labelledby="blocked-meeting-title" className="w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 p-6 text-center">
          <h1 id="blocked-meeting-title" className="text-xl font-semibold">
            {blockedState.title}
          </h1>
          <p className="mt-3 text-sm text-zinc-300">{blockedState.description}</p>
          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
            <Button asChild className="bg-white text-zinc-950 hover:bg-zinc-200">
              <Link href={`/meetings/${meetingId}`}>Back to meeting</Link>
            </Button>
            <Button asChild variant="outline" className="border-zinc-500 bg-zinc-900 text-white hover:bg-zinc-800 hover:text-white">
              <Link href="/meetings">Back to meetings</Link>
            </Button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <CallProvider
      meetingId={meetingId}
      meetingName={data.name}
      agentId={data.agent.id}
      agentName={data.agent.name}
    />
  );
};

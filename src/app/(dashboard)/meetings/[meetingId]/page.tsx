import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { TRPCError } from "@trpc/server";
import { ErrorBoundary } from "react-error-boundary";

import { auth } from "@/lib/auth";
import { personalWorkspaceId, resolveMeetingLinkWorkspace, WORKSPACE_COOKIE } from "@/modules/workspaces/server/access";
import { MeetingWorkspaceRecovery } from "@/modules/workspaces/ui/meeting-workspace-recovery";
import { getQueryClient, trpc } from "@/trpc/server";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";

import { MeetingIdView, MeetingIdViewError, MeetingIdViewLoading } from "@/modules/meetings/ui/views/meeting-id-view";

interface Props {
  params: Promise<{
    meetingId: string;
  }>;
}

const Page = async ({ params }: Props) => {
  const { meetingId } = await params;

  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect("/sign-in");
  }

  // An email or shared link has only the meeting ID. Do not prefetch meeting
  // data under the wrong workspace; offer a verified member a switch instead.
  const selectedWorkspaceId = (await cookies()).get(WORKSPACE_COOKIE)?.value
    ?? personalWorkspaceId(session.user.id);
  const linkWorkspace = await resolveMeetingLinkWorkspace(session.user.id, selectedWorkspaceId, meetingId)
    .catch((error) => {
      if (error instanceof TRPCError && error.code === "NOT_FOUND") notFound();
      throw error;
    });
  if (linkWorkspace.status === "switch") {
    return <MeetingWorkspaceRecovery workspaceId={linkWorkspace.workspaceId} workspaceName={linkWorkspace.workspaceName} />;
  }

  const queryClient = getQueryClient();
  void queryClient.prefetchQuery(
    trpc.meetings.getOne.queryOptions({ id: meetingId }),
  );

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense fallback={<MeetingIdViewLoading />}>
        <ErrorBoundary fallback={<MeetingIdViewError />}>
          <MeetingIdView meetingId={meetingId} />
        </ErrorBoundary>
      </Suspense>
    </HydrationBoundary>

  );
};

export default Page;

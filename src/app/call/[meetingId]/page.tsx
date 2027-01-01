import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";

import { personalWorkspaceId, requireMeetingPermission, WORKSPACE_COOKIE } from "@/modules/workspaces/server/access";
import { auth } from "@/lib/auth";
import { getQueryClient, trpc } from "@/trpc/server";

import { CallView } from "@/modules/call/ui/views/call-view";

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

  try {
    const workspaceId = (await cookies()).get(WORKSPACE_COOKIE)?.value ?? personalWorkspaceId(session.user.id);
    const { meeting } = await requireMeetingPermission(session.user.id, workspaceId, meetingId, "join");
    if (!["upcoming", "active"].includes(meeting.status)) redirect("/meetings");
  } catch {
    redirect("/meetings");
  }
  const queryClient = getQueryClient();
  void queryClient.prefetchQuery(
    trpc.meetings.getOne.queryOptions({ id: meetingId })
  );

  return <HydrationBoundary state={dehydrate(queryClient)}>
    <CallView meetingId={meetingId} />
  </HydrationBoundary>;
};

export default Page;
"use client";

import { toast } from "sonner";
import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { AlertTriangleIcon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react";

import { hasWorkspacePermission } from "@/modules/workspaces/server/permissions";
import { useTRPC } from "@/trpc/client";
import { useConfirm } from "@/hooks/use-confirm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/error-state";
import { LoadingState } from "@/components/loading-state";
import { LegalHoldDialog } from "@/modules/retention/ui/components/legal-hold-dialog";
import { MeetingDeletionDialog } from "@/modules/retention/ui/components/meeting-deletion-dialog";
import { triggerExportDownload } from "@/modules/retention/utils/download-export";

import { parseScheduledAt } from "../../utils/meeting-schedule";
import { isFailedProcessingState } from "../../utils/summary-processing";
import { MeetingIdViewHeader } from "../components/meeting-id-view-header";
import { MeetingAgenda } from "../components/meeting-agenda";
import { MeetingTasksBoard } from "../components/meeting-tasks-board";
import { UpdateMeetingDialog } from "../components/update-meeting-dialog";
import { UpcomingState } from "../components/upcoming-state";
import { ActiveState } from "../components/active-state";
import { CancelledState } from "../components/cancelled-state";
import { ProcessingState } from "../components/processing-state";
import { CompletedState } from "../components/completed-state";

interface Props {
  meetingId: string;
}

export const MeetingIdView = ({ meetingId }: Props) => {
  const trpc = useTRPC();
  const router = useRouter();
  const queryClient = useQueryClient();

  const [updateMeetingDialogOpen, setUpdateMeetingDialogOpen] = useState(false);
  const [deletionDialogOpen, setDeletionDialogOpen] = useState(false);
  const [legalHoldDialogOpen, setLegalHoldDialogOpen] = useState(false);

  const [CancelConfirmation, confirmCancel] = useConfirm(
    "Cancel meeting?",
    "Are you sure you want to cancel this upcoming meeting?"
  );

  const { data } = useSuspenseQuery(
    trpc.meetings.getOne.queryOptions({ id: meetingId })
  );

  const can = (permission: Parameters<typeof hasWorkspacePermission>[1]) => hasWorkspacePermission(data.workspaceRole, permission);
  const deletionRequestsQuery = useQuery(
    trpc.retention.listDeletionRequests.queryOptions({ meetingId }, { enabled: can("manage") })
  );

  const exportMeeting = useMutation(
    trpc.retention.requestExport.mutationOptions({
      onSuccess: async (res) => {
        if (
          res.request.status === "completed" &&
          res.content &&
          res.filename &&
          res.mimeType
        ) {
          triggerExportDownload(res.content, res.filename, res.mimeType);
          toast.success("Meeting export downloaded.");
        } else {
          toast.error(
            res.request.errorMessage || "Export failed. Check export status."
          );
        }
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.retention.listExports.queryOptions({ meetingId })
          ),
          queryClient.invalidateQueries(
            trpc.retention.listAuditLogs.queryOptions({})
          ),
        ]);
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const retryDeletion = useMutation(
    trpc.retention.retryDeletion.mutationOptions({
      onSuccess: async (req) => {
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.meetings.getOne.queryOptions({ id: meetingId })
          ),
          queryClient.invalidateQueries(
            trpc.retention.listDeletionRequests.queryOptions({ meetingId })
          ),
          queryClient.invalidateQueries(trpc.meetings.getMany.pathFilter()),
        ]);
        if (req.status === "completed") {
          toast.success("Deletion retry completed.");
          if (req.scope === "meeting") {
            router.push("/meetings");
          }
        } else {
          toast.error(req.lastError || `Deletion ended with ${req.status}.`);
        }
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const cancelDeletion = useMutation(
    trpc.retention.cancelDeletion.mutationOptions({
      onSuccess: async () => {
        toast.success("Deletion request cancelled.");
        await queryClient.invalidateQueries(
          trpc.retention.listDeletionRequests.queryOptions({ meetingId })
        );
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const cancelMeeting = useMutation(
    trpc.meetings.cancel.mutationOptions({
      onSuccess: async () => {
        toast.success("Meeting cancelled successfully");
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.meetings.getOne.queryOptions({ id: meetingId })
          ),
          queryClient.invalidateQueries(trpc.meetings.getMany.queryOptions({})),
          queryClient.invalidateQueries(trpc.dashboard.getOverview.queryOptions()),
        ]);
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const retrySummary = useMutation(
    trpc.meetings.retrySummaryProcessing.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.meetings.getOne.queryOptions({ id: meetingId })
          ),
          queryClient.invalidateQueries(trpc.meetings.getMany.pathFilter()),
        ]);
        toast.success("Summary processing restarted");
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const handleCancelMeeting = async () => {
    const ok = await confirmCancel();

    if (!ok) return;

    await cancelMeeting.mutateAsync({ id: meetingId });
  };

  const activeOrFailedDeletions = (deletionRequestsQuery.data ?? []).filter(
    (req) =>
      req.status === "pending" ||
      req.status === "in_progress" ||
      req.status === "partial_failure" ||
      req.status === "failed"
  );

  const scheduledAt = parseScheduledAt(data.scheduledAt);
  const isActive = data.status === "active";
  const isUpcoming = data.status === "upcoming";
  const isFailedProcessing = isFailedProcessingState(data);
  const isCancelled = data.status === "cancelled" && !isFailedProcessing;
  const isCompleted = data.status === "completed";
  const isProcessing = data.status === "processing";

  return (
    <>
      <CancelConfirmation />
      <UpdateMeetingDialog
        open={updateMeetingDialogOpen}
        onOpenChange={setUpdateMeetingDialogOpen}
        initialValues={data}
      />
      <MeetingDeletionDialog
        open={deletionDialogOpen}
        onOpenChange={setDeletionDialogOpen}
        meetingId={meetingId}
        meetingName={data.name}
        legalHold={data.legalHold}
        legalHoldReason={data.legalHoldReason}
        hasTranscript={data.hasTranscript}
        hasRecording={data.hasRecording}
        onDeletedMeeting={() => router.push("/meetings")}
      />
      <LegalHoldDialog
        open={legalHoldDialogOpen}
        onOpenChange={setLegalHoldDialogOpen}
        meetingId={meetingId}
        meetingName={data.name}
        currentLegalHold={data.legalHold}
        currentReason={data.legalHoldReason}
      />
      <div className="flex-1 py-4 px-4 md:px-8 flex flex-col gap-y-4">
        <MeetingIdViewHeader
          meetingId={meetingId}
          meetingName={data.name}
          agenda={data.agenda}
          scheduledAt={scheduledAt}
          legalHold={data.legalHold}
          onEdit={can("manage") ? () => setUpdateMeetingDialogOpen(true) : undefined}
          onRemove={can("delete") ? () => setDeletionDialogOpen(true) : undefined}
          onToggleLegalHold={can("manage") ? () => setLegalHoldDialogOpen(true) : undefined}
          onExport={can("export") ? (format) => exportMeeting.mutate({ meetingId, format }) : undefined}
        />
        {data.legalHold && (
          <Alert>
            <ShieldAlertIcon className="size-4" />
            <AlertTitle>Legal hold enabled</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Deletion and retention sweeps are blocked for this meeting
                {data.legalHoldReason ? `: ${data.legalHoldReason}` : "."}
              </span>
              {can("manage") && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setLegalHoldDialogOpen(true)}
                >
                  Release Hold
                </Button>
              )}
            </AlertDescription>
          </Alert>
        )}
        {activeOrFailedDeletions.map((req) => (
          <Alert
            key={req.id}
            variant={
              req.status === "partial_failure" || req.status === "failed"
                ? "destructive"
                : "default"
            }
          >
            <AlertTriangleIcon className="size-4" />
            <AlertTitle>
              Deletion request ({req.scope}): {req.status.replace("_", " ")}
            </AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {req.lastError ||
                  "Deletion request is pending background execution."}
              </span>
              <div className="flex items-center gap-2">
                {(req.status === "partial_failure" ||
                  req.status === "failed") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={retryDeletion.isPending}
                    onClick={() => retryDeletion.mutate({ id: req.id })}
                  >
                    <RefreshCwIcon className="size-3.5" />
                    Retry
                  </Button>
                )}
                {(req.status === "pending" ||
                  req.status === "partial_failure" ||
                  req.status === "failed") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={cancelDeletion.isPending}
                    onClick={() => cancelDeletion.mutate({ id: req.id })}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </AlertDescription>
          </Alert>
        ))}
        {!data.agent && !isCompleted && <p>Agent deleted</p>}
        <MeetingAgenda agenda={data.agenda} />
        <MeetingTasksBoard meetingId={meetingId} workspaceRole={data.workspaceRole} />
        {isCancelled && <CancelledState />}
        {(isProcessing || isFailedProcessing) && (
          <ProcessingState
            meeting={data}
            onRetry={() => retrySummary.mutate({ id: meetingId })}
            isRetrying={retrySummary.isPending}
            error={retrySummary.error?.message}
          />
        )}
        {isCompleted && <CompletedState data={data} />}
        {isActive && <ActiveState meetingId={meetingId} canJoin={can("join")} />}
        {isUpcoming && (
          <UpcomingState
            hasAgent={!!data.agent}
            canJoin={can("join")}
            canManage={can("manage")}
            meetingId={meetingId}
            meetingName={data.name}
            agenda={data.agenda}
            scheduledAt={scheduledAt}
            onCancelMeeting={handleCancelMeeting}
            isCancelling={cancelMeeting.isPending}
          />
        )}
      </div>
    </>
  );
};

export const MeetingIdViewLoading = () => {
  return (
    <LoadingState
      title="Loading Meeting"
      description="This may take a few seconds"
    />
  );
};

export const MeetingIdViewError = () => {
  return (
    <ErrorState
      title="Error Loading Meeting"
      description="Please try again later"
    />
  );
};

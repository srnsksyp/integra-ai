"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { RowSelectionState } from "@tanstack/react-table";
import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircle2Icon,
  Loader2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";

import { useTRPC } from "@/trpc/client";
import { useConfirm } from "@/hooks/use-confirm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/data-table";
import { ErrorState } from "@/components/error-state";
import { isReversedDateRange, REVERSED_DATE_RANGE_MESSAGE } from "@/lib/filters";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading-state";
import { DataPagination } from "@/components/data-pagination";

import { SemanticSearchPanel } from "../components/semantic-search-panel";
import { columns } from "../components/column";
import { useMeetingsFilters } from "../../hooks/use-meetings-filter";
import { MAX_BULK_MEETING_IDS } from "../../schemas";
import {
  type BulkSelectionBatchSummary,
  countUpcomingSelected,
  extractSelectedIds,
  formatBulkSummaryMessage,
  getSelectionResetKey,
  isBulkBarVisible,
  reconcileRowSelectionAfterBatch,
} from "../../utils/bulk-selection";

export const MeetingsView = () => {
  const [filters] = useMeetingsFilters();

  // Don't send a range the server will reject. Once the range is fixed, the
  // list mounts again and runs its query.
  if (isReversedDateRange(filters.from, filters.to)) {
    return (
      <p
        role="alert"
        className="px-4 md:px-8 py-10 text-center text-sm text-destructive"
      >
        {REVERSED_DATE_RANGE_MESSAGE} Change or clear the date range to see your
        meetings.
      </p>
    );
  }

  return <MeetingsList />;
};

const MeetingsList = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [filters, setFilters] = useMeetingsFilters();
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [lastBatchReport, setLastBatchReport] = useState<{
    action: "cancel" | "delete";
    summary: BulkSelectionBatchSummary;
  } | null>(null);
  const submittingRef = useRef(false);

  const [ConfirmDeleteDialog, confirmBulkDelete] = useConfirm(
    "Delete selected meetings?",
    "Selected meetings without legal hold or export blockers will be permanently deleted across Stream and the database."
  );

  const { data } = useSuspenseQuery(
    trpc.meetings.getMany.queryOptions({
      ...filters,
    })
  );

  const selectedIds = useMemo(
    () => extractSelectedIds(rowSelection),
    [rowSelection]
  );
  const exceedsBatchLimit = selectedIds.length > MAX_BULK_MEETING_IDS;
  const selectionResetKey = getSelectionResetKey(filters);

  useEffect(() => {
    setRowSelection({});
  }, [selectionResetKey]);

  const upcomingSelectedCount = useMemo(
    () => countUpcomingSelected(selectedIds, data.items),
    [selectedIds, data.items]
  );

  const invalidateMeetings = async () => {
    await queryClient.invalidateQueries(
      trpc.meetings.getMany.queryOptions({
        ...filters,
      })
    );
  };

  const bulkCancel = useMutation(
    trpc.meetings.bulkCancel.mutationOptions({
      onSuccess: async (result) => {
        setLastBatchReport({ action: "cancel", summary: result });
        setRowSelection((prev) =>
          reconcileRowSelectionAfterBatch(prev, result)
        );
        const msg = formatBulkSummaryMessage("cancel", result);
        if (result.failedCount > 0) {
          toast.error(`Batch cancel finished: ${msg}`);
        } else {
          toast.success(`Batch cancel finished: ${msg}`);
        }
        await invalidateMeetings();
      },
      onError: (error) => {
        toast.error(error.message || "Failed to cancel selected meetings.");
      },
      onSettled: () => {
        submittingRef.current = false;
      },
    })
  );

  const bulkDelete = useMutation(
    trpc.meetings.bulkDelete.mutationOptions({
      onSuccess: async (result) => {
        setLastBatchReport({ action: "delete", summary: result });
        setRowSelection((prev) =>
          reconcileRowSelectionAfterBatch(prev, result)
        );
        const msg = formatBulkSummaryMessage("delete", result);
        if (result.failedCount > 0) {
          toast.error(`Batch delete finished: ${msg}`);
        } else {
          toast.success(`Batch delete finished: ${msg}`);
        }
        await invalidateMeetings();
      },
      onError: (error) => {
        toast.error(error.message || "Failed to delete selected meetings.");
      },
      onSettled: () => {
        submittingRef.current = false;
      },
    })
  );

  const isBatchPending = bulkCancel.isPending || bulkDelete.isPending;

  const handleBulkCancel = () => {
    if (
      isBatchPending ||
      submittingRef.current ||
      selectedIds.length === 0 ||
      exceedsBatchLimit
    ) {
      return;
    }
    submittingRef.current = true;
    bulkCancel.mutate({ ids: selectedIds });
  };

  const handleBulkDelete = async () => {
    if (
      isBatchPending ||
      submittingRef.current ||
      selectedIds.length === 0 ||
      exceedsBatchLimit
    ) {
      return;
    }
    const ok = await confirmBulkDelete();
    if (!ok) {
      return;
    }
    submittingRef.current = true;
    bulkDelete.mutate({
      ids: selectedIds,
      confirmPermanentDelete: true,
    });
  };

  const hasActiveFilters = Boolean(
    filters.search.trim() ||
      filters.status ||
      filters.agentId ||
      filters.from ||
      filters.to ||
      filters.page > 1
  );

  const nonSuccessItems =
    lastBatchReport?.summary.items.filter(
      (item) => item.outcome !== "success"
    ) ?? [];

  return (
    <div className="flex-1 pb-20 px-4 md:px-8 flex flex-col gap-y-4">
      <ConfirmDeleteDialog />
      <SemanticSearchPanel />

      {lastBatchReport && (
        <Alert
          variant={
            lastBatchReport.summary.failedCount > 0 ? "destructive" : "default"
          }
        >
          {lastBatchReport.summary.failedCount > 0 ? (
            <AlertTriangleIcon className="size-4" />
          ) : (
            <CheckCircle2Icon className="size-4" />
          )}
          <div className="flex flex-1 flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <AlertTitle>
                Batch {lastBatchReport.action} summary:{" "}
                {formatBulkSummaryMessage(
                  lastBatchReport.action,
                  lastBatchReport.summary
                )}
              </AlertTitle>
              {nonSuccessItems.length > 0 && (
                <AlertDescription>
                  <ul className="list-disc pl-4 space-y-0.5 text-xs">
                    {nonSuccessItems.slice(0, 6).map((item) => (
                      <li key={`${item.meetingId}-${item.code}`}>
                        <span className="font-medium">
                          {item.meetingName ?? item.meetingId}
                        </span>{" "}
                        ({item.outcome}): {item.reason ?? item.code}
                      </li>
                    ))}
                    {nonSuccessItems.length > 6 && (
                      <li>
                        And {nonSuccessItems.length - 6} more skipped/failed item(s).
                      </li>
                    )}
                  </ul>
                </AlertDescription>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0"
              aria-label="Dismiss batch summary"
              onClick={() => setLastBatchReport(null)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </Alert>
      )}

      <DataTable
        data={data.items}
        columns={columns}
        rowSelection={rowSelection}
        onRowSelectionChange={setRowSelection}
        getRowId={(row) => row.id}
        onRowClick={(row) => router.push(`/meetings/${row.id}`)}
        emptyMessage={
          data.items.length === 0
            ? hasActiveFilters
              ? "No matching results found."
              : null
            : undefined
        }
      />
      <DataPagination
        page={filters.page}
        totalPages={data.totalPages}
        onPageChange={(page) => setFilters({ page })}
      />
      {data.items.length === 0 && !hasActiveFilters && (
        <EmptyState
          title="Create your first meeting"
          description="Schedule a meeting and invite an agent to join. Agents will follow your instructions and interact with participants during the call."
        />
      )}

      {isBulkBarVisible(selectedIds) && (
        <div
          role="region"
          aria-label="Bulk meeting actions"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 flex flex-wrap items-center gap-2 rounded-lg border bg-background/95 px-4 py-2.5 shadow-lg backdrop-blur"
        >
          <Badge variant="secondary">
            {selectedIds.length} / {MAX_BULK_MEETING_IDS} selected
          </Badge>
          {exceedsBatchLimit && (
            <span className="text-xs text-destructive">
              Select at most {MAX_BULK_MEETING_IDS} per batch
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isBatchPending || exceedsBatchLimit}
            onClick={handleBulkCancel}
          >
            {bulkCancel.isPending ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <BanIcon className="size-3.5" />
            )}
            Cancel Upcoming ({upcomingSelectedCount})
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={isBatchPending || exceedsBatchLimit}
            onClick={() => void handleBulkDelete()}
          >
            {bulkDelete.isPending ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <Trash2Icon className="size-3.5" />
            )}
            Delete Selected ({selectedIds.length})
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={isBatchPending}
            onClick={() => setRowSelection({})}
          >
            Clear
          </Button>
        </div>
      )}
    </div>
  );
};

export const MeetingsViewLoading = () => {
  return (
    <LoadingState
      title="Loading Meetings"
      description="This may take a few seconds"
    />
  );
};
export const MeetingsViewError = () => {
  return (
    <ErrorState
      title="Error Loading Meetings"
      description="Something went wrong"
    />
  );
};

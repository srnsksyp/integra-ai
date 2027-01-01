"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  DownloadIcon,
  FileTextIcon,
  HistoryIcon,
  Loader2Icon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XCircleIcon,
} from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  DELETION_STEP_NAMES,
  type DeletionRequestStatus,
  type DeletionStepStates,
  type ExportStatus,
  type RetentionDeletionMode,
} from "../../types";
import { MAX_RETENTION_DAYS, MIN_RETENTION_DAYS } from "../../schemas";
import {
  AUDIT_FETCH_LIMIT,
  AUDIT_PAGE_SIZE,
  paginateAuditEntries,
  resolveRetentionDays,
} from "../../utils/retention-validation";
import { triggerExportDownload } from "../../utils/download-export";
import {
  type ComplianceReportFormat,
  formatComplianceExportError,
} from "../../utils/compliance-redaction";

const RETENTION_PRESETS = ["7", "30", "90", "180", "365"] as const;

function parsePresetOrCustom(days: number | null): {
  mode: string;
  custom: string;
} {
  if (days === null) {
    return { mode: "never", custom: "" };
  }
  const asStr = String(days);
  if ((RETENTION_PRESETS as readonly string[]).includes(asStr)) {
    return { mode: asStr, custom: asStr };
  }
  return { mode: "custom", custom: asStr };
}

const deletionStatusVariant: Record<
  DeletionRequestStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  pending: "secondary",
  in_progress: "secondary",
  completed: "default",
  partial_failure: "destructive",
  failed: "destructive",
  cancelled: "outline",
};

const exportStatusVariant: Record<
  ExportStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  pending: "secondary",
  processing: "secondary",
  completed: "default",
  failed: "destructive",
  cancelled: "outline",
};

const STEP_LABELS: Record<keyof DeletionStepStates, string> = {
  stream_transcription: "Stream Transcript",
  stream_recording: "Stream Recording",
  stream_chat: "Stream Chat",
  stream_call: "Stream Call",
  database: "Database",
};

interface QueryErrorAlertProps {
  title: string;
  /** Fixed text only: server error messages can contain internal details. */
  message: string;
  isRetrying: boolean;
  onRetry: () => void;
}

const QueryErrorAlert = ({
  title,
  message,
  isRetrying,
  onRetry,
}: QueryErrorAlertProps) => (
  <Alert variant="destructive">
    <AlertTriangleIcon className="size-4" />
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
      <span>{message}</span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onRetry}
        disabled={isRetrying}
      >
        <RefreshCwIcon
          className={isRetrying ? "size-3.5 animate-spin" : "size-3.5"}
        />
        {isRetrying ? "Retrying..." : "Retry"}
      </Button>
    </AlertDescription>
  </Alert>
);

export const RetentionSettingsSection = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const policyQuery = useQuery(trpc.retention.getPolicy.queryOptions());
  const previewQuery = useQuery(
    trpc.retention.previewRetentionSweep.queryOptions()
  );
  const requestsQuery = useQuery(
    trpc.retention.listDeletionRequests.queryOptions({})
  );
  const exportsQuery = useQuery(trpc.retention.listExports.queryOptions({}));
  const auditQuery = useQuery(trpc.retention.listAuditLogs.queryOptions({}));

  const [transcriptMode, setTranscriptMode] = useState("never");
  const [transcriptCustom, setTranscriptCustom] = useState("");
  const [recordingMode, setRecordingMode] = useState("never");
  const [recordingCustom, setRecordingCustom] = useState("");
  const [autoDeleteEnabled, setAutoDeleteEnabled] = useState(false);
  const [deletionMode, setDeletionMode] =
    useState<RetentionDeletionMode>("redact_assets");
  const [requireExportBeforeDelete, setRequireExportBeforeDelete] =
    useState(false);
  const [auditPage, setAuditPage] = useState(1);
  const [complianceFormat, setComplianceFormat] =
    useState<ComplianceReportFormat>("json");
  const [complianceError, setComplianceError] = useState<string | null>(null);
  const [lastComplianceExport, setLastComplianceExport] = useState<{
    filename: string;
    format: ComplianceReportFormat;
    reportHash: string;
    generatedAt: string;
  } | null>(null);

  useEffect(() => {
    if (!policyQuery.data) return;
    const t = parsePresetOrCustom(policyQuery.data.transcriptRetentionDays);
    const r = parsePresetOrCustom(policyQuery.data.recordingRetentionDays);
    setTranscriptMode(t.mode);
    setTranscriptCustom(t.custom);
    setRecordingMode(r.mode);
    setRecordingCustom(r.custom);
    setAutoDeleteEnabled(policyQuery.data.autoDeleteEnabled);
    setDeletionMode(policyQuery.data.deletionMode);
    setRequireExportBeforeDelete(policyQuery.data.requireExportBeforeDelete);
  }, [policyQuery.data]);

  const invalidateRetentionQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries(trpc.retention.getPolicy.queryOptions()),
      queryClient.invalidateQueries(
        trpc.retention.previewRetentionSweep.queryOptions()
      ),
      queryClient.invalidateQueries(
        trpc.retention.listDeletionRequests.queryOptions({})
      ),
      queryClient.invalidateQueries(trpc.retention.listExports.queryOptions({})),
      queryClient.invalidateQueries(
        trpc.retention.listAuditLogs.queryOptions({})
      ),
    ]);
  };

  const upsertPolicy = useMutation(
    trpc.retention.upsertPolicy.mutationOptions({
      onSuccess: async () => {
        toast.success("Retention policy saved.");
        await invalidateRetentionQueries();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const runSweep = useMutation(
    trpc.retention.runRetentionSweep.mutationOptions({
      onSuccess: async (summary) => {
        if (summary.partialFailures > 0 || summary.failed > 0) {
          toast.error(
            `Sweep finished with issues: ${summary.purged} purged, ${summary.partialFailures} partial failures, ${summary.failed} failed.`
          );
        } else {
          toast.success(
            `Retention sweep complete: ${summary.purged} purged, ${summary.skippedLegalHold} held, ${summary.skipped} skipped.`
          );
        }
        await invalidateRetentionQueries();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const retryDeletion = useMutation(
    trpc.retention.retryDeletion.mutationOptions({
      onSuccess: async (req) => {
        if (req.status === "completed") {
          toast.success("Deletion retry completed.");
        } else {
          toast.error(req.lastError || `Deletion ended with ${req.status}.`);
        }
        await invalidateRetentionQueries();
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
        await invalidateRetentionQueries();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const cancelExport = useMutation(
    trpc.retention.cancelExport.mutationOptions({
      onSuccess: async () => {
        toast.success("Export request cancelled.");
        await invalidateRetentionQueries();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const exportComplianceReport = useMutation(
    trpc.retention.exportComplianceReport.mutationOptions({
      onMutate: () => {
        setComplianceError(null);
      },
      onSuccess: async (result) => {
        triggerExportDownload(result.content, result.filename, result.mimeType);
        setComplianceError(null);
        setLastComplianceExport({
          filename: result.filename,
          format: result.format,
          reportHash: result.report.verification.reportHash,
          generatedAt: result.report.generatedAt,
        });
        toast.success(`Compliance report exported (${result.filename}).`);
        await queryClient.invalidateQueries(
          trpc.retention.listAuditLogs.queryOptions({})
        );
      },
      onError: (error) => {
        const message = formatComplianceExportError(error);
        setComplianceError(message);
        toast.error(message);
      },
    })
  );

  const handleSavePolicy = (e: React.FormEvent) => {
    e.preventDefault();
    if (policyQuery.isPending || policyQuery.isError) {
      toast.error(
        "Unable to save until your current retention policy is loaded."
      );
      return;
    }

    const transcriptDays = resolveRetentionDays(
      transcriptMode,
      transcriptCustom
    );
    const recordingDays = resolveRetentionDays(recordingMode, recordingCustom);

    if (
      (transcriptDays !== null &&
        (!Number.isInteger(transcriptDays) ||
          transcriptDays < MIN_RETENTION_DAYS ||
          transcriptDays > MAX_RETENTION_DAYS)) ||
      (recordingDays !== null &&
        (!Number.isInteger(recordingDays) ||
          recordingDays < MIN_RETENTION_DAYS ||
          recordingDays > MAX_RETENTION_DAYS))
    ) {
      toast.error(
        `Retention days must be a whole number between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}.`
      );
      return;
    }

    if (
      autoDeleteEnabled &&
      transcriptDays === null &&
      recordingDays === null
    ) {
      toast.error(
        "Configure at least one retention period before enabling automatic deletion."
      );
      return;
    }

    upsertPolicy.mutate({
      transcriptRetentionDays: transcriptDays,
      recordingRetentionDays: recordingDays,
      autoDeleteEnabled,
      deletionMode,
      requireExportBeforeDelete,
    });
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <ArchiveIcon className="size-4" />
            Your account’s retention &amp; deletion policy
          </CardTitle>
          <CardDescription>
            These settings apply to meetings you own, including workspaces you own.
            They do not change another workspace owner’s retention policy.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {policyQuery.isError && (
            <Alert variant="destructive" className="mb-5">
              <AlertTriangleIcon className="size-4" />
              <AlertTitle>Unable to load retention policy</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {policyQuery.error?.message ||
                    "Your saved retention settings could not be loaded. Saving is disabled so defaults do not overwrite your policy."}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void policyQuery.refetch()}
                  disabled={policyQuery.isFetching}
                >
                  <RefreshCwIcon className="size-3.5" />
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <form onSubmit={handleSavePolicy} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="transcript-retention">
                  Transcript retention
                </Label>
                <Select
                  value={transcriptMode}
                  onValueChange={setTranscriptMode}
                  disabled={policyQuery.isPending || policyQuery.isError}
                >
                  <SelectTrigger id="transcript-retention">
                    <SelectValue placeholder="Select retention" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="never">Keep indefinitely</SelectItem>
                    <SelectItem value="7">7 days</SelectItem>
                    <SelectItem value="30">30 days</SelectItem>
                    <SelectItem value="90">90 days</SelectItem>
                    <SelectItem value="180">180 days</SelectItem>
                    <SelectItem value="365">365 days</SelectItem>
                    <SelectItem value="custom">Custom (days)</SelectItem>
                  </SelectContent>
                </Select>
                {transcriptMode === "custom" && (
                  <Input
                    type="number"
                    step={1}
                    min={MIN_RETENTION_DAYS}
                    max={MAX_RETENTION_DAYS}
                    value={transcriptCustom}
                    onChange={(e) => setTranscriptCustom(e.target.value)}
                    disabled={policyQuery.isPending || policyQuery.isError}
                    placeholder="Enter whole days (1-3650)"
                    aria-label="Custom transcript retention days"
                  />
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="recording-retention">Recording retention</Label>
                <Select
                  value={recordingMode}
                  onValueChange={setRecordingMode}
                  disabled={policyQuery.isPending || policyQuery.isError}
                >
                  <SelectTrigger id="recording-retention">
                    <SelectValue placeholder="Select retention" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="never">Keep indefinitely</SelectItem>
                    <SelectItem value="7">7 days</SelectItem>
                    <SelectItem value="30">30 days</SelectItem>
                    <SelectItem value="90">90 days</SelectItem>
                    <SelectItem value="180">180 days</SelectItem>
                    <SelectItem value="365">365 days</SelectItem>
                    <SelectItem value="custom">Custom (days)</SelectItem>
                  </SelectContent>
                </Select>
                {recordingMode === "custom" && (
                  <Input
                    type="number"
                    step={1}
                    min={MIN_RETENTION_DAYS}
                    max={MAX_RETENTION_DAYS}
                    value={recordingCustom}
                    onChange={(e) => setRecordingCustom(e.target.value)}
                    disabled={policyQuery.isPending || policyQuery.isError}
                    placeholder="Enter whole days (1-3650)"
                    aria-label="Custom recording retention days"
                  />
                )}
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="retention-deletion-mode">
                Action when retention expires
              </Label>
              <Select
                value={deletionMode}
                onValueChange={(val) =>
                  setDeletionMode(val as RetentionDeletionMode)
                }
                disabled={policyQuery.isPending || policyQuery.isError}
              >
                <SelectTrigger id="retention-deletion-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="redact_assets">
                    Redact assets (remove Stream recordings/transcripts &amp;
                    clear URLs, keep meeting metadata)
                  </SelectItem>
                  <SelectItem value="delete_meeting">
                    Permanently delete meeting (remove Stream call, chat,
                    assets &amp; database row)
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-3 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label
                    htmlFor="auto-delete-toggle"
                    className="cursor-pointer"
                  >
                    Enable automatic daily retention sweep
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Meetings under legal hold are always skipped automatically.
                  </p>
                </div>
                <Switch
                  id="auto-delete-toggle"
                  checked={autoDeleteEnabled}
                  onCheckedChange={setAutoDeleteEnabled}
                  disabled={policyQuery.isPending || policyQuery.isError}
                />
              </div>

              <div className="flex items-center justify-between gap-4 border-t pt-3">
                <div className="space-y-0.5">
                  <Label
                    htmlFor="require-export-toggle"
                    className="cursor-pointer"
                  >
                    Require export before manual deletion
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Blocks manual asset redaction or meeting deletion until a
                    meeting export completes.
                  </p>
                </div>
                <Switch
                  id="require-export-toggle"
                  checked={requireExportBeforeDelete}
                  onCheckedChange={setRequireExportBeforeDelete}
                  disabled={policyQuery.isPending || policyQuery.isError}
                />
              </div>
            </div>

            {previewQuery.isPending && (
              <p className="text-sm text-muted-foreground">
                Loading retention sweep preview...
              </p>
            )}
            {previewQuery.isError && (
              <QueryErrorAlert
                title="Unable to load retention sweep preview"
                message="The number of meetings affected by the next sweep could not be loaded. Please try again."
                isRetrying={previewQuery.isFetching}
                onRetry={() => void previewQuery.refetch()}
              />
            )}
            {previewQuery.data && (
              <Alert>
                <ShieldAlertIcon className="size-4" />
                <AlertTitle>Selected workspace owner’s retention policy (read-only)</AlertTitle>
                <AlertDescription>
                  {previewQuery.data.eligibleCount} meeting(s) currently meet
                  the workspace owner’s saved retention cutoff and{" "}
                  {previewQuery.data.legalHoldCount} meeting(s) are protected
                  by legal hold.
                  {previewQuery.data.policy && <dl className="mt-2 grid gap-1 text-xs">
                    <div><dt className="inline font-medium">Transcript retention: </dt><dd className="inline">{previewQuery.data.policy.transcriptRetentionDays ?? "Keep indefinitely"}{previewQuery.data.policy.transcriptRetentionDays !== null ? " days" : ""}</dd></div>
                    <div><dt className="inline font-medium">Recording retention: </dt><dd className="inline">{previewQuery.data.policy.recordingRetentionDays ?? "Keep indefinitely"}{previewQuery.data.policy.recordingRetentionDays !== null ? " days" : ""}</dd></div>
                    <div><dt className="inline font-medium">Automatic sweep: </dt><dd className="inline">{previewQuery.data.policy.autoDeleteEnabled ? "Enabled" : "Disabled"}</dd></div>
                    <div><dt className="inline font-medium">Deletion mode: </dt><dd className="inline">{previewQuery.data.policy.deletionMode === "delete_meeting" ? "Delete meetings" : "Redact assets"}</dd></div>
                    <div><dt className="inline font-medium">Export before deletion: </dt><dd className="inline">{previewQuery.data.policy.requireExportBeforeDelete ? "Required" : "Not required"}</dd></div>
                  </dl>}
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={
                  upsertPolicy.isPending ||
                  policyQuery.isPending ||
                  policyQuery.isError
                }
              >
                {upsertPolicy.isPending && (
                  <Loader2Icon className="size-4 animate-spin" />
                )}
                Save My Account Policy
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={
                  runSweep.isPending ||
                  previewQuery.isPending ||
                  previewQuery.isError ||
                  !previewQuery.data?.canRunSweep
                }
                onClick={() => runSweep.mutate()}
              >
                {runSweep.isPending ? (
                  <Loader2Icon className="size-4 animate-spin" />
                ) : (
                  <PlayIcon className="size-4" />
                )}
                Run Workspace Sweep Now
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Legal-Hold Compliance Report */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <FileTextIcon className="size-4" />
            Legal-Hold &amp; Compliance Report
          </CardTitle>
          <CardDescription>
            Export a redacted compliance report covering your active retention
            policy, legal holds, deletion and export counts, and recent audit
            verification hashes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1.5 min-w-[200px]">
              <Label htmlFor="compliance-report-format">Report format</Label>
              <Select
                value={complianceFormat}
                onValueChange={(val) =>
                  setComplianceFormat(val as ComplianceReportFormat)
                }
                disabled={exportComplianceReport.isPending}
              >
                <SelectTrigger id="compliance-report-format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="json">Structured JSON (.json)</SelectItem>
                  <SelectItem value="markdown">
                    PDF-ready Markdown (.md)
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Button
              type="button"
              variant="outline"
              disabled={exportComplianceReport.isPending}
              onClick={() =>
                exportComplianceReport.mutate({ format: complianceFormat })
              }
            >
              {exportComplianceReport.isPending ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <DownloadIcon className="size-4" />
              )}
              {exportComplianceReport.isPending
                ? "Generating Report..."
                : "Export Compliance Report"}
            </Button>
          </div>

          {complianceError && (
            <Alert variant="destructive">
              <XCircleIcon className="size-4" />
              <AlertTitle>Compliance export failed</AlertTitle>
              <AlertDescription>{complianceError}</AlertDescription>
            </Alert>
          )}

          {lastComplianceExport && !complianceError && (
            <Alert>
              <CheckCircle2Icon className="size-4" />
              <AlertTitle>Compliance report ready</AlertTitle>
              <AlertDescription>
                Downloaded <span className="font-medium">{lastComplianceExport.filename}</span>{" "}
                ({lastComplianceExport.format.toUpperCase()}) · Verification{" "}
                <code className="text-xs break-all">
                  {lastComplianceExport.reportHash}
                </code>
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Deletion Requests */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <AlertTriangleIcon className="size-4" />
            Deletion Requests
          </CardTitle>
          <CardDescription>
            Track manual and automated deletion status across Stream and the
            database. Retry partial failures or cancel pending requests.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {requestsQuery.isError && (
            <QueryErrorAlert
              title="Unable to load deletion requests"
              message="Some deletion requests may still be pending. Please try again."
              isRetrying={requestsQuery.isFetching}
              onRetry={() => void requestsQuery.refetch()}
            />
          )}
          {requestsQuery.isPending ? (
            <p className="text-sm text-muted-foreground">
              Loading deletion requests...
            </p>
          ) : !requestsQuery.data?.length ? (
            !requestsQuery.isError && (
              <p className="text-sm text-muted-foreground">
                No deletion requests recorded yet.
              </p>
            )
          ) : (
            requestsQuery.data.map((req) => {
              const steps = req.stepStates as DeletionStepStates;
              const canRetry =
                req.status === "partial_failure" || req.status === "failed";
              const canCancel =
                req.status === "pending" ||
                req.status === "partial_failure" ||
                req.status === "failed";

              return (
                <div
                  key={req.id}
                  className="rounded-lg border p-3 space-y-2 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium">
                        {req.targetMeetingName}
                      </span>
                      <Badge variant={deletionStatusVariant[req.status]}>
                        {req.status.replace("_", " ")}
                      </Badge>
                      <Badge variant="outline">{req.scope}</Badge>
                      <Badge variant="outline">{req.trigger}</Badge>
                    </div>
                    <div className="flex items-center gap-2">
                      {canRetry && (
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
                      {canCancel && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={cancelDeletion.isPending}
                          onClick={() => cancelDeletion.mutate({ id: req.id })}
                        >
                          <XCircleIcon className="size-3.5" />
                          Cancel
                        </Button>
                      )}
                    </div>
                  </div>

                  {req.lastError && (
                    <p className="text-xs text-destructive">{req.lastError}</p>
                  )}

                  <div className="flex flex-wrap gap-1.5">
                    {DELETION_STEP_NAMES.map((step) => {
                      const state = steps?.[step];
                      if (!state || state.status === "skipped") return null;
                      return (
                        <Badge
                          key={step}
                          variant={
                            state.status === "failed"
                              ? "destructive"
                              : state.status === "completed"
                                ? "default"
                                : "secondary"
                          }
                          className="text-xs font-normal"
                        >
                          {STEP_LABELS[step]}: {state.status}
                        </Badge>
                      );
                    })}
                  </div>

                  <p className="text-xs text-muted-foreground">
                    Attempts: {req.attemptCount} · Created{" "}
                    {new Date(req.createdAt).toLocaleString()}
                  </p>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      {/* Export Requests */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <DownloadIcon className="size-4" />
            Export Requests
          </CardTitle>
          <CardDescription>
            Status of meeting data export requests prior to redaction or
            deletion.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {exportsQuery.isError && (
            <QueryErrorAlert
              title="Unable to load export requests"
              message="Some exports may still be in progress. Please try again."
              isRetrying={exportsQuery.isFetching}
              onRetry={() => void exportsQuery.refetch()}
            />
          )}
          {exportsQuery.isPending ? (
            <p className="text-sm text-muted-foreground">
              Loading export requests...
            </p>
          ) : !exportsQuery.data?.length ? (
            !exportsQuery.isError && (
              <p className="text-sm text-muted-foreground">
                No export requests yet.
              </p>
            )
          ) : (
            exportsQuery.data.map((exp) => (
              <div
                key={exp.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm"
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium">{exp.targetMeetingName}</span>
                    <Badge variant={exportStatusVariant[exp.status]}>
                      {exp.status}
                    </Badge>
                    <Badge variant="outline">{exp.format.toUpperCase()}</Badge>
                  </div>
                  {exp.errorMessage && (
                    <p className="text-xs text-destructive">
                      {exp.errorMessage}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Requested {new Date(exp.createdAt).toLocaleString()}
                  </p>
                </div>
                {(exp.status === "pending" || exp.status === "processing") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={cancelExport.isPending}
                    onClick={() => cancelExport.mutate({ id: exp.id })}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Audit Log */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <HistoryIcon className="size-4" />
            Deletion &amp; Retention Audit Trail
          </CardTitle>
          <CardDescription>
            Immutable log of policy updates, legal holds, exports, deletion
            attempts, failures, and cancellations.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {auditQuery.isPending ? (
            <p className="text-sm text-muted-foreground">
              Loading audit trail...
            </p>
          ) : auditQuery.isError ? (
            <p className="text-sm text-destructive">
              Unable to load audit trail: {auditQuery.error.message}
            </p>
          ) : !auditQuery.data?.length ? (
            <p className="text-sm text-muted-foreground">
              No audit events recorded yet.
            </p>
          ) : (() => {
            const pagedAudit = paginateAuditEntries(
              auditQuery.data,
              auditPage,
              AUDIT_PAGE_SIZE
            );
            return (
              <>
                {pagedAudit.mayBeTruncated && (
                  <Alert>
                    <HistoryIcon className="size-4" />
                    <AlertTitle>Audit log window</AlertTitle>
                    <AlertDescription>
                      Showing the most recent {AUDIT_FETCH_LIMIT} audit events.
                      Older entries remain preserved in the immutable audit
                      table.
                    </AlertDescription>
                  </Alert>
                )}
                {pagedAudit.items.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <CheckCircle2Icon className="size-3.5 text-muted-foreground" />
                      <span className="font-medium">{entry.action}</span>
                      <Badge variant="outline">{entry.status}</Badge>
                      {entry.targetMeetingName && (
                        <span className="text-muted-foreground">
                          ({entry.targetMeetingName})
                        </span>
                      )}
                    </div>
                    <span className="text-muted-foreground">
                      {new Date(entry.createdAt).toLocaleString()}
                    </span>
                  </div>
                ))}
                {pagedAudit.totalCount > AUDIT_PAGE_SIZE && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs text-muted-foreground">
                    <span>
                      Showing {pagedAudit.startIndex}-{pagedAudit.endIndex} of{" "}
                      {pagedAudit.totalCount} audit events
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={pagedAudit.page <= 1}
                        onClick={() =>
                          setAuditPage((p) => Math.max(1, p - 1))
                        }
                      >
                        Previous
                      </Button>
                      <span>
                        Page {pagedAudit.page} of {pagedAudit.totalPages}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={pagedAudit.page >= pagedAudit.totalPages}
                        onClick={() =>
                          setAuditPage((p) =>
                            Math.min(pagedAudit.totalPages, p + 1)
                          )
                        }
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
              </>
            );
          })()}
        </CardContent>
      </Card>
    </div>
  );
};

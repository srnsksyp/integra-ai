"use client";

import { useState, type FormEvent } from "react";
import { format, formatDistanceToNow } from "date-fns";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircleIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  Link2Icon,
  Loader2Icon,
  LockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { useTRPC } from "@/trpc/client";
import { useConfirm } from "@/hooks/use-confirm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import type { ShareExpirationPreset } from "../../server/share-links";

interface ShareMeetingDialogProps {
  meetingId: string;
  meetingName: string;
  redacted: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const EXPIRATION_OPTIONS: ReadonlyArray<{
  value: ShareExpirationPreset;
  label: string;
}> = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "never", label: "Never expires" },
];

export const ShareMeetingDialog = ({
  meetingId,
  meetingName,
  redacted,
  open,
  onOpenChange,
}: ShareMeetingDialogProps) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [label, setLabel] = useState("External stakeholder summary");
  const [expiration, setExpiration] = useState<ShareExpirationPreset>("7d");
  const [passcode, setPasscode] = useState("");
  const [includeDecisions, setIncludeDecisions] = useState(true);
  const [includeTasks, setIncludeTasks] = useState(false);
  const [createdShareUrl, setCreatedShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [RevokeConfirmation, confirmRevoke] = useConfirm(
    "Revoke share link?",
    "External stakeholders using this link will immediately lose access. This cannot be undone."
  );

  const linksQuery = useQuery({
    ...trpc.meetings.listShareLinks.queryOptions({ meetingId }),
    enabled: open,
  });

  const createShareLink = useMutation(
    trpc.meetings.createShareLink.mutationOptions({
      onSuccess: async (res) => {
        const resolvedUrl = res.shareUrl.startsWith("http")
          ? res.shareUrl
          : `${window.location.origin}${res.shareUrl}`;
        setCreatedShareUrl(resolvedUrl);
        setCopied(false);
        setPasscode("");
        toast.success("Share link created.");
        await queryClient.invalidateQueries(
          trpc.meetings.listShareLinks.queryOptions({ meetingId })
        );
      },
      onError: (err) => {
        toast.error(err.message || "Unable to create share link.");
      },
    })
  );

  const revokeShareLink = useMutation(
    trpc.meetings.revokeShareLink.mutationOptions({
      onSuccess: async () => {
        toast.success("Share link revoked.");
        await queryClient.invalidateQueries(
          trpc.meetings.listShareLinks.queryOptions({ meetingId })
        );
      },
      onError: (err) => {
        toast.error(err.message || "Unable to revoke share link.");
      },
    })
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && createShareLink.isPending) return;
    if (!nextOpen) {
      setCreatedShareUrl(null);
      setCopied(false);
      setPasscode("");
    }
    onOpenChange(nextOpen);
  };

  const handleCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (redacted || createShareLink.isPending) return;
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      toast.error("Please enter a label for this share link.");
      return;
    }

    const trimmedPasscode = passcode.trim();
    createShareLink.mutate({
      meetingId,
      label: trimmedLabel,
      expiration,
      passcode: trimmedPasscode.length > 0 ? trimmedPasscode : null,
      includeDecisions,
      includeTasks,
    });
  };

  const handleCopyUrl = async () => {
    if (!createdShareUrl) return;
    if (
      typeof navigator === "undefined" ||
      typeof navigator.clipboard?.writeText !== "function"
    ) {
      toast.error("Clipboard access is unavailable in this browser.");
      return;
    }
    try {
      await navigator.clipboard.writeText(createdShareUrl);
      setCopied(true);
      toast.success("Share URL copied to clipboard.");
    } catch {
      toast.error("Could not copy share URL.");
    }
  };

  const handleRevoke = async (shareLinkId: string) => {
    const ok = await confirmRevoke();
    if (!ok) return;
    revokeShareLink.mutate({ meetingId, shareLinkId });
  };

  return (
    <>
      <RevokeConfirmation />
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          className="sm:max-w-xl max-h-[90vh] overflow-y-auto"
          showCloseButton={!createShareLink.isPending}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Link2Icon className="size-4" aria-hidden="true" />
              Share meeting summary
            </DialogTitle>
            <DialogDescription>
              Manage share links for{" "}
              <span className="font-medium text-foreground">{meetingName}</span>.
              Recordings and raw transcripts are never shared externally.
            </DialogDescription>
          </DialogHeader>

          {createdShareUrl && (
            <Alert role="status" className="border-primary/40 bg-primary/5">
              <ShieldAlertIcon className="size-4" aria-hidden="true" />
              <AlertTitle>Copy your share link now</AlertTitle>
              <AlertDescription className="space-y-2 pt-1">
                <p className="text-xs">
                  For security, only the token hash is stored. This full URL is
                  shown once and cannot be recovered after you close this dialog.
                </p>
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={createdShareUrl}
                    aria-label="Generated share URL"
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleCopyUrl()}
                    aria-label="Copy generated share URL"
                  >
                    {copied ? (
                      <CheckIcon className="mr-1.5 size-3.5" aria-hidden="true" />
                    ) : (
                      <CopyIcon className="mr-1.5 size-3.5" aria-hidden="true" />
                    )}
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {redacted && (
            <p className="text-sm text-muted-foreground">
              This meeting was redacted. You can still revoke existing links.
            </p>
          )}
          <form
            hidden={redacted}
            onSubmit={handleCreate}
            className="space-y-4 rounded-lg border p-4"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="share-link-label">Link label</Label>
                <Input
                  id="share-link-label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={80}
                  placeholder="e.g. Client weekly recap"
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="share-link-expiration">Expiration</Label>
                <Select
                  value={expiration}
                  onValueChange={(value) =>
                    setExpiration(value as ShareExpirationPreset)
                  }
                >
                  <SelectTrigger id="share-link-expiration">
                    <SelectValue placeholder="Select expiration" />
                  </SelectTrigger>
                  <SelectContent>
                    {EXPIRATION_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="share-link-passcode">
                Optional passcode (4–64 characters)
              </Label>
              <Input
                id="share-link-passcode"
                type="password"
                autoComplete="new-password"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                maxLength={64}
                placeholder="Leave blank for no passcode"
              />
            </div>

            <div className="flex flex-wrap gap-6 pt-1">
              <div className="flex items-center gap-2">
                <Switch
                  id="share-include-decisions"
                  checked={includeDecisions}
                  onCheckedChange={setIncludeDecisions}
                />
                <Label htmlFor="share-include-decisions" className="cursor-pointer">
                  Include decisions
                </Label>
              </div>

              <div className="flex items-center gap-2">
                <Switch
                  id="share-include-tasks"
                  checked={includeTasks}
                  onCheckedChange={setIncludeTasks}
                />
                <Label htmlFor="share-include-tasks" className="cursor-pointer">
                  Include action items
                </Label>
              </div>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={redacted || createShareLink.isPending}>
                {createShareLink.isPending && (
                  <Loader2Icon
                    className="mr-1.5 size-4 animate-spin"
                    aria-hidden="true"
                  />
                )}
                Create share link
              </Button>
            </div>
          </form>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">Existing share links</h3>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void linksQuery.refetch()}
                disabled={linksQuery.isFetching}
                aria-label="Refresh share links"
              >
                <RefreshCwIcon
                  className={`size-3.5 ${linksQuery.isFetching ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
              </Button>
            </div>

            {linksQuery.isPending ? (
              <div className="space-y-2" role="status" aria-label="Loading share links">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : linksQuery.isError ? (
              <Alert variant="destructive" role="alert">
                <AlertCircleIcon className="size-4" aria-hidden="true" />
                <AlertDescription className="flex items-center justify-between gap-2">
                  <span>{linksQuery.error.message || "Unable to load share links."}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void linksQuery.refetch()}
                  >
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            ) : linksQuery.data.length === 0 ? (
              <p className="rounded-lg border border-dashed py-6 text-center text-xs text-muted-foreground">
                No share links created for this meeting yet.
              </p>
            ) : (
              <ul className="divide-y rounded-lg border" aria-label="Meeting share links">
                {linksQuery.data.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-3 text-xs"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-medium text-sm">
                          {item.label}
                        </span>
                        <Badge
                          variant={
                            item.status === "active"
                              ? "default"
                              : item.status === "revoked"
                                ? "destructive"
                                : "secondary"
                          }
                          className="capitalize"
                        >
                          {item.status}
                        </Badge>
                        {item.hasPasscode && (
                          <Badge variant="outline" className="gap-1">
                            <LockIcon className="size-3" aria-hidden="true" />
                            Passcode
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                        <span className="inline-flex items-center gap-1 tabular-nums">
                          <EyeIcon className="size-3" aria-hidden="true" />
                          {item.viewCount} {item.viewCount === 1 ? "view" : "views"}
                        </span>
                        {item.lastViewedAt && (
                          <span>
                            Last viewed{" "}
                            {formatDistanceToNow(new Date(item.lastViewedAt), {
                              addSuffix: true,
                            })}
                          </span>
                        )}
                        <span>
                          {item.expiresAt
                            ? `Expires ${format(new Date(item.expiresAt), "MMM d, yyyy HH:mm")}`
                            : "No expiration"}
                        </span>
                      </div>
                    </div>

                    {item.status === "active" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={revokeShareLink.isPending}
                        onClick={() => void handleRevoke(item.id)}
                        aria-label={`Revoke ${item.label}`}
                      >
                        <Trash2Icon className="mr-1.5 size-3.5" aria-hidden="true" />
                        Revoke
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

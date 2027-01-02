"use client";

import { useState, type FormEvent } from "react";
import { format } from "date-fns";
import Markdown from "react-markdown";
import {
  CheckSquareIcon,
  FileTextIcon,
  ListChecksIcon,
  Loader2Icon,
  LockIcon,
} from "lucide-react";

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
import type { SanitizedPublicSharePayload } from "../../server/share-links";

export const SharePasscodeForm = ({ token }: { token: string }) => {
  const [passcode, setPasscode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!passcode.trim() || isSubmitting) return;

    setError(null);
    setIsSubmitting(true);
    try {
      const response = await fetch(
        `/api/share/${encodeURIComponent(token)}/verify`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode }),
          cache: "no-store",
        }
      );

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        setError(body?.error || "Unable to verify passcode.");
        return;
      }

      window.location.reload();
    } catch {
      setError("Network error while verifying passcode.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="min-h-screen bg-background text-foreground flex items-center justify-center px-4 py-12">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="flex items-center gap-2">
            <LockIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="text-lg">Passcode required</CardTitle>
          </div>
          <CardDescription>
            Enter the passcode to view this shared summary.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertTitle>Access denied</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="public-share-passcode">Passcode</Label>
              <Input
                id="public-share-passcode"
                type="password"
                autoComplete="off"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                required
                minLength={4}
                maxLength={64}
                placeholder="Enter passcode"
              />
            </div>
            <Button type="submit" className="w-full" disabled={isSubmitting}>
              {isSubmitting && (
                <Loader2Icon
                  className="mr-1.5 size-4 animate-spin"
                  aria-hidden="true"
                />
              )}
              Unlock summary
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
};

export const PublicShareView = ({
  data,
}: {
  data: SanitizedPublicSharePayload;
}) => {
  return (
    <main className="min-h-screen bg-background text-foreground px-4 py-8 md:px-8">
      <div className="mx-auto max-w-3xl space-y-6">
        <header className="space-y-2 border-b pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge variant="secondary">Read-only shared summary</Badge>
            {data.completedAt && (
              <span className="text-xs text-muted-foreground">
                {format(new Date(data.completedAt), "PPP")}
              </span>
            )}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {data.meetingTitle}
          </h1>
          <p className="text-xs text-muted-foreground">
            Shared via <span className="font-medium">{data.shareLabel}</span>
            {data.redacted ? " · PII redaction applied" : ""}
          </p>
        </header>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <FileTextIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              Meeting summary
            </CardTitle>
          </CardHeader>
          <CardContent className="prose prose-sm max-w-none dark:prose-invert">
            <Markdown
              components={{
                h1: (props) => <h2 className="text-xl font-semibold mb-3" {...props} />,
                h2: (props) => <h3 className="text-lg font-semibold mb-3" {...props} />,
                h3: (props) => <h4 className="text-base font-semibold mb-2" {...props} />,
                p: (props) => <p className="mb-3 leading-relaxed" {...props} />,
                ul: (props) => <ul className="list-disc list-inside mb-3 space-y-1" {...props} />,
                ol: (props) => <ol className="list-decimal list-inside mb-3 space-y-1" {...props} />,
              }}
            >
              {data.summary}
            </Markdown>
          </CardContent>
        </Card>

        {data.includeDecisions && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <ListChecksIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                Decisions &amp; open questions
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.decisions.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No decisions recorded for this meeting.
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {data.decisions.map((item, idx) => (
                    <li key={idx} className="rounded-lg border p-3 text-sm space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Badge variant="outline" className="capitalize">
                          {item.type}
                        </Badge>
                        <Badge variant="secondary" className="capitalize">
                          {item.status}
                        </Badge>
                      </div>
                      <p>{item.text}</p>
                      {item.ownerName && (
                        <p className="text-xs text-muted-foreground">
                          Owner: {item.ownerName}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}

        {data.includeTasks && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <CheckSquareIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                Action items
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.tasks.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No action items recorded for this meeting.
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {data.tasks.map((task, idx) => (
                    <li key={idx} className="rounded-lg border p-3 text-sm space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">{task.title}</span>
                        <div className="flex items-center gap-1.5">
                          <Badge variant="outline" className="capitalize">
                            {task.priority}
                          </Badge>
                          <Badge variant="secondary" className="capitalize">
                            {task.status.replace("_", " ")}
                          </Badge>
                        </div>
                      </div>
                      {task.description && (
                        <p className="text-xs text-muted-foreground">
                          {task.description}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </main>
  );
};

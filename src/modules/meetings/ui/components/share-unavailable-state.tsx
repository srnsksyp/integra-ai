import { ShieldAlertIcon } from "lucide-react";

import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const ShareUnavailableState = ({
  reason = "This share link is invalid, expired, or has been revoked.",
}: {
  reason?: string;
}) => (
  <main className="min-h-screen bg-background text-foreground flex items-center justify-center px-4 py-12">
    <Card className="w-full max-w-md">
      <CardHeader className="text-center">
        <div className="mx-auto mb-2 flex size-10 items-center justify-center rounded-full bg-muted">
          <ShieldAlertIcon className="size-5 text-muted-foreground" aria-hidden="true" />
        </div>
        <CardTitle>Share link unavailable</CardTitle>
        <CardDescription>{reason}</CardDescription>
      </CardHeader>
    </Card>
  </main>
);

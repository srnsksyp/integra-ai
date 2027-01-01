"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { SearchIcon, Loader2Icon } from "lucide-react";
import { useTRPC } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

function formatTime(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

export function SemanticSearchPanel() {
  const trpc = useTRPC();
  const [query, setQuery] = useState("");
  const search = useMutation(trpc.semanticSearch.search.mutationOptions());
  return (
    <section className="rounded-lg border bg-card p-4 space-y-3" aria-labelledby="semantic-search-heading">
      <h2 id="semantic-search-heading" className="font-semibold">Search meeting content</h2>
      <p className="text-sm text-muted-foreground">
        Find relevant passages in your indexed meeting summaries and transcripts, across the meeting library.
      </p>
      <form className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        if (query.trim() && !search.isPending) search.mutate({ query: query.trim() });
      }}>
        <Input aria-label="Search meeting content" placeholder="e.g. Decisions about the launch"
          value={query} maxLength={1000} onChange={event => setQuery(event.target.value)} />
        <Button type="submit" disabled={!query.trim() || search.isPending}>
          {search.isPending ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SearchIcon aria-hidden="true" />}
          Search
        </Button>
      </form>
      {search.isPending && <p role="status" className="text-sm">Searching meeting content…</p>}
      {search.isError && <p role="alert" className="text-sm text-destructive">Search is temporarily unavailable. Please try again.</p>}
      {search.isSuccess && (
        <div aria-live="polite">
          {search.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">No matching indexed passages. Newly completed meetings may still be indexing. Try another query or check back later.</p>
          ) : (
            <ul className="space-y-3">
              {search.data.map(result => (
                <li key={`${result.meetingId}-${result.ordinal}`} className="rounded-md border p-3 space-y-1">
                  <Link className="font-medium text-primary underline-offset-4 hover:underline"
                    href={`/meetings/${encodeURIComponent(result.meetingId)}?tab=${result.kind}${result.timestamp === null ? "" : `&t=${result.timestamp}`}`}>
                    {result.meetingName} · {result.kind === "summary" ? "Summary" : `Transcript ${formatTime(result.timestamp ?? 0)}`}
                  </Link>
                  <p className="text-xs text-muted-foreground">Similarity: {Math.round(result.confidence * 100)}% (not a probability)</p>
                  <p className="text-sm break-words whitespace-pre-wrap">{result.excerpt}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

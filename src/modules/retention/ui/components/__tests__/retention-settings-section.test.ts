import { describe, it } from "node:test";
import assert from "node:assert";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { TRPCProvider } from "../../../../../trpc/client";
import type { AppRouter } from "../../../../../trpc/routers/_app";

// tsx compiles JSX to React.createElement, and the components rely on Next.js
// to provide React, so it has to be global before the section is loaded.
(globalThis as { React?: typeof React }).React = React;

type QueryName = "preview" | "requests" | "exports";
type QueryState = { data?: unknown; error?: Error; fetching?: boolean };

const deletionRequest = {
  id: "request-1",
  targetMeetingName: "Example planning call",
  status: "pending",
  scope: "assets",
  trigger: "manual",
  stepStates: {},
  attemptCount: 0,
  lastError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const exportRequest = {
  id: "export-1",
  targetMeetingName: "Example design call",
  status: "processing",
  format: "json",
  errorMessage: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

async function renderSection(states: Partial<Record<QueryName, QueryState>>) {
  const { RetentionSettingsSection } = await import(
    "../retention-settings-section"
  );
  // Keep the seeded states as they are instead of refetching on mount.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retryOnMount: false } },
  });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url: "http://localhost/api/trpc" })],
  });
  const trpc = createTRPCOptionsProxy<AppRouter>({
    client: trpcClient,
    queryClient,
  });
  const keys: Record<QueryName, QueryKey> = {
    preview: trpc.retention.previewRetentionSweep.queryKey(),
    requests: trpc.retention.listDeletionRequests.queryKey({}),
    exports: trpc.retention.listExports.queryKey({}),
  };

  for (const name of Object.keys(states) as QueryName[]) {
    const { data, error, fetching } = states[name]!;
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: keys[name] })
      .setState({
        data,
        dataUpdatedAt: data === undefined ? 0 : Date.now(),
        error: error ?? null,
        status: error ? "error" : "success",
        fetchStatus: fetching ? "fetching" : "idle",
      });
  }

  const providerProps = {
    trpcClient,
    queryClient,
    children: React.createElement(RetentionSettingsSection),
  };

  return renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TRPCProvider, providerProps)
    )
  );
}

const cases = [
  {
    name: "preview",
    title: "Unable to load retention sweep preview",
    message: "The number of meetings affected by the next sweep could not be loaded. Please try again.",
    loading: "Loading retention sweep preview...",
    empty: "0 meeting(s) currently meet",
    emptyData: { eligibleCount: 0, legalHoldCount: 0 },
    loaded: "3 meeting(s) currently meet",
    loadedData: { eligibleCount: 3, legalHoldCount: 1 },
  },
  {
    name: "requests",
    title: "Unable to load deletion requests",
    message: "Some deletion requests may still be pending. Please try again.",
    loading: "Loading deletion requests...",
    empty: "No deletion requests recorded yet.",
    emptyData: [],
    loaded: "Example planning call",
    loadedData: [deletionRequest],
  },
  {
    name: "exports",
    title: "Unable to load export requests",
    message: "Some exports may still be in progress. Please try again.",
    loading: "Loading export requests...",
    empty: "No export requests yet.",
    emptyData: [],
    loaded: "Example design call",
    loadedData: [exportRequest],
  },
] as const;

for (const c of cases) {
  describe(`RetentionSettingsSection ${c.name} query`, () => {
    it("shows only the loading message while loading", async () => {
      const html = await renderSection({});
      assert.ok(html.includes(c.loading));
      assert.ok(!html.includes(c.title));
      assert.ok(!html.includes(c.empty));
    });

    it("shows only the empty state when nothing was found", async () => {
      const html = await renderSection({ [c.name]: { data: c.emptyData } });
      assert.ok(html.includes(c.empty));
      assert.ok(!html.includes(c.title));
      assert.ok(!html.includes(c.loading));
    });

    it("shows an error with Retry instead of the empty state", async () => {
      const html = await renderSection({
        [c.name]: { error: new Error("Example internal detail") },
      });
      assert.ok(html.includes(c.title));
      assert.ok(html.includes(c.message));
      assert.match(html, /Retry<\/button>/);
      assert.ok(!html.includes(c.empty));
      assert.ok(!html.includes(c.loading));
    });

    it("does not show the server's error message", async () => {
      const html = await renderSection({
        [c.name]: { error: new Error("Example internal detail") },
      });
      assert.ok(!html.includes("Example internal detail"));
    });

    it("keeps loaded data visible while retrying a failed refresh", async () => {
      const html = await renderSection({
        [c.name]: {
          data: c.loadedData,
          error: new Error("Example internal detail"),
          fetching: true,
        },
      });
      assert.ok(html.includes(c.title));
      assert.ok(html.includes(c.loaded));
      assert.match(
        html,
        /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Retrying\.\.\.<\/button>/
      );
    });
  });
}

it("separates the editable account policy from the selected workspace owner's read-only policy", async () => {
  const html = await renderSection({
    preview: { data: {
      eligibleCount: 3, legalHoldCount: 1, canRunSweep: false,
      policy: {
        transcriptRetentionDays: 30, recordingRetentionDays: null,
        autoDeleteEnabled: true, deletionMode: "redact_assets", requireExportBeforeDelete: true,
      },
    } },
  });
  assert.match(html, /Save My Account Policy/);
  assert.match(html, /workspace owner’s retention policy \(read-only\)/);
  assert.match(html, /Transcript retention: <\/dt><dd[^>]*>30/);
  assert.match(html, /Recording retention: <\/dt><dd[^>]*>Keep indefinitely/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Run Workspace Sweep Now<\/button>/);
});

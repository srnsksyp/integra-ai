import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { TRPCProvider } from "@/trpc/client";
import type { AppRouter } from "@/trpc/routers/_app";
import type { WorkspaceRole } from "@/modules/workspaces/server/permissions";

(globalThis as { React?: typeof React }).React = React;

test("task controls match workspace role on the meeting and standalone boards", async (t) => {
  const load = createRequire(__filename);
  const path = load.resolve("@/lib/auth-client");
  const previous = load.cache[path];
  load.cache[path] = Object.assign(new Module(path), {
    loaded: true, exports: { authClient: { useSession: () => ({ data: { user: { id: "user-1" } } }) } },
  });
  t.after(() => { if (previous) load.cache[path] = previous; else delete load.cache[path]; });
  const { MeetingTasksBoard } = load("../meeting-tasks-board") as typeof import("../meeting-tasks-board");

  const render = (role: WorkspaceRole, meetingId?: string) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retryOnMount: false } } });
    const trpcClient = createTRPCClient<AppRouter>({
      links: [httpBatchLink({ url: "http://localhost/api/trpc", fetch: async () => { throw new Error("Unexpected test network call"); } })],
    });
    const trpc = createTRPCOptionsProxy<AppRouter>({ client: trpcClient, queryClient });
    queryClient.setQueryData(trpc.workspaces.list.queryKey(), { items: [{ id: "org:team", name: "Team", personalUserId: null, role }], selected: "org:team" });
    queryClient.setQueryData(trpc.tasks.list.queryKey({ meetingId, showCompleted: false, status: undefined, priority: undefined }), [{
      id: "task-1", title: "Example task", meetingId: "meeting-1", meetingName: "Test meeting", description: null,
      priority: "medium", status: "open", assigneeId: "user-1", dueAt: null,
      ownerId: "owner-1", suggestionId: null, completedAt: null, changedBy: "user-1",
      createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    }]);
    queryClient.setQueryData(trpc.tasks.suggestions.queryKey({ meetingId: meetingId ?? "" }), [{
      id: "suggestion-1", title: "Example suggestion", description: "Read only content", priority: "medium",
      meetingId: "meeting-1", ownerId: "owner-1", sourceKey: "source-1", summaryHash: "hash-1", status: "pending",
      createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    }]);
    const providerProps = {
      trpcClient,
      queryClient,
      children: React.createElement(MeetingTasksBoard, { meetingId, workspaceRole: meetingId ? role : undefined }),
    };
    return renderToStaticMarkup(React.createElement(QueryClientProvider, { client: queryClient },
      React.createElement(TRPCProvider, providerProps)));
  };
  for (const role of ["viewer", "member", "admin", "owner"] as const) {
    const manage = role === "admin" || role === "owner";
    for (const meetingId of ["meeting-1", undefined]) {
      const html = render(role, meetingId);
      assert.ok(html.includes("Example task"));
      assert.ok(html.includes(">History</button>"));
      assert.equal(html.includes(">Edit</button>"), manage);
      assert.equal(html.includes(">Delete</button>"), manage);
      assert.equal(html.includes('aria-label="Status for Example task"'), manage);
      if (meetingId) {
        assert.ok(html.includes("Example suggestion"));
        assert.equal(html.includes(">Add task</button>"), role !== "viewer");
        assert.equal(html.includes(">Accept task</button>"), manage);
        assert.equal(html.includes(">Suggest from summary</button>"), manage);
      }
    }
  }
});

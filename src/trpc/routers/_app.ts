import { semanticSearchRouter } from "@/modules/meetings/server/search-procedures";
import { agentsRouter } from "@/modules/agents/server/procedures";
import { dashboardRouter } from "@/modules/dashboard/server/procedures";
import { meetingsRouter } from "@/modules/meetings/server/procedures";
import { meetingTasksRouter } from "@/modules/meetings/server/task-procedures";
import { notificationsRouter } from "@/modules/notifications/server/procedures";
import { retentionRouter } from "@/modules/retention/server/procedures";
import { webhooksRouter } from "@/modules/webhooks/server/procedures";

import { createTRPCRouter } from "../init";

export const appRouter = createTRPCRouter({
  agents: agentsRouter,
  dashboard: dashboardRouter,
  meetings: meetingsRouter,
  semanticSearch: semanticSearchRouter,
  tasks: meetingTasksRouter,
  notifications: notificationsRouter,
  retention: retentionRouter,
  webhooks: webhooksRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;

import type { RouterClient } from "@orpc/server";

import { dashboardStats } from "../dashboard";
import { protectedProcedure, publicProcedure } from "../index";
import { approvalsRouter } from "./approvals";
import { chatRouter } from "./chat";
import { mailRouter } from "./mail";

export const appRouter = {
  healthCheck: publicProcedure.handler(() => {
    return "OK";
  }),
  privateData: protectedProcedure.handler(({ context }) => {
    return {
      message: "This is private",
      user: context.session?.user,
    };
  }),
  dashboard: protectedProcedure.handler(({ context }) =>
    dashboardStats(context.db, context.session.user.id),
  ),
  chat: chatRouter,
  approvals: approvalsRouter,
  mail: mailRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;

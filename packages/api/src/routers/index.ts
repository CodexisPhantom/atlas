import type { RouterClient } from "@orpc/server";

import { dashboardStats } from "../dashboard";
import { protectedProcedure, publicProcedure } from "../index";
import { approvalsRouter } from "./approvals";
import { calendarRouter } from "./calendar";
import { chatRouter } from "./chat";
import { contactsRouter } from "./contacts";
import { mailRouter } from "./mail";
import { notesRouter } from "./notes";
import { tasksRouter } from "./tasks";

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
  notes: notesRouter,
  calendar: calendarRouter,
  contacts: contactsRouter,
  tasks: tasksRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;

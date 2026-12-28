import type { RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { approvalsRouter } from "./approvals";
import { calendarRouter } from "./calendar";
import { chatRouter } from "./chat";
import { contactsRouter } from "./contacts";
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
  chat: chatRouter,
  approvals: approvalsRouter,
  mail: mailRouter,
  calendar: calendarRouter,
  contacts: contactsRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;

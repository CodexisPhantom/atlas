import { atlasAudit } from "@atlas/auth/audit";
import { taskStatuses } from "@atlas/db/schema/tasks";
import { ORPCError } from "@orpc/server";
import { audit } from "evlog";
import { z } from "zod";

import { protectedProcedure } from "../index";
import { createTaskPayloadSchema } from "../tasks/capability";
import { createTask, listTasks, setTaskStatus, TaskNotFoundError } from "../tasks/service";

const id = z.object({ id: z.string().min(1) });

/** Maps service errors to API errors. */
async function guard<T>(run: () => Promise<T>, denied: { id: string; userId: string }): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      audit(
        atlasAudit.AUTH_DENIED({
          actor: { type: "user", id: denied.userId },
          target: { id: denied.id, kind: "task" },
          outcome: "denied",
          reason: "Task not found or not owned",
        }),
      );
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    throw error;
  }
}

export const tasksRouter = {
  list: protectedProcedure
    .input(z.object({ status: z.enum([...taskStatuses, "all"]).optional() }).optional())
    .handler(({ context, input }) =>
      listTasks(context.db, context.session.user.id, input?.status ?? "open"),
    ),

  create: protectedProcedure.input(createTaskPayloadSchema).handler(({ context, input }) =>
    createTask(context.db, {
      userId: context.session.user.id,
      title: input.title,
      priority: input.priority,
      dueDate: input.dueDate,
      source: "manual",
    }),
  ),

  complete: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(() => setTaskStatus(context.db, input.id, context.session.user.id, "completed"), {
      id: input.id,
      userId: context.session.user.id,
    }),
  ),

  reopen: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(() => setTaskStatus(context.db, input.id, context.session.user.id, "open"), {
      id: input.id,
      userId: context.session.user.id,
    }),
  ),
};

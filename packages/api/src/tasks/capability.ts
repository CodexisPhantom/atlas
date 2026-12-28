import type { Database } from "@atlas/db";
import { atlasAudit } from "@atlas/auth/audit";
import { taskPriorities, tasks, type TaskPriority } from "@atlas/db/schema/tasks";
import { and, eq, sql } from "drizzle-orm";
import { audit } from "evlog";
import { z } from "zod";

import { createProposal, type Proposal } from "../approvals/service";
import type { CapabilityRegistry } from "../capabilities/registry";
import type { Capability, ProposalType, Tool, ToolContext } from "../capabilities/types";
import { resolveTimeZone } from "../time";
import { isValidDateString, parseDueDate, parseTaskSentence } from "./parse";
import {
  createTask,
  listTasks,
  setTaskDueDate,
  setTaskPriority,
  setTaskStatus,
  type Task,
  type TaskStatusFilter,
} from "./service";

export const taskPrioritySchema = z.enum(taskPriorities);
export const taskStatusSchema = z.enum(["open", "completed"] as const);

export const taskDueDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date as YYYY-MM-DD")
  .refine(isValidDateString, "Expected a valid calendar date")
  .nullable();

export const createTaskPayloadSchema = z.object({
  title: z.string().trim().min(1).max(500),
  priority: taskPrioritySchema.default("medium"),
  dueDate: taskDueDateSchema.default(null),
});

export const prioritizeTaskPayloadSchema = z.object({
  taskId: z.string().min(1),
  priority: taskPrioritySchema,
  title: z.string().max(500).optional(),
});

export const setTaskDueDatePayloadSchema = z.object({
  taskId: z.string().min(1),
  dueDate: taskDueDateSchema,
  title: z.string().max(500).optional(),
});

export const completeTaskPayloadSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().max(500).optional(),
});

export type TasksCapabilityOptions = {
  db: Database;
  registry: CapabilityRegistry;
  /** Test seam for relative due dates. */
  now?: () => Date;
};

const asString = (value: unknown) => (typeof value === "string" ? value : undefined);

function parsePriorityInput(value: unknown): TaskPriority | null | "invalid" {
  if (value === undefined || value === null) return null;
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return taskPriorities.find((candidate) => candidate === normalized) ?? "invalid";
}

function parseDueInput(now: Date, args: Record<string, unknown>, timeZone: string) {
  if (args.due === null) return { dueDate: null as string | null };
  const raw = asString(args.due);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(none|no due date|clear|remove)$/i.test(trimmed)) {
    return { dueDate: null as string | null };
  }
  const parsed = parseDueDate(trimmed, now, timeZone);
  if (!parsed) {
    return {
      error: `Could not read the due date "${raw}". Use YYYY-MM-DD or a phrase such as Friday or tomorrow.`,
    };
  }
  return { dueDate: parsed };
}

function taskView(task: Task) {
  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    dueDate: task.dueDate,
    status: task.status,
    source: task.source,
  };
}

function auditTaskResult(result: unknown) {
  if (!result || typeof result !== "object") return undefined;
  const task = result as Partial<ReturnType<typeof taskView>>;
  return {
    id: task.id,
    priority: task.priority,
    dueDate: task.dueDate,
    status: task.status,
    source: task.source,
  };
}

function proposalView(proposal: Proposal) {
  return {
    id: proposal.id,
    actionType: proposal.actionType,
    summary: proposal.summary,
    payload: proposal.payload,
    status: proposal.status,
    actor: proposal.actor,
    createdAt: proposal.createdAt,
  };
}

function taskLabel(payload: Record<string, unknown>) {
  return asString(payload.title)?.trim() || asString(payload.taskId) || "task";
}

function previewCreateTask(payload: Record<string, unknown>): string {
  const parsed = createTaskPayloadSchema.safeParse(payload);
  const title = parsed.success ? parsed.data.title : asString(payload.title) || "Untitled task";
  const priority = parsed.success ? parsed.data.priority : asString(payload.priority) || "medium";
  const dueDate = parsed.success
    ? parsed.data.dueDate
    : typeof payload.dueDate === "string"
      ? payload.dueDate
      : null;
  return [`Title: ${title}`, `Priority: ${priority}`, `Due date: ${dueDate ?? "none"}`].join("\n");
}

function previewPrioritizeTask(payload: Record<string, unknown>): string {
  const priority = asString(payload.priority) || "unknown";
  return `Set priority of "${taskLabel(payload)}" to ${priority}`;
}

function previewSetTaskDueDate(payload: Record<string, unknown>): string {
  const dueDate = typeof payload.dueDate === "string" ? payload.dueDate : null;
  return dueDate
    ? `Set due date of "${taskLabel(payload)}" to ${dueDate}`
    : `Clear due date of "${taskLabel(payload)}"`;
}

function previewCompleteTask(payload: Record<string, unknown>): string {
  return `Complete task "${taskLabel(payload)}"`;
}

function createTaskType({ db }: TasksCapabilityOptions): ProposalType {
  return {
    actionType: "create_task",
    schema: createTaskPayloadSchema,
    preview: previewCreateTask,
    auditResult: auditTaskResult,
    async execute(payload, proposal) {
      const parsed = createTaskPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!;
        throw new Error(`Invalid task proposal: ${path.join(".")} ${message}`);
      }
      const task = await createTask(db, {
        userId: proposal.userId,
        title: parsed.data.title,
        priority: parsed.data.priority,
        dueDate: parsed.data.dueDate,
        source: "chat",
      });
      return taskView(task);
    },
  };
}

function prioritizeTaskType({ db }: TasksCapabilityOptions): ProposalType {
  return {
    actionType: "prioritize_task",
    schema: prioritizeTaskPayloadSchema,
    preview: previewPrioritizeTask,
    auditResult: auditTaskResult,
    async execute(payload, proposal) {
      const parsed = prioritizeTaskPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!;
        throw new Error(`Invalid task proposal: ${path.join(".")} ${message}`);
      }
      const task = await setTaskPriority(
        db,
        parsed.data.taskId,
        proposal.userId,
        parsed.data.priority,
      );
      return taskView(task);
    },
  };
}

function setTaskDueDateType({ db }: TasksCapabilityOptions): ProposalType {
  return {
    actionType: "set_task_due_date",
    schema: setTaskDueDatePayloadSchema,
    preview: previewSetTaskDueDate,
    auditResult: auditTaskResult,
    async execute(payload, proposal) {
      const parsed = setTaskDueDatePayloadSchema.safeParse(payload);
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!;
        throw new Error(`Invalid task proposal: ${path.join(".")} ${message}`);
      }
      const task = await setTaskDueDate(
        db,
        parsed.data.taskId,
        proposal.userId,
        parsed.data.dueDate,
      );
      return taskView(task);
    },
  };
}

function completeTaskType({ db }: TasksCapabilityOptions): ProposalType {
  return {
    actionType: "complete_task",
    schema: completeTaskPayloadSchema,
    preview: previewCompleteTask,
    auditResult: auditTaskResult,
    async execute(payload, proposal) {
      const parsed = completeTaskPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!;
        throw new Error(`Invalid task proposal: ${path.join(".")} ${message}`);
      }
      const task = await setTaskStatus(db, parsed.data.taskId, proposal.userId, "completed");
      return taskView(task);
    },
  };
}

async function resolveTask(
  db: Database,
  userId: string,
  args: Record<string, unknown>,
): Promise<Task | { error: string }> {
  const id = asString(args.taskId);
  if (id) {
    const [task] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId)));
    if (!task) {
      audit(
        atlasAudit.AUTH_DENIED({
          actor: { type: "agent", id: "chat" },
          target: { id, kind: "task" },
          outcome: "denied",
          reason: "Task not found or not owned",
        }),
      );
      return { error: `Task "${id}" not found. Use list_tasks to see task ids.` };
    }
    return task;
  }
  const rawTitle = asString(args.title);
  if (!rawTitle?.trim()) return { error: "Provide taskId, or the task title." };
  const rows = await db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.userId, userId), eq(sql`lower(${tasks.title})`, rawTitle.trim().toLowerCase())),
    );
  const open = rows.filter((task) => task.status === "open");
  const matches = open.length ? open : rows;
  if (matches.length === 0) {
    return { error: `Task "${rawTitle}" not found. Use list_tasks to see tasks.` };
  }
  if (matches.length > 1) {
    return {
      error: `Several tasks match "${rawTitle}". Provide a taskId: ${matches
        .map((task) => task.id)
        .join(", ")}.`,
    };
  }
  return matches[0]!;
}

function createTaskTools(
  { db, registry, now = () => new Date() }: TasksCapabilityOptions,
  context: ToolContext,
): Tool[] {
  const timeZone = resolveTimeZone(context.timeZone);
  const propose = async (
    userId: string,
    sessionId: string,
    callId: string,
    actionType: string,
    summary: string,
    payload: Record<string, unknown>,
  ) => {
    const proposal = await createProposal(
      db,
      {
        userId,
        actor: "chat",
        actionType,
        summary,
        payload,
        idempotencyKey: `chat:${sessionId}:${callId}`,
      },
      registry,
    );
    return proposalView(proposal);
  };

  const requireOpen = (task: Task): Task | { error: string } => {
    if (task.status === "completed") {
      return { error: `Task "${task.title}" is already completed.` };
    }
    return task;
  };

  return [
    {
      definition: {
        name: "list_tasks",
        description:
          "List tasks, sorted by due date and priority. Defaults to open tasks. Read-only.",
        parameters: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["open", "completed", "all"],
              description: "Which tasks to list. Defaults to open.",
            },
          },
        },
      },
      async run(args) {
        const status =
          args.status === "completed" || args.status === "all" || args.status === "open"
            ? (args.status as TaskStatusFilter)
            : "open";
        const rows = await listTasks(db, context.userId, status);
        return { tasks: rows.slice(0, 100).map(taskView) };
      },
    },
    {
      definition: {
        name: "create_task",
        description:
          "Propose creating a task for the user to approve. Nothing is created until " +
          'approval. Pass a natural-language sentence such as "remind me to call Paul ' +
          'Friday, high priority" or a title with optional priority and due date. ' +
          "The due date is read from the sentence.",
        parameters: {
          type: "object",
          properties: {
            sentence: {
              type: "string",
              description:
                'Natural-language task sentence, for example "remind me to call Paul Friday, high priority".',
            },
            title: {
              type: "string",
              description: "Task title when already separated from the due date and priority.",
            },
            priority: {
              type: "string",
              enum: [...taskPriorities],
              description: "Task priority. Defaults to medium.",
            },
            due: {
              type: "string",
              description: "Due date as YYYY-MM-DD or natural language such as Friday or tomorrow.",
            },
          },
        },
      },
      async run(args, call) {
        const rawText = asString(args.sentence);
        const rawTitle = asString(args.title);
        const source = rawText ?? rawTitle;
        if (!source?.trim()) return { error: "Provide a sentence or a title." };
        const currentTime = now();

        const priorityInput = parsePriorityInput(args.priority);
        if (priorityInput === "invalid") {
          return { error: `priority must be one of: ${taskPriorities.join(", ")}` };
        }

        const dueInput = parseDueInput(currentTime, args, timeZone);
        if (dueInput && "error" in dueInput) return dueInput;

        const trimmedTitle = rawTitle?.trim();
        const explicitTitleOnly =
          !rawText &&
          trimmedTitle !== undefined &&
          trimmedTitle !== "" &&
          (priorityInput !== null || dueInput !== null);
        const parsed =
          explicitTitleOnly && trimmedTitle
            ? {
                title: trimmedTitle,
                priority: "medium" as TaskPriority,
                dueDate: null as string | null,
              }
            : parseTaskSentence(source, currentTime, timeZone);
        const title = rawText && trimmedTitle ? trimmedTitle : parsed.title;
        const priority = priorityInput ?? parsed.priority;
        const dueDate = dueInput ? dueInput.dueDate : parsed.dueDate;

        const checked = createTaskPayloadSchema.safeParse({ title, priority, dueDate });
        if (!checked.success) {
          const issues = checked.error.issues.map((i) => `${i.path.join(".")} ${i.message}`);
          return { error: `Invalid task: ${issues.join("; ")}` };
        }
        const draft = checked.data;
        return propose(
          context.userId,
          context.sessionId,
          call.id,
          "create_task",
          `Create task "${draft.title}"`,
          draft,
        );
      },
    },
    {
      definition: {
        name: "prioritize_task",
        description:
          "Propose changing the priority of an existing task. Nothing changes until the " +
          "user approves the proposal.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string", description: "Task id from list_tasks." },
            title: {
              type: "string",
              description: "Exact task title when the id is unknown.",
            },
            priority: {
              type: "string",
              enum: [...taskPriorities],
              description: "New priority.",
            },
          },
          required: ["priority"],
        },
      },
      async run(args, call) {
        const priority = parsePriorityInput(args.priority);
        if (priority === "invalid" || priority === null) {
          return { error: `priority must be one of: ${taskPriorities.join(", ")}` };
        }
        const found = await resolveTask(db, context.userId, args);
        if ("error" in found) return found;
        const task = requireOpen(found);
        if ("error" in task) return task;
        const safe = prioritizeTaskPayloadSchema.safeParse({
          taskId: task.id,
          priority,
          title: task.title,
        });
        if (!safe.success) return { error: "Invalid task proposal payload." };
        return propose(
          context.userId,
          context.sessionId,
          call.id,
          "prioritize_task",
          `Set "${task.title}" priority to ${priority}`,
          safe.data,
        );
      },
    },
    {
      definition: {
        name: "set_task_due_date",
        description:
          "Propose setting or clearing the due date of an existing task. Nothing changes " +
          "until the user approves the proposal.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string", description: "Task id from list_tasks." },
            title: {
              type: "string",
              description: "Exact task title when the id is unknown.",
            },
            due: {
              type: "string",
              description:
                "New due date as YYYY-MM-DD or natural language such as Friday or tomorrow. " +
                'Use "none" to clear it.',
            },
          },
        },
      },
      async run(args, call) {
        const dueInput = parseDueInput(now(), args, timeZone);
        if (!dueInput) return { error: "Provide due." };
        if ("error" in dueInput) return dueInput;
        const found = await resolveTask(db, context.userId, args);
        if ("error" in found) return found;
        const task = requireOpen(found);
        if ("error" in task) return task;
        const safe = setTaskDueDatePayloadSchema.safeParse({
          taskId: task.id,
          dueDate: dueInput.dueDate,
          title: task.title,
        });
        if (!safe.success) return { error: "Invalid task proposal payload." };
        const summary = dueInput.dueDate
          ? `Set due date of "${task.title}" to ${dueInput.dueDate}`
          : `Clear due date of "${task.title}"`;
        return propose(
          context.userId,
          context.sessionId,
          call.id,
          "set_task_due_date",
          summary,
          safe.data,
        );
      },
    },
    {
      definition: {
        name: "complete_task",
        description:
          "Propose marking a task complete. Nothing changes until the user approves the proposal.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string", description: "Task id from list_tasks." },
            title: {
              type: "string",
              description: "Exact task title when the id is unknown.",
            },
          },
        },
      },
      async run(args, call) {
        const found = await resolveTask(db, context.userId, args);
        if ("error" in found) return found;
        const task = requireOpen(found);
        if ("error" in task) return task;
        const safe = completeTaskPayloadSchema.safeParse({ taskId: task.id, title: task.title });
        if (!safe.success) return { error: "Invalid task proposal payload." };
        return propose(
          context.userId,
          context.sessionId,
          call.id,
          "complete_task",
          `Complete task "${task.title}"`,
          safe.data,
        );
      },
    },
  ];
}

export function createTasksCapability(options: TasksCapabilityOptions): Capability {
  return {
    name: "tasks",
    proposalTypes: [
      createTaskType(options),
      prioritizeTaskType(options),
      setTaskDueDateType(options),
      completeTaskType(options),
    ],
    tools: (context) => createTaskTools(options, context),
  };
}

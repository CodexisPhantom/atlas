import { appRouter } from "@atlas/api/routers/index";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { auditRedactPreset, initLogger } from "evlog";
import { createAuthMiddleware, type BetterAuthInstance } from "evlog/better-auth";
import { createFsDrain } from "evlog/fs";
import { evlog, type EvlogVariables } from "evlog/hono";
import { Hono } from "hono";
import { cors } from "hono/cors";

import { createAuditSink } from "./audit";
import { startCalendarSync } from "./calendar-sync";
import { startCardSync } from "./card-sync";
import { createContext } from "./context";
import { encryptionKey } from "./encryption";
import { desktopOrigins, ENV } from "./env.server";
import { startMailSync } from "./mail-sync";
import { mailPrivacy } from "./privacy";
import { ai, auth, db, embedder } from "./services";

// Fail fast at boot on a missing or malformed key.
const key = encryptionKey();
if (process.env.NODE_ENV !== "test") {
  startMailSync(db, key, undefined, ai, mailPrivacy, undefined, undefined, embedder);
  startCalendarSync(db, key);
  startCardSync(db, key);
}

const devDrain = process.env.NODE_ENV === "production" ? undefined : createFsDrain();
const auditSink = createAuditSink(".audit");

initLogger({
  env: { service: "atlas-server" },
  // Credentials and auth headers never reach a drain, audit payload diffs included.
  redact: auditRedactPreset,
  // Request events and standalone audit() events share these drains. Each fails on its own.
  drain: async (ctx) => {
    await Promise.allSettled([devDrain?.(ctx), auditSink(ctx)]);
  },
});

const identifyUser = createAuthMiddleware(auth as BetterAuthInstance, {
  exclude: ["/api/auth/**"],
  maskEmail: true,
});

const app = new Hono<EvlogVariables>();

app.use(evlog());
app.use("*", async (c, next) => {
  await identifyUser(c.get("log"), c.req.raw.headers, c.req.path);
  await next();
});

app.use(
  "/*",
  cors({
    origin: [ENV.CORS_ORIGIN, ...desktopOrigins],
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);

app.on(["POST", "GET"], "/api/auth/*", async (c) => auth.handler(c.req.raw));

export const apiHandler = new OpenAPIHandler(appRouter, {
  plugins: [
    new OpenAPIReferencePlugin({
      schemaConverters: [new ZodToJsonSchemaConverter()],
    }),
  ],
  interceptors: [
    onError((error) => {
      console.error(error);
    }),
  ],
});

export const rpcHandler = new RPCHandler(appRouter, {
  interceptors: [
    onError((error) => {
      console.error(error);
    }),
  ],
});

app.use("/*", async (c, next) => {
  const context = await createContext({ context: c });

  const rpcResult = await rpcHandler.handle(c.req.raw, {
    prefix: "/rpc",
    context: context,
  });

  if (rpcResult.matched) {
    return c.newResponse(rpcResult.response.body, rpcResult.response);
  }

  const apiResult = await apiHandler.handle(c.req.raw, {
    prefix: "/api-reference",
    context: context,
  });

  if (apiResult.matched) {
    return c.newResponse(apiResult.response.body, apiResult.response);
  }

  await next();
});

app.get("/", (c) => {
  return c.text("OK");
});

export default app;

import { createAuth } from "@atlas/auth";
import { createDb } from "@atlas/db";

import { ENV, desktopOrigins } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db, desktopOrigins);

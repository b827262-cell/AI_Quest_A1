import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  assertStudentAuthConfig,
  createStudentAuthRuntime,
  resolveStudentAuthConfig
} from "@ai-smartbook/auth/server";
import {
  loadStudentRuntimeConfig,
  createDataSource,
  type StudentDataSource
} from "@ai-smartbook/student-runtime";
import { DEFAULT_APPEARANCE } from "@ai-smartbook/schema";
import {
  createStudentAuthRouter,
  createStudentSessionMiddleware,
  createStudentLearningHistoryRouter,
  oversizeJsonBodyHandler,
  invalidJsonBodyHandler,
  apiNotFoundHandler,
  createStudentNotesRouter,
  MAX_STUDENT_NOTE_BODY_BYTES,
  MAX_LEARNING_HISTORY_BODY_BYTES
} from "@ai-smartbook/auth/express";
import { createStudentQuestionsRouter } from "./student-questions";
import { createStudentAiAskRouter } from "./student-ai-ask";
import { createStudentRagRouter, resolveStudentRagEnv } from "./student-rag";
import { resolveStudentAuthDbPath } from "./student-auth-db-path";
import { createReadyCheck, registerHealthRoutes } from "./health-routes";
import { logServerError, registerStudentBookRoutes } from "./student-book-routes";

// Load the repository-root .env the same way the admin API does, filling only
// values the launch environment did not provide. Without this the student API
// falls back to production defaults such as /opt/AI-Stu-R1/data/student.db.
const rootEnvPath = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnvPath)) {
  for (const line of readFileSync(rootEnvPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const [, key, raw] = match;
    if (process.env[key] !== undefined) continue;
    let value = raw;
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    process.env[key] = value;
  }
}

const config = loadStudentRuntimeConfig();
const studentAuthConfig = resolveStudentAuthConfig(process.env);
assertStudentAuthConfig(studentAuthConfig);
const studentAuthDbPath = resolveStudentAuthDbPath();
const studentAuthRuntime = createStudentAuthRuntime(studentAuthDbPath, studentAuthConfig);

// Build the data source defensively: a missing/unopenable SQLite file (e.g.
// the student.db has not been synced yet) must not crash the server. We keep
// the process alive and answer data endpoints with an explicit 503 instead.
// The failure detail stays in the server log (stable class/code only) and is
// never echoed to a client.
let dataSource: StudentDataSource | null = null;
try {
  dataSource = createDataSource(config);
} catch (err) {
  logServerError("stu-api", "data source unavailable", err);
}

if (process.env.TRUST_PROXY !== undefined) {
  console.warn("TRUST_PROXY is no longer used for client IP resolution; only loopback Cloudflare headers are trusted.");
}
const app = express();
app.use("/api/student/learning-history", express.json({ limit: MAX_LEARNING_HISTORY_BODY_BYTES }));
app.use("/api/student/notes", express.json({ limit: MAX_STUDENT_NOTE_BODY_BYTES }));
app.use(express.json());

// Liveness/readiness probes are public and registered ahead of both the auth
// boundary and the SPA fallback, so a probe never needs a session and never
// receives index.html. In remote-api mode readiness asks the admin API's own
// public probe: the local data source proxies an authenticated admin route and
// would always answer 503 here. The result is never returned to the caller.
registerHealthRoutes(app, createReadyCheck({
  mode: config.mode,
  remoteApiBaseUrl: config.remoteApiBaseUrl,
  getDataSource: () => dataSource
}));

// Appearance is authored in the admin system; the standalone student server
// serves the schema defaults so the SPA never 404s on boot.
app.get("/api/appearance-settings", (_req, res) => {
  res.json({ settings: DEFAULT_APPEARANCE });
});

// Google OAuth and session restore are public auth boundaries. All learning
// endpoints below them require the same server-side Student session.
app.use("/api/student/auth", createStudentAuthRouter(studentAuthRuntime.auth, studentAuthConfig));
app.use("/api/student/ai-ask", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
app.use("/api/student", createStudentSessionMiddleware(studentAuthRuntime.auth, studentAuthConfig));
app.use("/api/student", createStudentQuestionsRouter(studentAuthRuntime, studentAuthConfig));
app.use("/api/student", createStudentAiAskRouter({ learningHistory: studentAuthRuntime.learningHistory }, studentAuthConfig));
app.use("/api/student", createStudentNotesRouter({ notes: studentAuthRuntime.notes, learningHistory: studentAuthRuntime.learningHistory }, studentAuthConfig));
app.use("/api/student", createStudentLearningHistoryRouter(studentAuthRuntime.learningHistory, studentAuthConfig));

// Scoped RAG question endpoint: session + completed profile are already
// enforced by the middleware above; the route derives studentId/bookId from
// the session and route parameter, never from the request body.
app.use("/api/student", createStudentRagRouter({
  getDataSource: () => dataSource,
  env: resolveStudentRagEnv()
}));

// ---- Student API (read-only) ---------------------------------------------
registerStudentBookRoutes(app, {
  getDataSource: () => dataSource,
  mode: config.mode,
  chatMode: config.chatMode,
  uploadDir: config.uploadDir
});

// ---- Static frontend (production) ----------------------------------------
const publicDir = resolve(config.publicDir);
if (existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.sendFile(resolve(publicDir, "index.html"));
  });
}

// Unmatched `/api/*` requests answer JSON instead of Express' HTML 404 page.
// Non-API paths fall through to the static/SPA behaviour above.
app.use(apiNotFoundHandler());

// Last error boundary: oversize JSON bodies answer a stable JSON 413 instead of
// Express' HTML page (which prints a stack trace in development). Only the
// learning-history endpoints use BATCH_TOO_LARGE; every other route answers the
// generic PAYLOAD_TOO_LARGE. A body that is not valid JSON answers JSON 400, and
// non-parser errors keep the default behaviour.
app.use(oversizeJsonBodyHandler());
app.use(invalidJsonBodyHandler());

app.listen(config.apiPort, () => {
  console.log(
    `AI-Stu-R1 student API listening on ${config.apiPort} (mode=${config.mode}, chat=${config.chatMode})`
  );
});

export { app };

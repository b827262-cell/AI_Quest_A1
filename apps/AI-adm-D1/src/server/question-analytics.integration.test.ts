import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createDbHandle, type LearningHistoryRecord } from "@ai-smartbook/db";
import { createAdminApp } from "./app";
import { createAdminTestDependencies } from "./dependencies";

const origin = "http://127.0.0.1:5174";
const paths = ["/api/admin/question-analytics/overview", "/api/admin/question-analytics/daily", "/api/admin/question-analytics/keywords"];
const dirs: string[] = [];
const handles: Array<ReturnType<typeof createDbHandle>> = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "question-analytics-"));
  dirs.push(dir);
  const handle = createDbHandle(join(dir, "test.sqlite"));
  handles.push(handle);
  const dependencies = createAdminTestDependencies({ NODE_ENV: "test", ADMIN_API_TOKEN: "test-admin-token", ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "test-password", ADMIN_ALLOWED_ORIGINS: origin, AI_PROVIDER: "mock", AI_GATEWAY_ENABLED: "false", AI_CREDENTIAL_ENCRYPTION_KEY: "test-only-encryption-key-0123456789", STUDENT_SESSION_SECRET: "test-only-student-session-secret-0123456789" }, handle);
  return { app: createAdminApp(dependencies), repos: dependencies.repos };
}
function entry(id: string, question: string, askedAt: string, answer?: string): LearningHistoryRecord {
  return { id, question, askedAt, category: "math", sourceType: "manual", strategy: "api", answer, syncVersion: 1 };
}

describe("admin question analytics integration", () => {
  it("requires admin authentication and rejects disallowed origins", async () => {
    const { app } = fixture();
    for (const path of paths) {
      const anonymous = await request(app).get(path);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers["cache-control"]).toBe("no-store");
      const denied = await request(app).get(path).set("x-admin-token", "test-admin-token").set("Origin", "https://evil.example");
      expect(denied.status).toBe(403);
      expect(denied.headers["cache-control"]).toBe("no-store");
    }
  });
  it("accepts an authenticated admin session", async () => {
    const { app } = fixture();
    const login = await request(app).post("/api/admin/auth/login").set("Origin", origin).send({ username: "admin", password: "test-password" });
    expect(login.status).toBe(200);
    const cookie = (login.headers["set-cookie"] as unknown as string[]).map((value) => value.split(";", 1)[0]).join("; ");
    for (const path of paths) expect((await request(app).get(path).set("Cookie", cookie)).status).toBe(200);
  });
  it("validates filters on all endpoints", async () => {
    const { app } = fixture();
    for (const path of paths) {
      for (const query of ["from=2026-13-01", "from=2026-02-30", "from=2026-11-02&to=2026-11-01", "limit=31", "unknown=1"]) {
        const response = await request(app).get(`${path}?${query}`).set("x-admin-token", "test-admin-token");
        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: "INVALID_ANALYTICS_QUERY" });
        expect(response.headers["cache-control"]).toBe("no-store");
      }
    }
  });
  it("rejects daily ranges longer than 366 inclusive Taipei days", async () => {
    const { app } = fixture();
    const accepted = await request(app)
      .get("/api/admin/question-analytics/daily?from=2024-01-01&to=2024-12-31")
      .set("x-admin-token", "test-admin-token");
    expect(accepted.status).toBe(200);
    expect(accepted.body.days).toHaveLength(366);
    expect(accepted.body.from).toBe("2024-01-01");
    expect(accepted.body.to).toBe("2024-12-31");

    const rejected = await request(app)
      .get("/api/admin/question-analytics/daily?from=2024-01-01&to=2025-01-01")
      .set("x-admin-token", "test-admin-token");
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ error: "INVALID_ANALYTICS_QUERY" });
  });
  it("returns aggregate metrics, daily trends and keywords without private notes or email", async () => {
    const { app, repos } = fixture();
    const alice = repos.studentUsers.create({ googleSubject: "alice", email: "alice.private@example.test", displayName: "Alice" });
    const bob = repos.studentUsers.create({ googleSubject: "bob", email: "bob.private@example.test", displayName: "Bob" });
    repos.studentLearningHistory.upsertBatch(alice.id, [entry("a1", "gravity physics", "2026-11-01T02:00:00.000Z", "answer"), entry("a2", "gravity algebra ZXQPRIVATE88", "2026-11-02T02:00:00.000Z")]);
    repos.studentLearningHistory.upsertBatch(bob.id, [entry("b1", "gravity physics", "2026-11-02T03:00:00.000Z", "answer")]);
    repos.studentNotes.create(alice.id, { entryId: "a1", content: "SECRET_PRIVATE_NOTE_TEXT" });
    const results = await Promise.all(paths.map((path) => request(app).get(`${path}?from=2026-11-01&to=2026-11-03`).set("x-admin-token", "test-admin-token")));
    for (const response of results) {
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      for (const secret of ["SECRET_PRIVATE_NOTE_TEXT", "alice.private@example.test", "bob.private@example.test", "ZXQPRIVATE88", "algebra"]) expect(response.text).not.toContain(secret);
    }
    expect(results[0].body).toMatchObject({ totalQuestions: 3, activeStudents: 2, answeredCount: 2, answerCoverageRate: 0.6667, convertedToNoteCount: 1, noteConversionRate: 0.3333 });
    expect(results[1].body.days).toEqual([
      { date: "2026-11-01", total: 1, googleAi: 0, api: 1, answered: 1 },
      { date: "2026-11-02", total: 2, googleAi: 0, api: 2, answered: 1 },
      { date: "2026-11-03", total: 0, googleAi: 0, api: 0, answered: 0 }
    ]);
    expect(results[2].body.keywords).toEqual(expect.arrayContaining([{ term: "gravity", count: 3, categories: ["math"] }, { term: "physics", count: 2, categories: ["math"] }]));
    const filtered = await request(app).get(`${paths[0]}?category=math&strategy=google-ai&from=&to=&includeDeleted=1`).set("x-admin-token", "test-admin-token");
    expect(filtered.status).toBe(200);
    expect(filtered.body.totalQuestions).toBe(0);
  });
});

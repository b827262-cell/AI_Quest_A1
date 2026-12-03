import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  accessLoginViaRawHttp, completeStudentProfileViaRawHttp, rawHttpRequest, startStudentTestApp, STUDENT_TEST_ORIGIN
} from "./testApp";

it("scopes private questions and drafts, then publishes and saves a selected answer once", async () => {
  const app = await startStudentTestApp({ sessionTtlMs: 3_600_000 });
  try {
    async function login(name: string) {
      const cookie = await accessLoginViaRawHttp(app.baseUrl, app.assertion({ sub: name, email: `${name}@example.test` }));
      await completeStudentProfileViaRawHttp(app.baseUrl, cookie, name);
      return cookie;
    }
    async function request(path: string, cookie = "", method = "GET", body?: unknown, origin = STUDENT_TEST_ORIGIN) {
      const response = await rawHttpRequest(new URL(`/api/student/questions${path}`, app.baseUrl), {
        method, headers: { cookie, origin, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, data: JSON.parse(response.bodyText) };
    }
    const owner = await login("owner");
    const peer = await login("peer");
    const privateId = randomUUID();
    const publicId = randomUUID();
    expect((await request("")).status).toBe(401);
    expect((await request("", owner, "POST", { id: privateId, title: "私人題目", visibility: "private" }, "https://invalid.example")).status).toBe(403);
    const privateBody = { id: privateId, title: "私人題目", visibility: "private", topic: "私人主題" };
    expect((await request("", owner, "POST", privateBody)).status).toBe(201);
    expect((await request("", owner, "POST", privateBody)).status).toBe(200);
    expect((await request("", owner, "POST", { id: publicId, title: "公開題目", visibility: "community", topic: "統計" })).status).toBe(201);
    expect((await request("", peer)).data).toMatchObject({ questions: [{ id: publicId }], topics: ["統計"] });
    expect((await request("", peer)).data.questions).toHaveLength(1);
    expect((await request(`/${privateId}/answers`, peer)).status).toBe(404);
    const answer = { content: "回答草稿", source: "platform" };
    expect((await request(`/${privateId}/answer`, peer, "PUT", { ...answer, publish: false })).status).toBe(404);
    expect((await request(`/${publicId}/answer`, peer, "PUT", { ...answer, publish: false })).status).toBe(200);
    expect((await request("?view=drafts", peer)).data.questions).toMatchObject([{ id: publicId, draft: answer }]);
    expect((await request("?view=mine", owner)).data.questions.find((q: { id: string }) => q.id === publicId)).toMatchObject({ draft: null, answerCount: 0 });
    expect((await request(`/${publicId}/answers`, owner)).data.answers).toEqual([]);

    const submitted = { ...answer, content: "已編輯的回答", publish: true };
    expect((await request(`/${publicId}/answer`, peer, "PUT", submitted)).status).toBe(200);
    expect((await request(`/${publicId}/answer`, peer, "PUT", { ...answer, publish: false })).status).toBe(409);
    expect((await request("?view=answered", peer)).data.questions).toMatchObject([{ id: publicId, draft: null, answered: true }]);
    const published = (await request(`/${publicId}/answers`, owner)).data.answers[0];
    expect(published).toMatchObject({ content: submitted.content, source: "platform", mine: false });

    const notePath = `/${publicId}/note`;
    const note = (await request(notePath, owner, "POST", { answerId: published.id })).data.note;
    expect(note).toMatchObject({ title: "公開題目", content: "## 平台 AI 協助\n\n已編輯的回答", tags: ["統計"] });
    expect((await request(notePath, owner, "POST", { answerId: published.id })).data.note.id).toBe(note.id);
    expect((await request(`/from-note/${note.id}`, peer, "POST")).status).toBe(404);
    const sourceNote = app.runtime.notes.create(note.studentId, { type: "text", title: "熱門題目", content: "什麼是統計學？" });
    const imported = await request(`/from-note/${sourceNote.id}`, owner, "POST");
    expect(imported.status).toBe(200);
    expect((await request(`/from-note/${sourceNote.id}`, owner, "POST")).data.id).toBe(imported.data.id);
    expect((await request("?view=mine", owner)).data.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: imported.data.id, title: "什麼是統計學？", visibility: "private" })
    ]));
  } finally {
    await app.close();
  }
});

it("rejects anonymous access on every endpoint, isolates drafts per student, and scopes note conversion retries", async () => {
  const app = await startStudentTestApp({ sessionTtlMs: 3_600_000 });
  try {
    async function login(name: string) {
      const cookie = await accessLoginViaRawHttp(app.baseUrl, app.assertion({ sub: name, email: `${name}@example.test` }));
      await completeStudentProfileViaRawHttp(app.baseUrl, cookie, name);
      return cookie;
    }
    async function request(path: string, cookie = "", method = "GET", body?: unknown, origin: string | null = STUDENT_TEST_ORIGIN) {
      const headers: Record<string, string> = { cookie, "content-type": "application/json" };
      if (origin !== null) headers.origin = origin;
      const response = await rawHttpRequest(new URL(`/api/student/questions${path}`, app.baseUrl), {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, data: JSON.parse(response.bodyText) };
    }
    const owner = await login("iso-owner");
    const peer = await login("iso-peer");
    const viewer = await login("iso-viewer");
    const privateId = randomUUID();
    const publicId = randomUUID();
    await request("", owner, "POST", { id: privateId, title: "私人題目", visibility: "private", topic: "私人主題" });
    await request("", owner, "POST", { id: publicId, title: "公開題目", visibility: "community", topic: "統計" });

    // Anonymous sessions are rejected on every questions endpoint, not just the feed.
    expect((await request(`/${publicId}/answers`)).status).toBe(401);
    expect((await request(`/${publicId}/answer`, "", "PUT", { content: "x", source: "manual", publish: false })).status).toBe(401);
    expect((await request(`/${publicId}/note`, "", "POST", { answerId: "a" })).status).toBe(401);
    expect((await request("/from-note/n1", "", "POST")).status).toBe(401);
    expect((await request("", "", "POST", { id: randomUUID(), title: "t", visibility: "private" })).status).toBe(401);

    // A foreign student cannot claim another student's question id.
    expect((await request("", peer, "POST", { id: privateId, title: "搶號", visibility: "private" })).status).toBe(409);

    // Drafts and private questions never leak across accounts.
    expect((await request(`/${publicId}/answer`, peer, "PUT", { content: "未發布草稿", source: "manual", publish: false })).status).toBe(200);
    expect((await request("?view=drafts", owner)).data.questions).toEqual([]);
    expect((await request("?view=drafts", peer)).data.questions).toMatchObject([{ id: publicId, draft: { content: "未發布草稿" } }]);
    expect((await request("?view=mine", peer)).data.questions.map((q: { id: string }) => q.id)).not.toContain(privateId);
    expect((await request(`/${publicId}/answers`, viewer)).data.answers).toEqual([]);

    // Only published answers are disclosed, and only the author sees mine: true.
    expect((await request(`/${publicId}/answer`, peer, "PUT", { content: "已發布回答", source: "manual", publish: true })).status).toBe(200);
    const viewerFeed = (await request("", viewer)).data;
    expect(viewerFeed.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: publicId, answerCount: 1, answered: false, draft: null })
    ]));
    expect(viewerFeed.questions.map((q: { id: string }) => q.id)).not.toContain(privateId);
    expect(viewerFeed.topics).toEqual(["統計"]);
    const viewerAnswers = (await request(`/${publicId}/answers`, viewer)).data.answers;
    expect(viewerAnswers).toHaveLength(1);
    expect(viewerAnswers[0]).toMatchObject({ content: "已發布回答", mine: false });

    // Mutating endpoints enforce the Origin allowlist: a missing, foreign, or
    // same-host-but-not-allowlisted Origin is rejected on every mutation route.
    const badOrigin = "https://evil.example";
    expect((await request(`/${publicId}/answer`, peer, "PUT", { content: "x", source: "manual", publish: false }, badOrigin)).status).toBe(403);
    expect((await request(`/${publicId}/note`, peer, "POST", { answerId: viewerAnswers[0].id }, badOrigin)).status).toBe(403);
    expect((await request("/from-note/whatever", peer, "POST", undefined, badOrigin)).status).toBe(403);
    expect((await request(`/${publicId}/note`, peer, "POST", { answerId: viewerAnswers[0].id }, null)).status).toBe(403);
    expect((await request(`/${publicId}/note`, peer, "POST", { answerId: viewerAnswers[0].id }, app.baseUrl)).status).toBe(403);

    // Each student gets an owner-scoped copy of a published answer; retries are idempotent.
    const answerId = viewerAnswers[0].id;
    const ownerNote = (await request(`/${publicId}/note`, owner, "POST", { answerId })).data.note;
    const peerNote = (await request(`/${publicId}/note`, peer, "POST", { answerId })).data.note;
    expect(peerNote.id).not.toBe(ownerNote.id);
    expect(peerNote.studentId).not.toBe(ownerNote.studentId);
    expect(peerNote.content).toContain("## 回答");
    expect((await request(`/${publicId}/note`, owner, "POST", { answerId })).data.note.id).toBe(ownerNote.id);

    // Answer source drives the copied note's heading.
    expect((await request(`/${publicId}/answer`, viewer, "PUT", { content: "Google 回答", source: "google", publish: true })).status).toBe(200);
    const googleAnswer = (await request(`/${publicId}/answers`, owner)).data.answers
      .find((a: { source: string }) => a.source === "google");
    const googleNote = (await request(`/${publicId}/note`, owner, "POST", { answerId: googleAnswer.id })).data.note;
    expect(googleNote.content).toContain("## Google AI 協助");

    // A tombstoned copy is replaced exactly once, then stable again.
    app.runtime.notes.tombstone(ownerNote.studentId, ownerNote.id);
    const replacement = (await request(`/${publicId}/note`, owner, "POST", { answerId })).data.note;
    expect(replacement.id).not.toBe(ownerNote.id);
    expect((await request(`/${publicId}/note`, owner, "POST", { answerId })).data.note.id).toBe(replacement.id);

    // from-note stays owner-scoped, idempotent, and rejects deleted or empty notes.
    const sourceNote = app.runtime.notes.create(ownerNote.studentId, { type: "text", title: "轉換題目", content: "什麼是抽樣？" });
    const imported = await request(`/from-note/${sourceNote.id}`, owner, "POST");
    expect(imported.status).toBe(200);
    expect((await request(`/from-note/${sourceNote.id}`, owner, "POST")).data.id).toBe(imported.data.id);
    expect((await request(`/from-note/${sourceNote.id}`, peer, "POST")).status).toBe(404);
    app.runtime.notes.tombstone(ownerNote.studentId, sourceNote.id);
    expect((await request(`/from-note/${sourceNote.id}`, owner, "POST")).status).toBe(404);
    const emptyNote = app.runtime.notes.create(ownerNote.studentId, { type: "text", title: "", content: "" });
    expect((await request(`/from-note/${emptyNote.id}`, owner, "POST")).status).toBe(400);

    // Malformed queries and bodies are rejected before touching the store.
    expect((await request("?view=bogus", owner)).status).toBe(400);
    expect((await request(`/${publicId}/answers?offset=-1`, owner)).status).toBe(400);
    expect((await request("", owner, "POST", { title: "缺 id" })).status).toBe(400);
    expect((await request(`/${publicId}/answer`, owner, "PUT", { content: "" })).status).toBe(400);
    expect((await request(`/${publicId}/note`, owner, "POST", {})).status).toBe(400);
  } finally {
    await app.close();
  }
});

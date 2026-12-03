import { randomUUID } from "node:crypto";
import express from "express";
import { originGuard } from "@ai-smartbook/auth/express";
import type { StudentAuthConfig, StudentAuthRuntime } from "@ai-smartbook/auth/server";
import {
  createQuestionInput, questionAnswerInput, questionFeedQuery, questionNoteInput,
  type QuestionAnswer, type QuestionFeed, type StudentQuestion
} from "@ai-smartbook/schema";

type QuestionRow = Omit<StudentQuestion, "mine" | "answered" | "draft"> & {
  mine: number; answered: number; draftContent: string | null; draftSource: QuestionAnswer["source"] | null;
};

export function createStudentQuestionsRouter(runtime: Pick<StudentAuthRuntime, "dbHandle" | "notes">, config: StudentAuthConfig) {
  const router = express.Router();
  const db = runtime.dbHandle.sqlite;
  const canRead = "(q.visibility = 'community' OR q.student_id = @student)";
  const pageSize = 20;
  router.use("/questions", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.use("/questions", originGuard(config));

  const readableQuestion = db.prepare<{ id: string; student: string }, Pick<StudentQuestion, "id" | "title" | "topic" | "detail">>(
    `SELECT q.id, q.title, q.topic, q.detail FROM student_questions q WHERE q.id = @id AND ${canRead}`
  );
  const feed = db.prepare(
    `SELECT q.id, q.title, q.detail, q.topic, q.visibility, q.created_at AS createdAt,
      q.student_id = @student AS mine, a.published_at IS NOT NULL AS answered,
      CASE WHEN a.published_at IS NULL THEN a.content END AS draftContent,
      CASE WHEN a.published_at IS NULL THEN a.source END AS draftSource,
      (SELECT count(*) FROM student_question_answers r WHERE r.question_id = q.id AND r.published_at IS NOT NULL) AS answerCount
    FROM student_questions q
    LEFT JOIN student_question_answers a ON a.question_id = q.id AND a.student_id = @student
    WHERE ${canRead} AND (@topic = '' OR q.topic = @topic)
      AND CASE @view WHEN 'pending' THEN a.published_at IS NULL
        WHEN 'answered' THEN a.published_at IS NOT NULL
        WHEN 'mine' THEN q.student_id = @student
        ELSE a.id IS NOT NULL AND a.published_at IS NULL END
    ORDER BY q.created_at DESC, q.id LIMIT ${pageSize + 1} OFFSET @offset`
  );
  const topics = db.prepare(`SELECT DISTINCT q.topic FROM student_questions q WHERE ${canRead} AND q.topic <> '' ORDER BY q.topic LIMIT 100`);
  const insertQuestion = db.prepare(
    `INSERT INTO student_questions (id, student_id, source_note_id, title, detail, topic, visibility, created_at)
     VALUES (@id, @student, @note, @title, @detail, @topic, @visibility, @now)
     ON CONFLICT DO NOTHING`
  );

  router.get("/questions", (req, res) => {
    const input = questionFeedQuery.safeParse(req.query);
    if (!input.success) return res.status(400).json({ error: "INVALID_QUERY" });
    const student = req.studentAuth!.user.id;
    const rows = feed.all({ ...input.data, topic: input.data.topic ?? "", student }) as QuestionRow[];
    const response: QuestionFeed = {
      topics: (topics.all({ student }) as { topic: string }[]).map((row) => row.topic),
      questions: rows.slice(0, pageSize).map(({ mine, answered, draftContent, draftSource, ...row }) => ({
        ...row, mine: Boolean(mine), answered: Boolean(answered),
        draft: draftContent && draftSource ? { content: draftContent, source: draftSource } : null
      })),
      nextOffset: rows.length > pageSize ? input.data.offset + pageSize : null
    };
    return res.json(response);
  });

  router.post("/questions", (req, res) => {
    const input = createQuestionInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "INVALID_QUESTION" });
    const student = req.studentAuth!.user.id;
    const { id, title, detail, topic, visibility } = input.data;
    const result = insertQuestion.run({ ...input.data, student, note: null, now: new Date().toISOString() });
    const owned = result.changes || db.prepare(`SELECT 1 FROM student_questions WHERE id = ? AND student_id = ?
      AND title = ? AND detail = ? AND topic = ? AND visibility = ?`).get(id, student, title, detail, topic, visibility);
    return owned ? res.status(result.changes ? 201 : 200).json({ id }) : res.status(409).json({ error: "QUESTION_CONFLICT" });
  });

  router.post("/questions/from-note/:noteId", (req, res) => {
    const student = req.studentAuth!.user.id;
    const note = runtime.notes.findById(student, req.params.noteId);
    if (!note || note.deletedAt) return res.status(404).json({ error: "NOTE_NOT_FOUND" });
    const text = note.content.trim() || note.title.trim();
    if (!text) return res.status(400).json({ error: "INVALID_QUESTION" });
    const firstLine = text.split(/\r?\n/, 1)[0];
    insertQuestion.run({
      id: randomUUID(), student, note: note.id, title: firstLine.slice(0, 200),
      detail: text === firstLine && text.length <= 200 ? "" : text.slice(0, 5_000),
      topic: note.tags[0] ?? "", visibility: "private", now: new Date().toISOString()
    });
    const found = db.prepare("SELECT id FROM student_questions WHERE student_id = ? AND source_note_id = ?").get(student, note.id);
    return res.json(found);
  });

  router.get("/questions/:id/answers", (req, res) => {
    const student = req.studentAuth!.user.id;
    if (!readableQuestion.get({ id: req.params.id, student })) return res.status(404).json({ error: "QUESTION_NOT_FOUND" });
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: "INVALID_QUERY" });
    const rows = db.prepare(`SELECT id, content, source, student_id = ? AS mine FROM student_question_answers
      WHERE question_id = ? AND published_at IS NOT NULL ORDER BY published_at, id LIMIT ${pageSize + 1} OFFSET ?`
    ).all(student, req.params.id, offset) as (Omit<QuestionAnswer, "mine"> & { mine: number })[];
    return res.json({
      answers: rows.slice(0, pageSize).map((row) => ({ ...row, mine: Boolean(row.mine) })),
      nextOffset: rows.length > pageSize ? offset + pageSize : null
    });
  });

  router.put("/questions/:id/answer", (req, res) => {
    const input = questionAnswerInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "INVALID_ANSWER" });
    const student = req.studentAuth!.user.id;
    const id = req.params.id;
    if (!readableQuestion.get({ id, student })) return res.status(404).json({ error: "QUESTION_NOT_FOUND" });
    const now = new Date().toISOString();
    const { content, source, publish } = input.data;
    const write = db.prepare(`INSERT INTO student_question_answers
      (id, question_id, student_id, content, source, published_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(question_id, student_id) DO UPDATE SET content = excluded.content, source = excluded.source,
        published_at = excluded.published_at, updated_at = excluded.updated_at
      WHERE student_question_answers.published_at IS NULL`
    ).run(randomUUID(), id, student, content, source, publish ? now : null, now);
    if (write.changes) return res.json({ saved: true });
    const previous = db.prepare("SELECT content, source FROM student_question_answers WHERE question_id = ? AND student_id = ?")
      .get(id, student) as { content: string; source: string } | undefined;
    return publish && previous?.content === content && previous.source === source
      ? res.json({ saved: true })
      : res.status(409).json({ error: "ANSWER_ALREADY_SUBMITTED" });
  });

  router.post("/questions/:id/note", (req, res) => {
    const input = questionNoteInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "INVALID_NOTE" });
    const student = req.studentAuth!.user.id;
    const question = readableQuestion.get({ id: req.params.id, student });
    if (!question) return res.status(404).json({ error: "QUESTION_NOT_FOUND" });
    const answer = db.prepare("SELECT id, content, source FROM student_question_answers WHERE id = ? AND question_id = ? AND published_at IS NOT NULL")
      .get(input.data.answerId, question.id) as Pick<QuestionAnswer, "id" | "content" | "source"> | undefined;
    if (!answer) return res.status(404).json({ error: "ANSWER_NOT_FOUND" });
    const note = db.transaction(() => {
      const previous = db.prepare("SELECT note_id FROM student_question_note_links WHERE student_id = ? AND answer_id = ?")
        .get(student, answer.id) as { note_id: string } | undefined;
      const existing = previous && runtime.notes.findById(student, previous.note_id);
      if (existing && !existing.deletedAt) return existing;
      const heading = answer.source === "platform" ? "平台 AI 協助" : answer.source === "google" ? "Google AI 協助" : "回答";
      const content = question.detail ? `## 題目背景\n\n${question.detail}\n\n## ${heading}\n\n${answer.content}` : `## ${heading}\n\n${answer.content}`;
      const created = runtime.notes.create(student, {
        type: "text", title: question.title, content,
        tags: question.topic ? [question.topic] : []
      });
      db.prepare("INSERT OR REPLACE INTO student_question_note_links (student_id, answer_id, note_id) VALUES (?, ?, ?)")
        .run(student, answer.id, created.id);
      return created;
    }).immediate();
    return res.json({ note });
  });
  return router;
}

import { and, count, desc, eq, gte, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../client";
import { studentLearningHistory, studentNotes, studentUsers } from "../schema";

export interface LearningHistoryRecord {
  id: string;
  askedAt: string;
  question: string;
  category: string;
  sourceType: "manual" | "image" | "file";
  strategy: "google-ai" | "api";
  answer?: string;
  answerUpdatedAt?: string;
  rawAnswer?: string;
  rawAnswerCapturedAt?: string;
  sourceUrl?: string;
  organizedAnswer?: string;
  syncVersion: number;
}

export interface QuestionAnalyticsFilter {
  from?: string;
  to?: string;
  strategy?: "google-ai" | "api";
  sourceType?: "manual" | "image" | "file";
  category?: string;
  includeDeleted?: boolean;
}

function questionAnalyticsWhere(filter?: QuestionAnalyticsFilter): SQL | undefined {
  const predicates: SQL[] = [];
  if (!filter?.includeDeleted) predicates.push(sql`${studentLearningHistory.deletedAt} IS NULL`);
  if (filter?.from) {
    predicates.push(gte(
      studentLearningHistory.askedAt,
      new Date(`${filter.from}T00:00:00+08:00`).toISOString()
    ));
  }
  if (filter?.to) {
    predicates.push(lte(
      studentLearningHistory.askedAt,
      new Date(`${filter.to}T23:59:59.999+08:00`).toISOString()
    ));
  }
  if (filter?.strategy) predicates.push(eq(studentLearningHistory.strategy, filter.strategy));
  if (filter?.sourceType) predicates.push(eq(studentLearningHistory.sourceType, filter.sourceType));
  if (filter?.category !== undefined) predicates.push(eq(studentLearningHistory.category, filter.category));
  return predicates.length ? and(...predicates) : undefined;
}

function answerExists(answer: string | null, organizedAnswer: string | null, rawAnswer: string | null): boolean {
  return Boolean(answer || organizedAnswer || rawAnswer);
}

function toTaipeiDate(isoDateTime: string): string {
  return new Date(new Date(isoDateTime).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function shiftCalendarDays(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  if (shifted.getUTCFullYear() < 0) return "0000-01-01";
  if (shifted.getUTCFullYear() > 9999) return "9999-12-31";
  return shifted.toISOString().slice(0, 10);
}

function inclusiveCalendarDays(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000 + 1;
}

const MAX_ANALYTICS_DAYS = 366;

function analyticsBuckets(keys: string[], total: number) {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].map(([key, value]) => ({
    key,
    count: value,
    ratio: total ? Number((value / total).toFixed(4)) : 0
  })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// Only these educational terms may be published; all question text is otherwise discarded.
const englishEducationalTerms = [
  "artificial intelligence", "data structure", "linear algebra", "machine learning",
  "algebra", "algorithm", "biology", "calculus", "chemistry", "geometry", "gravity",
  "history", "math", "physics", "programming", "python", "science", "statistics"
];
const chineseEducationalTerms = [
  "人工智慧", "資料結構", "機器學習", "線性代數", "程式設計", "重力加速度", "加速度",
  "演算法", "統計學", "化學", "幾何", "歷史", "數學", "物理", "生物", "重力", "教材"
];
const allowedKeywordCategories = new Set(["auto", "programming", "math", "humanities", "cybersecurity", "教材問答"]);

function extractQuestionKeywords(question: string): Set<string> {
  const terms = new Set<string>();
  const normalizedEnglish = ` ${question.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  for (const term of englishEducationalTerms) {
    if (normalizedEnglish.includes(` ${term} `)) terms.add(term);
  }
  for (const term of chineseEducationalTerms) if (question.includes(term)) terms.add(term);
  return terms;
}

function analyticsKey(studentId: string, entryId: string): string {
  return JSON.stringify([studentId, entryId]);
}

function publicRecord(row: typeof studentLearningHistory.$inferSelect) {
  return {
    id: row.entryId,
    askedAt: row.askedAt,
    question: row.question,
    category: row.category,
    sourceType: row.sourceType,
    strategy: row.strategy,
    answer: row.answer ?? undefined,
    answerUpdatedAt: row.answerUpdatedAt ?? undefined,
    rawAnswer: row.rawAnswer ?? undefined,
    rawAnswerCapturedAt: row.rawAnswerCapturedAt ?? undefined,
    sourceUrl: row.sourceUrl ?? undefined,
    organizedAnswer: row.organizedAnswer ?? undefined,
    syncVersion: row.syncVersion,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt
  };
}

/**
 * Content equality for one stored row and one incoming record.
 *
 * `syncVersion` is the only ordering signal, so an equal version only means
 * "nothing to do" when the payload is also identical. Two devices that edit
 * the same base version produce different payloads at the same version.
 */
function sameLearningHistoryPayload(
  row: typeof studentLearningHistory.$inferSelect,
  entry: LearningHistoryRecord
): boolean {
  const same = (stored: string | null, incoming: string | undefined) => (stored ?? undefined) === (incoming ?? undefined);
  return row.askedAt === entry.askedAt
    && row.question === entry.question
    && row.category === entry.category
    && row.sourceType === entry.sourceType
    && row.strategy === entry.strategy
    && same(row.answer, entry.answer)
    && same(row.answerUpdatedAt, entry.answerUpdatedAt)
    && same(row.rawAnswer, entry.rawAnswer)
    && same(row.rawAnswerCapturedAt, entry.rawAnswerCapturedAt)
    && same(row.sourceUrl, entry.sourceUrl)
    && same(row.organizedAnswer, entry.organizedAnswer);
}

export function makeStudentLearningHistoryRepo(db: Db) {
  return {
    analyticsOverview(filter?: QuestionAnalyticsFilter) {
      const where = questionAnalyticsWhere(filter);
      const rows = db.select({
        studentId: studentLearningHistory.studentId,
        entryId: studentLearningHistory.entryId,
        answer: studentLearningHistory.answer,
        organizedAnswer: studentLearningHistory.organizedAnswer,
        rawAnswer: studentLearningHistory.rawAnswer,
        category: studentLearningHistory.category,
        strategy: studentLearningHistory.strategy,
        sourceType: studentLearningHistory.sourceType
      }).from(studentLearningHistory).where(where).all();
      const totalQuestions = rows.length;
      const answeredCount = rows.filter((row) => answerExists(row.answer, row.organizedAnswer, row.rawAnswer)).length;
      const activeStudents = new Set(rows.map((row) => row.studentId)).size;

      // Intentionally project only these three student-note columns; note content is private.
      const noteKeys = new Set(db.select({
        studentId: studentNotes.studentId,
        entryId: studentNotes.entryId
      }).from(studentNotes).where(sql`
        ${studentNotes.deletedAt} IS NULL AND ${studentNotes.entryId} IS NOT NULL
      `).all().map((row) => analyticsKey(row.studentId, row.entryId!)));
      const convertedToNoteCount = rows.filter((row) => noteKeys.has(analyticsKey(row.studentId, row.entryId))).length;

      return {
        from: filter?.from ?? null,
        to: filter?.to ?? null,
        totalQuestions,
        activeStudents,
        answeredCount,
        answerCoverageRate: totalQuestions ? Number((answeredCount / totalQuestions).toFixed(4)) : 0,
        convertedToNoteCount,
        noteConversionRate: totalQuestions ? Number((convertedToNoteCount / totalQuestions).toFixed(4)) : 0,
        byCategory: analyticsBuckets(rows.map((row) => row.category), totalQuestions),
        byStrategy: analyticsBuckets(rows.map((row) => row.strategy), totalQuestions),
        bySourceType: analyticsBuckets(rows.map((row) => row.sourceType), totalQuestions)
      };
    },
    analyticsDaily(filter?: QuestionAnalyticsFilter) {
      if (filter?.from && filter.to && inclusiveCalendarDays(filter.from, filter.to) > MAX_ANALYTICS_DAYS) {
        throw new RangeError(`Daily analytics range cannot exceed ${MAX_ANALYTICS_DAYS} calendar days`);
      }
      const where = questionAnalyticsWhere(filter);
      const rows = db.select({
        askedAt: studentLearningHistory.askedAt,
        strategy: studentLearningHistory.strategy,
        answer: studentLearningHistory.answer,
        organizedAnswer: studentLearningHistory.organizedAnswer,
        rawAnswer: studentLearningHistory.rawAnswer
      }).from(studentLearningHistory).where(where).all();
      const byDate = new Map<string, { date: string; total: number; googleAi: number; api: number; answered: number }>();
      for (const row of rows) {
        const date = toTaipeiDate(row.askedAt);
        const point = byDate.get(date) ?? { date, total: 0, googleAi: 0, api: 0, answered: 0 };
        point.total += 1;
        if (row.strategy === "google-ai") point.googleAi += 1;
        else if (row.strategy === "api") point.api += 1;
        if (answerExists(row.answer, row.organizedAnswer, row.rawAnswer)) point.answered += 1;
        byDate.set(date, point);
      }

      const observedDates = [...byDate.keys()].sort();
      let firstDate: string | undefined;
      let lastDate: string | undefined;
      if (filter?.from && filter.to) {
        firstDate = filter.from;
        lastDate = filter.to;
      } else if (filter?.to) {
        const oldestObserved = observedDates[0];
        if (oldestObserved) {
          firstDate = oldestObserved > shiftCalendarDays(filter.to, -(MAX_ANALYTICS_DAYS - 1))
            ? oldestObserved
            : shiftCalendarDays(filter.to, -(MAX_ANALYTICS_DAYS - 1));
          lastDate = filter.to;
        }
      } else if (filter?.from) {
        const newestObserved = observedDates[observedDates.length - 1];
        if (newestObserved) {
          firstDate = filter.from;
          lastDate = newestObserved < shiftCalendarDays(filter.from, MAX_ANALYTICS_DAYS - 1)
            ? newestObserved
            : shiftCalendarDays(filter.from, MAX_ANALYTICS_DAYS - 1);
        }
      } else if (observedDates.length) {
        lastDate = observedDates[observedDates.length - 1];
        firstDate = observedDates[0] > shiftCalendarDays(lastDate, -(MAX_ANALYTICS_DAYS - 1))
          ? observedDates[0]
          : shiftCalendarDays(lastDate, -(MAX_ANALYTICS_DAYS - 1));
      }
      const days: { date: string; total: number; googleAi: number; api: number; answered: number }[] = [];
      if (firstDate && lastDate) {
        const length = Math.min(inclusiveCalendarDays(firstDate, lastDate), MAX_ANALYTICS_DAYS);
        for (let offset = 0; offset < length; offset += 1) {
          const date = shiftCalendarDays(firstDate, offset);
          days.push(byDate.get(date) ?? { date, total: 0, googleAi: 0, api: 0, answered: 0 });
        }
      }
      return { from: days.length ? firstDate! : null, to: days.length ? lastDate! : null, days };
    },
    analyticsTopKeywords(filter?: QuestionAnalyticsFilter, limit = 20) {
      const where = questionAnalyticsWhere(filter);
      const rows = db.select({
        studentId: studentLearningHistory.studentId,
        question: studentLearningHistory.question,
        category: studentLearningHistory.category
      }).from(studentLearningHistory).where(where).all();
      const keywordStats = new Map<string, { count: number; students: Set<string>; categories: Set<string> }>();
      for (const row of rows) {
        for (const term of extractQuestionKeywords(row.question)) {
          const stats = keywordStats.get(term) ?? { count: 0, students: new Set<string>(), categories: new Set<string>() };
          stats.count += 1;
          stats.students.add(row.studentId);
          if (allowedKeywordCategories.has(row.category)) stats.categories.add(row.category);
          keywordStats.set(term, stats);
        }
      }
      const cappedLimit = Math.min(Math.max(limit, 1), 30);
      const keywords = [...keywordStats].filter(([, stats]) => stats.students.size >= 2).map(([term, stats]) => ({
        term,
        count: stats.count,
        categories: [...stats.categories].sort((a, b) => a.localeCompare(b))
      })).sort((a, b) => b.count - a.count || a.term.localeCompare(b.term)).slice(0, cappedLimit);
      return { from: filter?.from ?? null, to: filter?.to ?? null, keywords };
    },
    listStudent(studentId: string, offset = 0, limit = 100) {
      return db.select().from(studentLearningHistory)
        .where(eq(studentLearningHistory.studentId, studentId))
        .orderBy(desc(studentLearningHistory.askedAt), desc(studentLearningHistory.entryId))
        .limit(limit).offset(offset).all().map(publicRecord);
    },
    /** Read-only single-entry lookup for the owner (Wave 2 from-history import). */
    findById(studentId: string, entryId: string) {
      const row = db.select().from(studentLearningHistory)
        .where(and(
          eq(studentLearningHistory.studentId, studentId),
          eq(studentLearningHistory.entryId, entryId)
        )).get();
      return row ? publicRecord(row) : undefined;
    },
    upsertBatch(studentId: string, entries: LearningHistoryRecord[]) {
      const now = new Date().toISOString();
      return db.transaction((tx) => {
        for (const entry of entries) {
          const values = {
            askedAt: entry.askedAt,
            question: entry.question,
            category: entry.category,
            sourceType: entry.sourceType,
            strategy: entry.strategy,
            answer: entry.answer ?? null,
            answerUpdatedAt: entry.answerUpdatedAt ?? null,
            rawAnswer: entry.rawAnswer ?? null,
            rawAnswerCapturedAt: entry.rawAnswerCapturedAt ?? null,
            sourceUrl: entry.sourceUrl ?? null,
            organizedAnswer: entry.organizedAnswer ?? null
          };
          const key = and(
            eq(studentLearningHistory.studentId, studentId),
            eq(studentLearningHistory.entryId, entry.id)
          );
          const existing = tx.select().from(studentLearningHistory).where(key).get();
          if (!existing) {
            tx.insert(studentLearningHistory).values({
              studentId,
              entryId: entry.id,
              ...values,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
              syncVersion: entry.syncVersion
            }).run();
            continue;
          }
          // A tombstone always wins: a stale client must not resurrect a deleted entry.
          if (existing.deletedAt !== null) continue;
          if (entry.syncVersion > existing.syncVersion) {
            tx.update(studentLearningHistory).set({ ...values, updatedAt: now, syncVersion: entry.syncVersion })
              .where(key).run();
            continue;
          }
          // Equal versions are only idempotent when the payload matches. When it
          // differs, the strict `<` guard would silently drop this writer's edit
          // and the client would merge the other device's row over it, so
          // allocate the next version and apply the incoming payload instead.
          if (entry.syncVersion === existing.syncVersion && !sameLearningHistoryPayload(existing, entry)) {
            tx.update(studentLearningHistory).set({ ...values, updatedAt: now, syncVersion: existing.syncVersion + 1 })
              .where(and(key, eq(studentLearningHistory.syncVersion, existing.syncVersion))).run();
          }
        }
        return entries.map((entry) => {
          const row = tx.select().from(studentLearningHistory).where(and(
            eq(studentLearningHistory.studentId, studentId),
            eq(studentLearningHistory.entryId, entry.id)
          )).get();
          return row ? publicRecord(row) : undefined;
        }).filter((row) => row !== undefined);
      });
    },
    tombstone(studentId: string, entryId: string, syncVersion: number) {
      const where = and(eq(studentLearningHistory.studentId, studentId), eq(studentLearningHistory.entryId, entryId));
      const existing = db.select().from(studentLearningHistory).where(where).get();
      if (!existing) return undefined;
      if (syncVersion > existing.syncVersion) {
        const now = new Date().toISOString();
        db.update(studentLearningHistory).set({
          deletedAt: now, updatedAt: now, syncVersion,
          question: "", category: "auto", sourceType: "manual", strategy: "api",
          answer: null, answerUpdatedAt: null, rawAnswer: null, rawAnswerCapturedAt: null,
          organizedAnswer: null, sourceUrl: null
        }).where(and(where, sql`${studentLearningHistory.syncVersion} < ${syncVersion}`)).run();
      }
      const row = db.select().from(studentLearningHistory).where(where).get();
      return row ? publicRecord(row) : undefined;
    },
    listAdmin(input: {
      q?: string; strategy?: "google-ai" | "api"; sourceType?: "manual" | "image" | "file";
      from?: string; to?: string; status?: "active" | "deleted"; offset: number; limit: number;
    }) {
      const predicates: SQL[] = [];
      if (input.q) {
        const pattern = `%${input.q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
        predicates.push(or(
          sql`${studentLearningHistory.question} LIKE ${pattern} ESCAPE '\\'`,
          sql`${studentUsers.displayName} LIKE ${pattern} ESCAPE '\\'`
        )!);
      }
      if (input.strategy) predicates.push(eq(studentLearningHistory.strategy, input.strategy));
      if (input.sourceType) predicates.push(eq(studentLearningHistory.sourceType, input.sourceType));
      if (input.from) predicates.push(gte(studentLearningHistory.askedAt, new Date(`${input.from}T00:00:00+08:00`).toISOString()));
      if (input.to) predicates.push(lte(studentLearningHistory.askedAt, new Date(`${input.to}T23:59:59.999+08:00`).toISOString()));
      if (input.status) predicates.push(input.status === "deleted" ? sql`${studentLearningHistory.deletedAt} IS NOT NULL` : sql`${studentLearningHistory.deletedAt} IS NULL`);
      const where = predicates.length ? and(...predicates) : undefined;
      const rows = db.select({ history: studentLearningHistory, student: studentUsers })
        .from(studentLearningHistory)
        .leftJoin(studentUsers, eq(studentUsers.id, studentLearningHistory.studentId))
        .where(where)
        .orderBy(desc(studentLearningHistory.askedAt), desc(studentLearningHistory.entryId))
        .limit(input.limit).offset(input.offset).all();
      const total = db.select({ value: count() }).from(studentLearningHistory)
        .leftJoin(studentUsers, eq(studentUsers.id, studentLearningHistory.studentId)).where(where).get()?.value ?? 0;
      return {
        total,
        entries: rows.map(({ history, student }) => ({
          id: history.entryId,
          studentId: history.studentId,
          student: student?.displayName ?? "已移除學員",
          askedAt: history.askedAt,
          questionSummary: history.question.slice(0, 120),
          strategy: history.strategy,
          sourceType: history.sourceType,
          hasRawAnswer: Boolean(history.rawAnswer),
          answerSummary: history.answer ? history.answer.slice(0, 120) : history.rawAnswer ? "已保存原始回覆（詳情可檢視）" : "",
          updatedAt: history.updatedAt,
          deletedAt: history.deletedAt,
          syncVersion: history.syncVersion
        }))
      };
    },
    adminDetail(studentId: string, entryId: string) {
      const row = db.select({ history: studentLearningHistory, student: studentUsers })
        .from(studentLearningHistory)
        .leftJoin(studentUsers, eq(studentUsers.id, studentLearningHistory.studentId))
        .where(and(eq(studentLearningHistory.studentId, studentId), eq(studentLearningHistory.entryId, entryId))).get();
      return row ? { ...publicRecord(row.history), studentId, student: row.student?.displayName ?? "已移除學員" } : undefined;
    }
  };
}

export type StudentLearningHistoryRepo = ReturnType<typeof makeStudentLearningHistoryRepo>;

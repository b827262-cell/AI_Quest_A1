import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDbHandle, createRepositories, runMigrations, type LearningHistoryRecord } from "../src";

function record(overrides: Partial<LearningHistoryRecord> = {}): LearningHistoryRecord {
  return {
    id: "entry-1",
    askedAt: "2026-10-17T10:00:00.000Z",
    question: "什麼是重力加速度？",
    category: "auto",
    sourceType: "manual",
    strategy: "google-ai",
    rawAnswer: "重力加速度的說明。",
    organizedAnswer: "重力加速度的說明。",
    syncVersion: 1,
    ...overrides
  };
}

function withRepo(run: (repos: ReturnType<typeof createRepositories>) => void) {
  const directory = mkdtempSync(join(tmpdir(), "ai-quest-question-analytics-"));
  const handle = createDbHandle(join(directory, "analytics.sqlite"));
  try {
    runMigrations(handle.sqlite);
    run(createRepositories(handle.db));
  } finally {
    handle.sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("student question analytics repository", () => {
  it("returns zeroed overview and empty series for an empty database", () => {
    withRepo((repos) => {
      const repo = repos.studentLearningHistory;
      const overview = repo.analyticsOverview();

      expect(overview).toMatchObject({
        from: null,
        to: null,
        totalQuestions: 0,
        activeStudents: 0,
        answeredCount: 0,
        answerCoverageRate: 0,
        convertedToNoteCount: 0,
        noteConversionRate: 0,
        byCategory: [],
        byStrategy: [],
        bySourceType: []
      });
      expect(Number.isNaN(overview.answerCoverageRate)).toBe(false);
      expect(Number.isNaN(overview.noteConversionRate)).toBe(false);
      expect(repo.analyticsDaily()).toEqual({ from: null, to: null, days: [] });
      expect(repo.analyticsTopKeywords()).toEqual({ from: null, to: null, keywords: [] });
    });
  });

  it("aggregates active questions, answer coverage, dimensions and live note conversion", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      const notes = repos.studentNotes;
      history.upsertBatch("student-a", [
        record({ id: "shared", category: "math", answer: "已回答", rawAnswer: undefined, organizedAnswer: undefined }),
        record({ id: "active-note", category: "math", sourceType: "image", strategy: "api", answer: undefined, rawAnswer: undefined, organizedAnswer: undefined }),
        record({ id: "deleted-note", category: "programming", sourceType: "file", answer: undefined, rawAnswer: "有原始回答", organizedAnswer: undefined }),
        record({ id: "no-note", category: "programming", strategy: "api", answer: "", rawAnswer: undefined, organizedAnswer: undefined })
      ]);
      history.upsertBatch("student-b", [
        record({ id: "shared", category: "math", answer: "另一位學員的回答", rawAnswer: undefined, organizedAnswer: undefined })
      ]);
      const activeNote = notes.create("student-a", { entryId: "active-note" });
      const deletedNote = notes.create("student-a", { entryId: "deleted-note" });
      notes.create("student-b", { entryId: "shared" });
      notes.create("student-b", { entryId: "shared" });
      notes.tombstone("student-a", deletedNote.id);
      history.upsertBatch("student-a", [record({ id: "deleted-history", category: "cybersecurity" })]);
      history.tombstone("student-a", "deleted-history", 2);

      const overview = history.analyticsOverview({ from: "2026-10-17", to: "2026-10-17" });
      expect(overview).toMatchObject({
        from: "2026-10-17",
        to: "2026-10-17",
        totalQuestions: 5,
        activeStudents: 2,
        answeredCount: 3,
        answerCoverageRate: 0.6,
        convertedToNoteCount: 2,
        noteConversionRate: 0.4
      });
      expect(overview.byCategory).toEqual([
        { key: "math", count: 3, ratio: 0.6 },
        { key: "programming", count: 2, ratio: 0.4 }
      ]);
      expect(overview.byStrategy).toEqual([
        { key: "google-ai", count: 3, ratio: 0.6 },
        { key: "api", count: 2, ratio: 0.4 }
      ]);
      expect(overview.bySourceType).toEqual([
        { key: "manual", count: 3, ratio: 0.6 },
        { key: "file", count: 1, ratio: 0.2 },
        { key: "image", count: 1, ratio: 0.2 }
      ]);
      expect(notes.findById("student-a", activeNote.id)).not.toBeNull();

      expect(history.analyticsOverview({ includeDeleted: true }).totalQuestions).toBe(6);
      expect(history.analyticsOverview({ category: "cybersecurity" }).totalQuestions).toBe(0);
      expect(history.analyticsOverview({ strategy: "api", sourceType: "manual" }).totalQuestions).toBe(1);
    });
  });

  it("groups daily totals by Taipei date and fills the selected date range", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      history.upsertBatch("student-a", [
        record({ id: "before-midnight", askedAt: "2026-10-17T15:59:59.000Z", answer: undefined, rawAnswer: undefined, organizedAnswer: undefined }),
        record({ id: "after-midnight", askedAt: "2026-10-17T16:30:00.000Z", strategy: "api" }),
        record({ id: "next-day", askedAt: "2026-10-18T16:30:00.000Z", strategy: "api", answer: undefined, rawAnswer: undefined, organizedAnswer: undefined })
      ]);

      expect(history.analyticsDaily({ from: "2026-10-17", to: "2026-10-19" })).toEqual({
        from: "2026-10-17",
        to: "2026-10-19",
        days: [
          { date: "2026-10-17", total: 1, googleAi: 1, api: 0, answered: 0 },
          { date: "2026-10-18", total: 1, googleAi: 0, api: 1, answered: 1 },
          { date: "2026-10-19", total: 1, googleAi: 0, api: 1, answered: 0 }
        ]
      });
    });
  });

  it("caps unbounded and one-sided daily ranges at 366 days with resolved metadata", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      history.upsertBatch("student-a", [
        record({ id: "old", askedAt: "2024-01-01T04:00:00.000Z" }),
        record({ id: "recent", askedAt: "2026-01-01T04:00:00.000Z" })
      ]);

      const unbounded = history.analyticsDaily();
      expect(unbounded.days).toHaveLength(366);
      expect(unbounded.from).toBe(unbounded.days[0].date);
      expect(unbounded.to).toBe(unbounded.days.at(-1)?.date);
      expect(unbounded.days[0].date).toBe("2025-01-01");
      expect(unbounded.to).toBe("2026-01-01");

      const upperOnly = history.analyticsDaily({ to: "2026-01-01" });
      expect(upperOnly.days).toHaveLength(366);
      expect(upperOnly.from).toBe("2025-01-01");
      expect(upperOnly.to).toBe("2026-01-01");

      const lowerOnly = history.analyticsDaily({ from: "2024-01-01" });
      expect(lowerOnly.days).toHaveLength(366);
      expect(lowerOnly.from).toBe("2024-01-01");
      expect(lowerOnly.to).toBe("2024-12-31");
    });
  });

  it("keeps the calendar-day series inside the four-digit year contract", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      history.upsertBatch("student-a", [
        record({ id: "first", askedAt: "0000-01-01T08:00:00.000Z" }),
        record({ id: "last", askedAt: "9999-12-31T08:00:00.000Z" })
      ]);
      expect(history.analyticsDaily({ to: "0000-01-01" }).days.map((day) => day.date)).toEqual(["0000-01-01"]);
      expect(history.analyticsDaily({ from: "9999-12-31" }).days.map((day) => day.date)).toEqual(["9999-12-31"]);
      expect(history.analyticsDaily({ from: "9999-12-30", to: "9999-12-31" }).days.map((day) => day.date))
        .toEqual(["9999-12-30", "9999-12-31"]);
    });
  });

  it("rejects overlong direct daily ranges and keeps empty unbounded results empty", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      expect(() => history.analyticsDaily({ from: "2024-01-01", to: "2025-01-01" })).toThrow(RangeError);
      expect(history.analyticsDaily()).toEqual({ from: null, to: null, days: [] });
    });
  });

  it("publishes only allowlisted keywords shared by at least two students", () => {
    withRepo((repos) => {
      const history = repos.studentLearningHistory;
      history.upsertBatch("student-a", [
        record({ id: "keywords-1", category: "math", question: "請問如何學習 Python、機器學習與 ZXQPRIVATE88？重力重力" }),
        record({ id: "keywords-2", category: "programming", question: "Python 與機器學習；ZXQPRIVATE88" })
      ]);
      history.upsertBatch("student-b", [
        record({ id: "keywords-3", category: "math", question: "python、機器學習以及 gravity" })
      ]);

      const result = history.analyticsTopKeywords(undefined, 30);
      const python = result.keywords.find((keyword) => keyword.term === "python");
      expect(python).toEqual({ term: "python", count: 3, categories: ["math", "programming"] });
      expect(result.keywords.find((keyword) => keyword.term === "機器學習")).toEqual({
        term: "機器學習", count: 3, categories: ["math", "programming"]
      });
      expect(result.keywords.map((keyword) => keyword.term)).not.toContain("gravity");
      expect(result.keywords.map((keyword) => keyword.term)).not.toContain("重力");
      expect(result.keywords.map((keyword) => keyword.term)).not.toContain("ZXQPRIVATE88");
      expect(result.keywords.map((keyword) => keyword.term)).not.toContain("學習");
      expect(result.keywords.map((keyword) => keyword.term)).not.toContain("請問");
      expect(result.keywords.slice(1).every((keyword, index) => result.keywords[index].count >= keyword.count)).toBe(true);
      expect(history.analyticsTopKeywords(undefined, 100).keywords.length).toBeLessThanOrEqual(30);
      expect(history.analyticsTopKeywords(undefined, 0).keywords).toHaveLength(1);
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  questionAnalyticsBucketSchema,
  questionAnalyticsCategorySchema,
  questionAnalyticsDailySchema,
  questionAnalyticsDateSchema,
  questionAnalyticsKeywordSchema,
  questionAnalyticsKeywordsSchema,
  questionAnalyticsOverviewSchema,
  questionAnalyticsQuerySchema,
  questionAnalyticsSourceTypeSchema,
  questionAnalyticsStrategySchema
} from "./questionAnalytics.schema";

describe("questionAnalytics enums", () => {
  it("accepts exactly the documented categories", () => {
    for (const category of [
      "auto",
      "programming",
      "math",
      "humanities",
      "cybersecurity",
      "教材問答"
    ] as const) {
      expect(questionAnalyticsCategorySchema.safeParse(category).success).toBe(true);
    }

    expect(questionAnalyticsCategorySchema.safeParse("physics").success).toBe(false);
    expect(questionAnalyticsCategorySchema.safeParse("").success).toBe(false);
  });

  it("accepts exactly the documented strategies", () => {
    expect(questionAnalyticsStrategySchema.safeParse("google-ai").success).toBe(true);
    expect(questionAnalyticsStrategySchema.safeParse("api").success).toBe(true);
    expect(questionAnalyticsStrategySchema.safeParse("mock").success).toBe(false);
  });

  it("accepts exactly the documented source types", () => {
    for (const sourceType of ["manual", "image", "file"] as const) {
      expect(questionAnalyticsSourceTypeSchema.safeParse(sourceType).success).toBe(true);
    }

    expect(questionAnalyticsSourceTypeSchema.safeParse("google-ai-relay").success).toBe(false);
  });
});

describe("questionAnalyticsDateSchema", () => {
  it("accepts a well-formed calendar day", () => {
    expect(questionAnalyticsDateSchema.safeParse("2026-11-26").success).toBe(true);
    expect(questionAnalyticsDateSchema.safeParse("2024-02-29").success).toBe(true);
  });

  it("rejects anything that is not YYYY-MM-DD", () => {
    expect(questionAnalyticsDateSchema.safeParse("2026-1-1").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("26-11-26").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("2026/11/26").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("2026-11-26T00:00:00Z").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("").success).toBe(false);
  });

  it("rejects a day that cannot be parsed as a date", () => {
    expect(questionAnalyticsDateSchema.safeParse("2026-13-01").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("2026-00-10").success).toBe(false);
    expect(questionAnalyticsDateSchema.safeParse("2026-11-32").success).toBe(false);
  });

  it("reports the documented messages", () => {
    const shape = questionAnalyticsDateSchema.safeParse("2026-1-1");
    expect(shape.success).toBe(false);
    if (!shape.success) {
      expect(shape.error.issues[0]?.message).toBe("date must be YYYY-MM-DD");
    }

    const invalid = questionAnalyticsDateSchema.safeParse("2026-13-01");
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues[0]?.message).toBe("invalid date");
    }
  });
});

describe("questionAnalyticsQuerySchema", () => {
  it("accepts an empty query and applies the documented defaults", () => {
    const result = questionAnalyticsQuerySchema.safeParse({});

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ includeDeleted: false, limit: 20 });
    }
  });

  it("accepts the full filter set", () => {
    const result = questionAnalyticsQuerySchema.safeParse({
      from: "2026-11-01",
      to: "2026-11-26",
      strategy: "google-ai",
      sourceType: "image",
      category: "math",
      includeDeleted: true,
      limit: "30"
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.from).toBe("2026-11-01");
      expect(result.data.to).toBe("2026-11-26");
      expect(result.data.strategy).toBe("google-ai");
      expect(result.data.sourceType).toBe("image");
      expect(result.data.category).toBe("math");
      expect(result.data.includeDeleted).toBe(true);
      expect(result.data.limit).toBe(30);
    }
  });

  it("coerces a string limit from the query string", () => {
    const result = questionAnalyticsQuerySchema.safeParse({ limit: "7" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.limit).toBe(7);
  });

  it("accepts from and to on the same day", () => {
    expect(
      questionAnalyticsQuerySchema.safeParse({ from: "2026-11-26", to: "2026-11-26" }).success
    ).toBe(true);
  });

  it("rejects an inverted range", () => {
    const result = questionAnalyticsQuerySchema.safeParse({
      from: "2026-11-20",
      to: "2026-11-10"
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message === "from must be <= to")).toBe(true);
    }
  });

  it("allows a one-sided range", () => {
    expect(questionAnalyticsQuerySchema.safeParse({ from: "2026-11-20" }).success).toBe(true);
    expect(questionAnalyticsQuerySchema.safeParse({ to: "2026-11-20" }).success).toBe(true);
  });

  it("rejects a malformed from or to", () => {
    expect(
      questionAnalyticsQuerySchema.safeParse({ from: "2026-13-01" }).success
    ).toBe(false);
    expect(questionAnalyticsQuerySchema.safeParse({ to: "2026-1-1" }).success).toBe(false);
  });

  it("rejects an unknown strategy, sourceType or category", () => {
    expect(
      questionAnalyticsQuerySchema.safeParse({ strategy: "mock" }).success
    ).toBe(false);
    expect(
      questionAnalyticsQuerySchema.safeParse({ sourceType: "gemini" }).success
    ).toBe(false);
    expect(
      questionAnalyticsQuerySchema.safeParse({ category: "physics" }).success
    ).toBe(false);
  });

  it("rejects an out-of-range or non-integer limit", () => {
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "31" }).success).toBe(false);
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "2.5" }).success).toBe(false);
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "abc" }).success).toBe(false);
  });

  it("accepts limit at both bounds", () => {
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "1" }).success).toBe(true);
    expect(questionAnalyticsQuerySchema.safeParse({ limit: "30" }).success).toBe(true);
  });

  it("rejects a string includeDeleted, since booleans are not coerced", () => {
    expect(
      questionAnalyticsQuerySchema.safeParse({ includeDeleted: "true" }).success
    ).toBe(false);
    expect(
      questionAnalyticsQuerySchema.safeParse({ includeDeleted: "1" }).success
    ).toBe(false);
  });

  it("rejects unknown query parameters instead of ignoring them", () => {
    expect(
      questionAnalyticsQuerySchema.safeParse({ studentId: "other" }).success
    ).toBe(false);
    expect(
      questionAnalyticsQuerySchema.safeParse({ offset: "20" }).success
    ).toBe(false);
    expect(
      questionAnalyticsQuerySchema.safeParse({ from: "2026-11-01", page: "2" }).success
    ).toBe(false);
  });
});

describe("questionAnalyticsBucketSchema", () => {
  it("accepts a bucket at the ratio bounds", () => {
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: 0, ratio: 0 }).success
    ).toBe(true);
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: 12, ratio: 1 }).success
    ).toBe(true);
  });

  it("rejects a negative count or an out-of-range ratio", () => {
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: -1, ratio: 0.5 }).success
    ).toBe(false);
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: 1, ratio: 1.5 }).success
    ).toBe(false);
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: 1, ratio: -0.1 }).success
    ).toBe(false);
  });

  it("rejects a non-integer count", () => {
    expect(
      questionAnalyticsBucketSchema.safeParse({ key: "math", count: 1.5, ratio: 0.5 }).success
    ).toBe(false);
  });
});

describe("questionAnalyticsOverviewSchema", () => {
  const overview = {
    from: "2026-11-01",
    to: "2026-11-26",
    totalQuestions: 120,
    activeStudents: 18,
    answeredCount: 96,
    answerCoverageRate: 0.8,
    convertedToNoteCount: 24,
    noteConversionRate: 0.2,
    byCategory: [{ key: "math", count: 60, ratio: 0.5 }],
    byStrategy: [{ key: "google-ai", count: 90, ratio: 0.75 }],
    bySourceType: [{ key: "manual", count: 120, ratio: 1 }]
  };

  it("accepts a complete overview payload", () => {
    const result = questionAnalyticsOverviewSchema.safeParse(overview);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.totalQuestions).toBe(120);
      expect(result.data.byCategory).toHaveLength(1);
    }
  });

  it("accepts null from and to, plus empty bucket arrays", () => {
    const result = questionAnalyticsOverviewSchema.safeParse({
      ...overview,
      from: null,
      to: null,
      byCategory: [],
      byStrategy: [],
      bySourceType: []
    });

    expect(result.success).toBe(true);
  });

  it("rejects a rate above 1 or below 0", () => {
    expect(
      questionAnalyticsOverviewSchema.safeParse({ ...overview, answerCoverageRate: 1.01 })
        .success
    ).toBe(false);
    expect(
      questionAnalyticsOverviewSchema.safeParse({ ...overview, noteConversionRate: -0.01 })
        .success
    ).toBe(false);
  });

  it("rejects a negative or non-integer counter", () => {
    expect(
      questionAnalyticsOverviewSchema.safeParse({ ...overview, totalQuestions: -1 }).success
    ).toBe(false);
    expect(
      questionAnalyticsOverviewSchema.safeParse({ ...overview, activeStudents: 2.5 }).success
    ).toBe(false);
  });

  it("rejects a bucket with an out-of-range ratio", () => {
    expect(
      questionAnalyticsOverviewSchema.safeParse({
        ...overview,
        byStrategy: [{ key: "api", count: 30, ratio: 2 }]
      }).success
    ).toBe(false);
  });

  it("rejects a payload missing a required counter", () => {
    const { convertedToNoteCount: _convertedToNoteCount, ...withoutConverted } = overview;

    expect(questionAnalyticsOverviewSchema.safeParse(withoutConverted).success).toBe(false);
  });
});

describe("questionAnalyticsDailySchema", () => {
  const daily = {
    from: "2026-11-24",
    to: "2026-11-26",
    days: [
      { date: "2026-11-24", total: 10, googleAi: 6, api: 4, answered: 8 },
      { date: "2026-11-25", total: 0, googleAi: 0, api: 0, answered: 0 },
      { date: "2026-11-26", total: 5, googleAi: 5, api: 0, answered: 5 }
    ]
  };

  it("accepts a dense daily series including zero-count days", () => {
    const result = questionAnalyticsDailySchema.safeParse(daily);

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.days).toHaveLength(3);
  });

  it("accepts an empty series and null bounds", () => {
    expect(
      questionAnalyticsDailySchema.safeParse({ from: null, to: null, days: [] }).success
    ).toBe(true);
  });

  it("rejects a negative or non-integer point counter", () => {
    expect(
      questionAnalyticsDailySchema.safeParse({
        ...daily,
        days: [{ date: "2026-11-24", total: -1, googleAi: 0, api: 0, answered: 0 }]
      }).success
    ).toBe(false);
    expect(
      questionAnalyticsDailySchema.safeParse({
        ...daily,
        days: [{ date: "2026-11-24", total: 1, googleAi: 0.5, api: 0, answered: 0 }]
      }).success
    ).toBe(false);
  });

  it("rejects a point missing the strategy split", () => {
    expect(
      questionAnalyticsDailySchema.safeParse({
        ...daily,
        days: [{ date: "2026-11-24", total: 1, api: 1, answered: 1 }]
      }).success
    ).toBe(false);
  });
});

describe("questionAnalyticsKeywordSchema / questionAnalyticsKeywordsSchema", () => {
  const keywords = {
    from: "2026-11-01",
    to: "2026-11-26",
    keywords: [
      { term: "梯度下降", count: 12, categories: ["math", "教材問答"] },
      { term: "recursion", count: 1, categories: ["programming"] }
    ]
  };

  it("accepts a keyword with at least one occurrence", () => {
    expect(
      questionAnalyticsKeywordSchema.safeParse({
        term: "梯度下降",
        count: 1,
        categories: []
      }).success
    ).toBe(true);
  });

  it("rejects an empty term or a zero count", () => {
    expect(
      questionAnalyticsKeywordSchema.safeParse({ term: "", count: 1, categories: [] }).success
    ).toBe(false);
    expect(
      questionAnalyticsKeywordSchema.safeParse({ term: "x", count: 0, categories: [] }).success
    ).toBe(false);
  });

  it("accepts the keywords payload", () => {
    const result = questionAnalyticsKeywordsSchema.safeParse(keywords);

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.keywords[0]?.term).toBe("梯度下降");
  });

  it("accepts exactly 30 keywords", () => {
    const thirty = Array.from({ length: 30 }, (_, i) => ({
      term: `term-${i}`,
      count: 1,
      categories: ["math"]
    }));

    expect(
      questionAnalyticsKeywordsSchema.safeParse({ from: null, to: null, keywords: thirty })
        .success
    ).toBe(true);
  });

  it("rejects more than 30 keywords", () => {
    const thirtyOne = Array.from({ length: 31 }, (_, i) => ({
      term: `term-${i}`,
      count: 1,
      categories: ["math"]
    }));

    expect(
      questionAnalyticsKeywordsSchema.safeParse({ from: null, to: null, keywords: thirtyOne })
        .success
    ).toBe(false);
  });

  it("rejects an invalid keyword nested in the payload", () => {
    expect(
      questionAnalyticsKeywordsSchema.safeParse({
        ...keywords,
        keywords: [{ term: "x", count: 0, categories: [] }]
      }).success
    ).toBe(false);
  });
});

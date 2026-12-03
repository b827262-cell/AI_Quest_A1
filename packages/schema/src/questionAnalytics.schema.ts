import { z } from "zod";

/** Question categories, aligned with the `ai-ask` input contract. */
export const questionAnalyticsCategorySchema = z.enum([
  "auto",
  "programming",
  "math",
  "humanities",
  "cybersecurity",
  "教材問答"
]);
export type QuestionAnalyticsCategory = z.infer<typeof questionAnalyticsCategorySchema>;

/** Answer strategy recorded on each learning-history entry. */
export const questionAnalyticsStrategySchema = z.enum(["google-ai", "api"]);
export type QuestionAnalyticsStrategy = z.infer<typeof questionAnalyticsStrategySchema>;

/** How the question entered the system. */
export const questionAnalyticsSourceTypeSchema = z.enum(["manual", "image", "file"]);
export type QuestionAnalyticsSourceType = z.infer<typeof questionAnalyticsSourceTypeSchema>;

/**
 * Calendar day in `YYYY-MM-DD`. The regex pins the shape; the refine rejects
 * dates that do not exist once anchored to the +08:00 school timezone.
 */
export const questionAnalyticsDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
  .refine(
    (v) => Number.isFinite(Date.parse(`${v}T00:00:00+08:00`)),
    "invalid date"
  );
export type QuestionAnalyticsDate = z.infer<typeof questionAnalyticsDateSchema>;

/**
 * `GET /api/admin/analytics/questions` query string. `limit` arrives as a
 * string, so it is coerced; `.strict()` rejects unknown parameters rather than
 * silently ignoring a typo, and the refine rejects an inverted range.
 */
export const questionAnalyticsQuerySchema = z
  .object({
    from: questionAnalyticsDateSchema.optional(),
    to: questionAnalyticsDateSchema.optional(),
    strategy: questionAnalyticsStrategySchema.optional(),
    sourceType: questionAnalyticsSourceTypeSchema.optional(),
    category: questionAnalyticsCategorySchema.optional(),
    includeDeleted: z.boolean().optional().default(false),
    limit: z.coerce.number().int().min(1).max(30).optional().default(20)
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: "from must be <= to"
  });
export type QuestionAnalyticsQuery = z.infer<typeof questionAnalyticsQuerySchema>;

/** One aggregation bucket; `ratio` is always a 0–1 fraction, never a percent. */
export const questionAnalyticsBucketSchema = z.object({
  key: z.string(),
  count: z.number().int().min(0),
  ratio: z.number().min(0).max(1)
});
export type QuestionAnalyticsBucket = z.infer<typeof questionAnalyticsBucketSchema>;

/** Overview card payload. `from`/`to` are echoed back as the resolved range. */
export const questionAnalyticsOverviewSchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  totalQuestions: z.number().int().min(0),
  activeStudents: z.number().int().min(0),
  answeredCount: z.number().int().min(0),
  answerCoverageRate: z.number().min(0).max(1),
  convertedToNoteCount: z.number().int().min(0),
  noteConversionRate: z.number().min(0).max(1),
  byCategory: z.array(questionAnalyticsBucketSchema),
  byStrategy: z.array(questionAnalyticsBucketSchema),
  bySourceType: z.array(questionAnalyticsBucketSchema)
});
export type QuestionAnalyticsOverview = z.infer<typeof questionAnalyticsOverviewSchema>;

/** Single day in the trend series; strategy counts split the daily total. */
export const questionAnalyticsDailyPointSchema = z.object({
  date: z.string(),
  total: z.number().int().min(0),
  googleAi: z.number().int().min(0),
  api: z.number().int().min(0),
  answered: z.number().int().min(0)
});
export type QuestionAnalyticsDailyPoint = z.infer<typeof questionAnalyticsDailyPointSchema>;

/** Trend series payload. `days` is dense: every day in range appears once. */
export const questionAnalyticsDailySchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  days: z.array(questionAnalyticsDailyPointSchema)
});
export type QuestionAnalyticsDaily = z.infer<typeof questionAnalyticsDailySchema>;

/** One extracted keyword; `categories` lists the categories it appeared in. */
export const questionAnalyticsKeywordSchema = z.object({
  term: z.string().min(1),
  count: z.number().int().min(1),
  categories: z.array(z.string())
});
export type QuestionAnalyticsKeyword = z.infer<typeof questionAnalyticsKeywordSchema>;

/** Top-keyword payload, capped at 30 terms so the panel stays bounded. */
export const questionAnalyticsKeywordsSchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  keywords: z.array(questionAnalyticsKeywordSchema).max(30)
});
export type QuestionAnalyticsKeywords = z.infer<typeof questionAnalyticsKeywordsSchema>;

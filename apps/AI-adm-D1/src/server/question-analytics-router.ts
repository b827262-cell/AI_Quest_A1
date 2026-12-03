import { Router, type Request } from "express";
import type { Repositories } from "@ai-smartbook/db";
import { questionAnalyticsQuerySchema } from "@ai-smartbook/schema";

const MAX_DAILY_ANALYTICS_DAYS = 366;

function exceedsDailyRangeLimit(from: string, to: string): boolean {
  const firstDay = Date.parse(`${from}T00:00:00.000Z`);
  const lastDay = Date.parse(`${to}T00:00:00.000Z`);
  return (lastDay - firstDay) / 86_400_000 + 1 > MAX_DAILY_ANALYTICS_DAYS;
}

/** These endpoints are mounted behind the shared admin security boundary. */
export function createQuestionAnalyticsRouter(studentLearningHistory: Repositories["studentLearningHistory"]): Router {
  const router = Router();
  router.use("/api/admin/question-analytics", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  function parseQuery(req: Request) {
    const query: Record<string, unknown> = Object.fromEntries(Object.entries(req.query).filter(([, value]) => value !== ""));
    if (typeof query.includeDeleted === "string") {
      query.includeDeleted = query.includeDeleted === "1" || query.includeDeleted === "true";
    }
    const parsed = questionAnalyticsQuerySchema.safeParse(query);
    if (!parsed.success) return undefined;
    // Date.parse normalizes impossible dates such as February 30: reject them.
    for (const date of [parsed.data.from, parsed.data.to]) {
      if (date && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return undefined;
    }
    return parsed.data;
  }
  router.get("/api/admin/question-analytics/overview", (req, res) => {
    const parsed = parseQuery(req);
    if (!parsed) return res.status(400).json({ error: "INVALID_ANALYTICS_QUERY" });
    const { limit: _limit, ...filter } = parsed;
    return res.json(studentLearningHistory.analyticsOverview(filter));
  });
  router.get("/api/admin/question-analytics/daily", (req, res) => {
    const parsed = parseQuery(req);
    if (!parsed || (parsed.from && parsed.to && exceedsDailyRangeLimit(parsed.from, parsed.to))) {
      return res.status(400).json({ error: "INVALID_ANALYTICS_QUERY" });
    }
    const { limit: _limit, ...filter } = parsed;
    return res.json(studentLearningHistory.analyticsDaily(filter));
  });
  router.get("/api/admin/question-analytics/keywords", (req, res) => {
    const parsed = parseQuery(req);
    if (!parsed) return res.status(400).json({ error: "INVALID_ANALYTICS_QUERY" });
    const { limit, ...filter } = parsed;
    return res.json(studentLearningHistory.analyticsTopKeywords(filter, limit));
  });
  return router;
}

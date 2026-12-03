// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminApi } from "../api";
import { buildQuestionAnalyticsCsv, csvCell, csvRow, StudentQuestionAnalyticsPage } from "./StudentQuestionAnalyticsPage";
import type { QuestionAnalyticsOverview, QuestionAnalyticsDaily, QuestionAnalyticsKeywords } from "@ai-smartbook/schema";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const overviewFixture: QuestionAnalyticsOverview = {
  from: "2026-11-01",
  to: "2026-11-07",
  totalQuestions: 120,
  activeStudents: 18,
  answeredCount: 100,
  answerCoverageRate: 0.8333,
  convertedToNoteCount: 36,
  noteConversionRate: 0.3,
  byCategory: [
    { key: "math", count: 60, ratio: 0.5 },
    { key: "programming", count: 36, ratio: 0.3 },
    { key: "教材問答", count: 24, ratio: 0.2 }
  ],
  byStrategy: [
    { key: "google-ai", count: 80, ratio: 0.6667 },
    { key: "api", count: 40, ratio: 0.3333 }
  ],
  bySourceType: [
    { key: "manual", count: 70, ratio: 0.5833 },
    { key: "image", count: 30, ratio: 0.25 },
    { key: "file", count: 20, ratio: 0.1667 }
  ]
};

const dailyFixture: QuestionAnalyticsDaily = {
  from: "2026-11-01",
  to: "2026-11-02",
  days: [
    { date: "2026-11-01", total: 70, googleAi: 50, api: 20, answered: 60 },
    { date: "2026-11-02", total: 50, googleAi: 30, api: 20, answered: 40 }
  ]
};

const keywordsFixture: QuestionAnalyticsKeywords = {
  from: "2026-11-01",
  to: "2026-11-07",
  keywords: [
    { term: "重力加速度", count: 25, categories: ["math"] },
    { term: "遞迴", count: 14, categories: ["programming", "math"] },
    { term: "=SUM(A1:A2)", count: 2, categories: [] }
  ]
};

function mockAnalytics(over: {
  overview?: Partial<QuestionAnalyticsOverview>;
  daily?: Partial<QuestionAnalyticsDaily>;
  keywords?: Partial<QuestionAnalyticsKeywords>;
  reject?: boolean;
} = {}): void {
  if (over.reject) {
    vi.spyOn(adminApi, "getQuestionAnalyticsOverview").mockRejectedValue(new Error("500 Internal Server Error"));
    vi.spyOn(adminApi, "getQuestionAnalyticsDaily").mockRejectedValue(new Error("500 Internal Server Error"));
    vi.spyOn(adminApi, "getQuestionAnalyticsKeywords").mockRejectedValue(new Error("500 Internal Server Error"));
    return;
  }
  vi.spyOn(adminApi, "getQuestionAnalyticsOverview")
    .mockResolvedValue({ ...overviewFixture, ...over.overview });
  vi.spyOn(adminApi, "getQuestionAnalyticsDaily")
    .mockResolvedValue({ ...dailyFixture, ...over.daily });
  vi.spyOn(adminApi, "getQuestionAnalyticsKeywords")
    .mockResolvedValue({ ...keywordsFixture, ...over.keywords });
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockAnalytics();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(node: React.ReactNode): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container as HTMLElement);
    root?.render(<MemoryRouter>{node}</MemoryRouter>);
  });
  return container as HTMLDivElement;
}

function setInput(selector: string, value: string): void {
  const element = document.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
  if (!element) throw new Error(`element ${selector} not found`);
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

describe("StudentQuestionAnalyticsPage (/admin/question-analytics, R25)", () => {
  it("renders the four KPI cards with the aggregated numbers", async () => {
    mount(<StudentQuestionAnalyticsPage />);
    await flush();
    expect(document.querySelector('[data-testid="qa-kpi-total"]')?.textContent).toBe("120");
    expect(document.querySelector('[data-testid="qa-kpi-active-students"]')?.textContent).toBe("18");
    expect(document.querySelector('[data-testid="qa-kpi-coverage"]')?.textContent).toBe("83%");
    // Rate as percent plus the converted count and the privacy note.
    expect(document.querySelector('[data-testid="qa-kpi-note-rate"]')?.textContent).toBe("30%");
    expect(document.body.innerHTML).toContain("轉存 36 筆");
    expect(document.body.innerHTML).toContain("僅統計聚合筆數，不含個人筆記正文");
  });

  it("renders the daily trend bars, category distribution and top keywords", async () => {
    mount(<StudentQuestionAnalyticsPage />);
    await flush();
    const chart = document.querySelector('[data-testid="qa-trend-chart"]');
    expect(chart).not.toBeNull();
    // One stacked pair of bars per day (Google AI + API), 2 days.
    expect(document.querySelectorAll('[data-testid="qa-bar-google-2026-11-01"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="qa-bar-api-2026-11-02"]')).toHaveLength(1);
    const categoryTable = document.querySelector('[data-testid="qa-category-table"]');
    expect(categoryTable?.textContent).toContain("數學");
    expect(categoryTable?.textContent).toContain("60");
    expect(categoryTable?.textContent).toContain("50%");
    expect(categoryTable?.textContent).toContain("教材問答");
    const keywordList = document.querySelector('[data-testid="qa-keyword-list"]');
    expect(keywordList?.textContent).toContain("重力加速度");
    expect(keywordList?.textContent).toContain("× 25");
    // Keyword categories are shown with their subject labels.
    expect(keywordList?.textContent).toContain("程式設計、數學");
  });

  it("refetches all three endpoints when a filter changes", async () => {
    mount(<StudentQuestionAnalyticsPage />);
    await flush();
    expect(vi.mocked(adminApi.getQuestionAnalyticsOverview)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(adminApi.getQuestionAnalyticsOverview).mock.calls[0][0]).toEqual({});
    setInput('[data-testid="qa-filter-strategy"]', "google-ai");
    await flush();
    const lastCall = vi.mocked(adminApi.getQuestionAnalyticsOverview).mock.calls.at(-1)?.[0];
    expect(lastCall).toMatchObject({ strategy: "google-ai" });
    expect(adminApi.getQuestionAnalyticsDaily).toHaveBeenLastCalledWith(expect.objectContaining({ strategy: "google-ai" }));
    expect(adminApi.getQuestionAnalyticsKeywords).toHaveBeenLastCalledWith(expect.objectContaining({ strategy: "google-ai", limit: 20 }));
    // Date + source type + category filters are forwarded the same way.
    setInput('[data-testid="qa-filter-from"]', "2026-11-01");
    setInput('[data-testid="qa-filter-source-type"]', "image");
    setInput('[data-testid="qa-filter-category"]', "math");
    await flush();
    expect(adminApi.getQuestionAnalyticsOverview).toHaveBeenLastCalledWith(expect.objectContaining({
      from: "2026-11-01",
      strategy: "google-ai",
      sourceType: "image",
      category: "math"
    }));
  });

  it("shows the empty state when the range has no questions", async () => {
    mockAnalytics({ overview: { totalQuestions: 0, activeStudents: 0 }, daily: { days: [] }, keywords: { keywords: [] } });
    mount(<StudentQuestionAnalyticsPage />);
    await flush();
    expect(document.querySelector('[data-testid="qa-empty"]')?.textContent).toContain("沒有任何提問紀錄");
    expect(document.querySelector('[data-testid="qa-kpi-grid"]')).toBeNull();
  });

  it("shows the error state and hides the KPI grid when the API fails", async () => {
    mockAnalytics({ reject: true });
    mount(<StudentQuestionAnalyticsPage />);
    await flush();
    expect(document.querySelector('[data-testid="qa-error"]')?.textContent).toContain("500 Internal Server Error");
    expect(document.querySelector('[data-testid="qa-error-state"]')?.textContent).toContain("讀取失敗");
    expect(document.querySelector('[data-testid="qa-kpi-grid"]')).toBeNull();
  });

  it("shows the loading state before data arrives", async () => {
    let resolveOverview!: (value: QuestionAnalyticsOverview) => void;
    vi.spyOn(adminApi, "getQuestionAnalyticsOverview").mockReturnValue(new Promise((resolve) => { resolveOverview = resolve; }));
    vi.spyOn(adminApi, "getQuestionAnalyticsDaily").mockResolvedValue(dailyFixture);
    vi.spyOn(adminApi, "getQuestionAnalyticsKeywords").mockResolvedValue(keywordsFixture);
    mount(<StudentQuestionAnalyticsPage />);
    expect(document.querySelector('[data-testid="qa-loading"]')?.textContent).toContain("載入中");
    await act(async () => {
      resolveOverview(overviewFixture);
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[data-testid="qa-loading"]')).toBeNull();
    expect(document.querySelector('[data-testid="qa-kpi-grid"]')).not.toBeNull();
  });
});

describe("question analytics CSV export", () => {
  it("escapes formula-injection leading characters with a single quote", () => {
    expect(csvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(csvCell("+1@shell")).toBe("'+1@shell");
    expect(csvCell("-1")).toBe("'-1");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("\tTAB")).toBe("'\tTAB");
    // CR inside a field corrupts the record shape, so it is quoted too
    // (RFC-4180) while keeping the formula-neutralizing prefix.
    expect(csvCell("\rCR")).toBe('"\'\rCR"');
    // Safe values pass through untouched.
    expect(csvCell("重力加速度")).toBe("重力加速度");
    expect(csvCell(36)).toBe("36");
    expect(csvCell("")).toBe("");
    expect(csvCell(null)).toBe("");
  });

  it("builds a multi-section CSV including KPI, daily, category and keyword rows", () => {
    const csv = buildQuestionAnalyticsCsv(overviewFixture, dailyFixture, keywordsFixture);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("section,key,value");
    expect(csv).toContain("總覽,總提問數,120");
    expect(csv).toContain("總覽,解答覆蓋率,83%");
    expect(csv).toContain("總覽,轉存筆記數,36");
    expect(csv).toContain("總覽-解答方式,google-ai,80");
    expect(csv).toContain("每日趨勢,日期,總量");
    expect(csv).toContain("每日趨勢,2026-11-01,70");
    expect(csv).toContain("科目分布,math,60");
    expect(csv).toContain("熱門關鍵字,重力加速度,25,math");
    expect(csv).toContain("熱門關鍵字,遞迴,14,programming;math");
  });

  it("escapes a malicious keyword term inside the CSV", () => {
    const csv = buildQuestionAnalyticsCsv(
      overviewFixture,
      dailyFixture,
      { ...keywordsFixture, keywords: [{ term: "=SUM(A1:A2)", count: 2, categories: [] }] }
    );
    expect(csv).toContain("熱門關鍵字,'=SUM(A1:A2),2,");
    // The raw unescaped formula must never appear in a data cell.
    expect(csv).not.toContain(",=SUM(A1:A2)");
  });
});

describe("CSV field serialization hardening (RFC-4180 quoting, AMD-R25-FE)", () => {
  /** Minimal RFC-4180 record parser for round-trip verification. */
  function parseCsvRecord(line: string): string[] {
    const fields: string[] = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if (inQuotes) {
        if (char === '"') {
          if (line[i + 1] === '"') { field += '"'; i += 1; }
          else inQuotes = false;
        } else field += char;
      } else if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        fields.push(field);
        field = "";
      } else field += char;
    }
    fields.push(field);
    return fields;
  }

  it("keeps the serialized record shape for values with delimiters and quotes", () => {
    // Comma, double quote and CRLF must all stay inside one quoted field.
    const line = csvRow(["熱門關鍵字", 'A,B "C"', "count"]);
    const fields = parseCsvRecord(line);
    expect(fields).toEqual(["熱門關鍵字", 'A,B "C"', "count"]);
    // The doubled internal quote is what makes the round trip lossless.
    expect(line).toContain('"A,B ""C"""');
  });

  it("round-trips delimiter/quote/newline data through the full CSV builder", () => {
    const tricky = { term: 'x,y"z\nw', count: 3, categories: ["math, 其他"] };
    const csv = buildQuestionAnalyticsCsv(
      overviewFixture,
      dailyFixture,
      { ...keywordsFixture, keywords: [tricky] }
    );
    const lastLine = csv.split("\r\n").at(-1) as string;
    expect(parseCsvRecord(lastLine)).toEqual([
      "熱門關鍵字",
      'x,y"z\nw',
      "3",
      "math, 其他"
    ]);
    // The embedded LF must not split the record: with the same keyword count
    // the tricky CSV has exactly as many CRLF records as a safe one.
    const safeCsv = buildQuestionAnalyticsCsv(
      overviewFixture,
      dailyFixture,
      { ...keywordsFixture, keywords: [{ term: "安全詞", count: 3, categories: ["math"] }] }
    );
    expect(csv.split("\r\n")).toHaveLength(safeCsv.split("\r\n").length);
  });

  it("still neutralizes leading formula characters, quoted or not", () => {
    // Plain formula char: prefixed, unquoted.
    expect(csvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    // Formula char + delimiter: prefixed AND quoted, data preserved.
    expect(csvCell("=SUM(A1,A2)")).toBe('"\'=SUM(A1,A2)"');
    const line = csvRow(["k", "=SUM(A1,A2)", 1]);
    expect(parseCsvRecord(line)).toEqual(["k", "'=SUM(A1,A2)", "1"]);
    // A leading single quote alone does not turn into a doubled quote mess.
    expect(csvCell("'plain")).toBe("'plain");
  });
});

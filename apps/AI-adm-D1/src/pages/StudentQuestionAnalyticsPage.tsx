import { useEffect, useState } from "react";
import { adminApi } from "../api";
import type { QuestionAnalyticsOverview, QuestionAnalyticsDaily, QuestionAnalyticsKeywords } from "@ai-smartbook/schema";
import { AdminCard } from "../components/admin/AdminCard";
import { AdminPageHeader } from "../components/admin/AdminPageHeader";

const KEYWORD_LIMIT = 20;

/** 從 0–1 比率算出百分比字串（四捨五入到整數）。 */
function percent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/**
 * CSV cell serialization (RFC-4180 field rules + formula neutralization):
 * 1. A value starting with `=`, `+`, `-`, `@`, TAB or CR is treated as a
 *    formula/injection vector by spreadsheet apps, so it gets a leading single
 *    quote (data preserved, formula neutralized).
 * 2. A field containing a comma, double quote, CR or LF is wrapped in double
 *    quotes with internal quotes doubled, so delimiters and line breaks stay
 *    inside the record instead of corrupting its shape.
 * Pure function — unit-tested directly.
 */
export function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/** CSV row builder: every cell goes through csvCell, joined with commas. */
export function csvRow(cells: Array<string | number | null | undefined>): string {
  return cells.map((cell) => csvCell(cell)).join(",");
}

/**
 * Pure CSV builder for the question-analytics export. Emits four sections:
 * 總覽 KPI、每日趨勢、科目分布、熱門關鍵字. The BOM is added by the downloader,
 * not here, so this stays a pure string function.
 */
export function buildQuestionAnalyticsCsv(
  overview: QuestionAnalyticsOverview,
  daily: QuestionAnalyticsDaily,
  keywords: QuestionAnalyticsKeywords
): string {
  const rows: string[] = [];
  rows.push(csvRow(["section", "key", "value"]));
  rows.push(csvRow(["總覽", "期間起", overview.from ?? ""]));
  rows.push(csvRow(["總覽", "期間迄", overview.to ?? ""]));
  rows.push(csvRow(["總覽", "總提問數", overview.totalQuestions]));
  rows.push(csvRow(["總覽", "活躍提問學員數", overview.activeStudents]));
  rows.push(csvRow(["總覽", "解答覆蓋率", percent(overview.answerCoverageRate)]));
  rows.push(csvRow(["總覽", "提問轉筆記率", percent(overview.noteConversionRate)]));
  rows.push(csvRow(["總覽", "轉存筆記數", overview.convertedToNoteCount]));
  for (const bucket of overview.byStrategy) {
    rows.push(csvRow(["總覽-解答方式", bucket.key, bucket.count]));
  }
  rows.push(csvRow(["每日趨勢", "日期", "總量"]));
  for (const day of daily.days) {
    rows.push(csvRow(["每日趨勢", day.date, day.total]));
  }
  rows.push(csvRow(["科目分布", "分類", "件數"]));
  for (const bucket of overview.byCategory) {
    rows.push(csvRow(["科目分布", bucket.key, bucket.count]));
  }
  rows.push(csvRow(["熱門關鍵字", "關鍵字", "次數", "對應分類"]));
  for (const keyword of keywords.keywords) {
    rows.push(csvRow(["熱門關鍵字", keyword.term, keyword.count, keyword.categories.join(";")]));
  }
  return rows.join("\r\n");
}

/** Trigger a UTF-8 BOM CSV download in the browser. */
function downloadCsv(content: string): void {
  const blob = new Blob([`\uFEFF${content}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "question-analytics.csv";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

const CATEGORY_LABELS: Record<string, string> = {
  auto: "自動",
  programming: "程式設計",
  math: "數學",
  humanities: "人文",
  cybersecurity: "資安",
  教材問答: "教材問答"
};

/**
 * R25 管理端「學生提問分析」：聚合 KPI、每日趨勢（純 CSS 長條圖，零第三方
 * 圖表套件）、科目分布與熱門關鍵字 Top 20，並可匯出防公式注入的 UTF-8 BOM
 * CSV。所有資料經 /api/admin/question-analytics/*（adminApi）取得；渲染僅用
 * 純文字節點，無 dangerouslySetInnerHTML / innerHTML。
 */
export function StudentQuestionAnalyticsPage() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [strategy, setStrategy] = useState("");
  const [sourceType, setSourceType] = useState("");
  const [category, setCategory] = useState("");
  const [overview, setOverview] = useState<QuestionAnalyticsOverview | null>(null);
  const [daily, setDaily] = useState<QuestionAnalyticsDaily | null>(null);
  const [keywords, setKeywords] = useState<QuestionAnalyticsKeywords | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const params = { from: from || undefined, to: to || undefined, strategy: strategy || undefined, sourceType: sourceType || undefined, category: category || undefined };
    void Promise.all([
      adminApi.getQuestionAnalyticsOverview(params),
      adminApi.getQuestionAnalyticsDaily(params),
      adminApi.getQuestionAnalyticsKeywords({ ...params, limit: KEYWORD_LIMIT })
    ])
      .then(([nextOverview, nextDaily, nextKeywords]) => {
        if (!active) return;
        setOverview(nextOverview);
        setDaily(nextDaily);
        setKeywords(nextKeywords);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "讀取失敗");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [from, to, strategy, sourceType, category]);

  function exportCsv() {
    if (!overview || !daily || !keywords) return;
    downloadCsv(buildQuestionAnalyticsCsv(overview, daily, keywords));
  }

  const maxDailyTotal = Math.max(1, ...(daily?.days ?? []).map((day) => day.total));
  const hasData = !loading && !error && overview !== null && daily !== null && keywords !== null;
  const empty = hasData && overview !== null && overview.totalQuestions === 0 && daily !== null && daily.days.length === 0;

  return (
    <div>
      <AdminPageHeader
        title="學生提問分析"
        subtitle="已登入學員提問的聚合統計；不含個人筆記正文與可識別個資"
        actions={
          <button type="button" className="admin-btn" data-testid="qa-export-csv" onClick={exportCsv} disabled={!hasData}>
            匯出 CSV
          </button>
        }
      />

      <AdminCard title="篩選條件">
        <form aria-label="提問分析篩選" onSubmit={(event) => event.preventDefault()}>
          <label>開始日期 <input type="date" data-testid="qa-filter-from" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
          <label>結束日期 <input type="date" data-testid="qa-filter-to" value={to} onChange={(event) => setTo(event.target.value)} /></label>
          <label>
            解答方式{" "}
            <select data-testid="qa-filter-strategy" value={strategy} onChange={(event) => setStrategy(event.target.value)}>
              <option value="">全部</option>
              <option value="google-ai">Google AI 中繼</option>
              <option value="api">平台 AI</option>
            </select>
          </label>
          <label>
            來源型態{" "}
            <select data-testid="qa-filter-source-type" value={sourceType} onChange={(event) => setSourceType(event.target.value)}>
              <option value="">全部</option>
              <option value="manual">手動</option>
              <option value="image">圖片</option>
              <option value="file">文件</option>
            </select>
          </label>
          <label>
            科目分類{" "}
            <select data-testid="qa-filter-category" value={category} onChange={(event) => setCategory(event.target.value)}>
              <option value="">全部</option>
              {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
        </form>
        {error ? <p role="alert" data-testid="qa-error">{error}</p> : null}
      </AdminCard>

      {loading ? (
        <AdminCard><p data-testid="qa-loading">載入中…</p></AdminCard>
      ) : error ? (
        <AdminCard><p data-testid="qa-error-state">分析資料讀取失敗，請調整篩選條件或稍後再試。</p></AdminCard>
      ) : empty ? (
        <AdminCard><p data-testid="qa-empty">所選條件區間內沒有任何提問紀錄。</p></AdminCard>
      ) : overview && daily && keywords ? (
        <>
          <div className="qa-kpi-grid" data-testid="qa-kpi-grid">
            <AdminCard className="qa-kpi-card" title="總提問數">
              <p className="qa-kpi-value" data-testid="qa-kpi-total">{overview.totalQuestions}</p>
            </AdminCard>
            <AdminCard className="qa-kpi-card" title="活躍提問學員數">
              <p className="qa-kpi-value" data-testid="qa-kpi-active-students">{overview.activeStudents}</p>
            </AdminCard>
            <AdminCard className="qa-kpi-card" title="解答覆蓋率">
              <p className="qa-kpi-value" data-testid="qa-kpi-coverage">{percent(overview.answerCoverageRate)}</p>
              <p className="muted">已獲解答 {overview.answeredCount} 筆</p>
            </AdminCard>
            <AdminCard className="qa-kpi-card" title="提問轉筆記率">
              <p className="qa-kpi-value" data-testid="qa-kpi-note-rate">{percent(overview.noteConversionRate)}</p>
              <p className="muted">轉存 {overview.convertedToNoteCount} 筆；僅統計聚合筆數，不含個人筆記正文</p>
            </AdminCard>
          </div>

          <AdminCard title="每日提問趨勢">
            {daily.days.length === 0 ? (
              <p data-testid="qa-trend-empty">此區間沒有每日資料。</p>
            ) : (
              <div className="qa-trend-chart" data-testid="qa-trend-chart" role="img"
                aria-label={`每日提問趨勢長條圖，共 ${daily.days.length} 天`}>
                {daily.days.map((day) => (
                  <div key={day.date} className="qa-trend-column" title={`${day.date}：共 ${day.total} 筆`}>
                    <div className="qa-trend-bar-stack">
                      <div
                        className="qa-trend-bar qa-trend-bar-google"
                        style={{ height: `${(day.googleAi / maxDailyTotal) * 100}%` }}
                        data-testid={`qa-bar-google-${day.date}`}
                      />
                      <div
                        className="qa-trend-bar qa-trend-bar-api"
                        style={{ height: `${(day.api / maxDailyTotal) * 100}%` }}
                        data-testid={`qa-bar-api-${day.date}`}
                      />
                    </div>
                    <span className="qa-trend-total">{day.total}</span>
                    <span className="qa-trend-date">{day.date.slice(5)}</span>
                  </div>
                ))}
              </div>
            )}
            <p className="muted">
              <span className="qa-legend-dot qa-legend-google" aria-hidden="true" /> Google AI 中繼{" "}
              <span className="qa-legend-dot qa-legend-api" aria-hidden="true" /> 平台 AI
            </p>
          </AdminCard>

          <div className="qa-two-column">
            <AdminCard title="科目分布">
              {overview.byCategory.length === 0 ? (
                <p data-testid="qa-category-empty">此區間沒有分類資料。</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table" data-testid="qa-category-table">
                    <thead><tr><th>分類</th><th>件數</th><th>占比</th></tr></thead>
                    <tbody>
                      {overview.byCategory.map((bucket) => (
                        <tr key={bucket.key}>
                          <td>{CATEGORY_LABELS[bucket.key] ?? bucket.key}</td>
                          <td>{bucket.count}</td>
                          <td>{percent(bucket.ratio)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </AdminCard>

            <AdminCard title={`熱門關鍵字 Top ${KEYWORD_LIMIT}`}>
              {keywords.keywords.length === 0 ? (
                <p data-testid="qa-keyword-empty">此區間沒有關鍵字資料。</p>
              ) : (
                <ol className="qa-keyword-list" data-testid="qa-keyword-list">
                  {keywords.keywords.map((keyword) => (
                    <li key={keyword.term}>
                      <span className="qa-keyword-term">{keyword.term}</span>
                      <span className="muted"> × {keyword.count}</span>
                      {keyword.categories.length > 0 ? (
                        <span className="qa-keyword-categories">
                          {" "}
                          （{keyword.categories.map((c) => CATEGORY_LABELS[c] ?? c).join("、")}）
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ol>
              )}
            </AdminCard>
          </div>
        </>
      ) : null}
    </div>
  );
}

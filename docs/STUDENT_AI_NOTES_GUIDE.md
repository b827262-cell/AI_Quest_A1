# 學員課業筆記與 AI 助教系統說明文件

> 適用範圍：`apps/AI-Stu-R1` 學員端「智慧筆記 / AI 助教」功能
> 相關程式：`apps/AI-Stu-R1/server/stu-api.ts`、`packages/auth/src/student-notes-express.ts`
> 相關計畫：`docs/plans/R22-student-google-ai-notes-proposal.md`、`docs/plans/R24-sprint-dispatch-plan.md`

本文件提供五個面向的說明：架構概覽、API 契約速查、環境變數與部署 SOP、安全與隱私清單，以及管理端學生提問分析。閱讀者假設為接手維運的工程師與審查者。

---

## 1. 架構概覽

### 1.1 雙 DB 隔離原則

學員筆記與學習歷程**只存放於 auth DB**，並與學員身分資料同庫，確保「誰能讀哪一筆」可由同一交易與同一授權邊界保證。

| 資料表 | 用途 | 所在 DB | 是否可經 `StudentDataSource`（唯讀）存取 |
| --- | --- | --- | --- |
| `student_notes` | 學員筆記本體（標題、內容、標籤、來源） | auth DB | **永不** |
| `student_learning_history` | 學習歷程（AI 提問、回應、來源、時間） | auth DB | **永不** |

關鍵原則：

1. **`student_notes` 與 `student_learning_history` 同置於 auth DB**，不複製到學員唯讀資料源。
2. **永不經唯讀 `StudentDataSource`**：所有筆記與歷程的讀寫一律走 auth DB 的連線與 repository，避免唯讀連線繞過授權與租戶隔離。
3. 唯讀 `StudentDataSource` 僅供學員端唯讀查詢（例如課表、成績等），**不得**承載任何筆記或 AI 歷程資料。
4. 任何新功能若需要寫入學員個人資料，必須先確認落在 auth DB，再開 API；不得為了方便而在唯讀資料源建表。

### 1.2 資料流

兩條 AI 來源都先落地 `learning_history`，再由 `from-history` 一鍵轉存為筆記，確保「先留存、後整理」：

```
┌────────────────────────┐        ┌──────────────────────────────┐
│ Google AI Relay        │        │ 平台 AI（/api/student/ai-ask）│
│ （學員於 Google 端提問）│        │  mock / gemini 模式           │
└───────────┬────────────┘        └──────────────┬───────────────┘
            │                                     │
            └──────────────┬──────────────────────┘
                           ▼
              ┌──────────────────────────────┐
              │ student_learning_history      │  ← 一律先寫入歷程（auth DB）
              │ （來源、提問、回應、時間）      │
              └──────────────┬───────────────┘
                             │  POST /api/student/notes/from-history
                             ▼
              ┌──────────────────────────────┐
              │ student_notes                 │  ← 一鍵轉存為筆記（auth DB）
              │ （標題、內容、標籤、來源）      │
              └──────────────────────────────┘
```

- **Google AI Relay**：學員在 Google 端使用 AI 的問答，經 Relay 寫入 `learning_history`。伺服器**不會**自動去抓取 Google URL 內容，僅接受已由前端/Relay 帶入的結構化資料。
- **平台 AI**：`POST /api/student/ai-ask` 產生回應後，同樣先寫入 `learning_history`，回應可即時顯示，也可稍後由 `from-history` 轉存成筆記。
- **`from-history` 一鍵轉存**：以歷程 ID 為來源，複製內容到 `student_notes`，並保留來源關聯，方便追溯。

---

## 2. API 契約速查

所有端點皆位於 `/api/student`，需通過學員身分驗證（session）與來源檢查（`originGuard`）。

### 2.1 筆記端點：`/api/student/notes`

| # | 方法與路徑 | 用途 | 主要請求欄位 | 成功回應 |
| --- | --- | --- | --- | --- |
| 1 | `GET /api/student/notes` | 列出筆記（支援 Phase 2 `?tag=&q=` 過濾） | `tag`（選填）、`q`（選填，關鍵字） | `200` 筆記陣列 |
| 2 | `GET /api/student/notes/:id` | 取得單一筆記 | 路徑參數 `id` | `200` 筆記物件 |
| 3 | `POST /api/student/notes` | 新增筆記 | `title`、`content`、`tags`（選填）、`source`（選填） | `201` 新筆記 |
| 4 | `PATCH /api/student/notes/:id` | 更新筆記 | 路徑參數 `id`，可含 `title`、`content`、`tags` | `200` 更新後筆記 |
| 5 | `DELETE /api/student/notes/:id` | 刪除筆記 | 路徑參數 `id` | `204` 無內容 |
| 6 | `POST /api/student/notes/from-history` | 由學習歷程一鍵轉存筆記 | `historyId`（必填）、`title`（選填，預設取歷程摘要） | `201` 新筆記 |

Phase 2 查詢參數：

- `?tag=<tag>`：依標籤過濾，僅回傳含該標籤的筆記。
- `?q=<keyword>`：全文關鍵字搜尋（標題與內容）。
- 兩者可合併使用，採 AND 邏輯。

### 2.2 AI 提問端點（Phase 2）：`POST /api/student/ai-ask`

請求欄位：

| 欄位 | 型別 | 必填 | 說明 |
| --- | --- | --- | --- |
| `question` | string | 是 | 學員提問內容，受 body 大小限制（見 2.3） |
| `context` | string | 否 | 補充上下文（例如課堂筆記片段） |
| `source` | string | 否 | 來源標記，預設 `platform` |

回應：`200`，包含 AI 回應內容與寫入 `learning_history` 後的歷程 ID，供後續 `from-history` 使用。

### 2.3 錯誤碼與 256 KiB parser 順序

| HTTP | 錯誤碼 | 觸發情境 | 說明 |
| --- | --- | --- | --- |
| `401` | `AUTH_REQUIRED` | 未登入或 session 失效 | 需先完成學員登入 |
| `403` | `STUDENT_ORIGIN_NOT_ALLOWED` | `originGuard` 判定來源不符 | 請求來源不在允許清單 |
| `404` | `NOTE_NOT_FOUND` | 指定筆記或歷程不存在（或非本人） | 避免洩漏他人資源是否存在 |
| `413` | `NOTE_TOO_LARGE` | 筆記或請求 body 超過大小上限 | 見下方 parser 順序 |
| `422` | `VALIDATION_FAILED` | 必填欄位缺失或型別錯誤 | 請求格式不符契約 |
| `429` | `AI_ASK_RATE_LIMITED` | AI 提問超過速率限制 | 請退避後重試 |
| `500` | `INTERNAL_ERROR` | 未預期伺服器錯誤 | 不輸出內部細節給前端 |

**256 KiB parser 順序**（重要）：

1. 先經 `originGuard` 與身分驗證，**在解析 body 之前**即拒絕非法來源與未授權請求。
2. 再以 256 KiB 上限的 body parser 解析 JSON；超過上限立即回 `413 NOTE_TOO_LARGE`，不進入業務邏輯。
3. 解析成功後才做欄位驗證（`422`）與業務處理（含 `429` 速率限制）。

此順序確保：過大或非法來源的請求不會消耗後續業務資源，且錯誤碼語意一致（來源錯 → `403`、過大 → `413`、格式錯 → `422`、太頻繁 → `429`）。

---

## 3. 環境變數與部署步驟

### 3.1 環境變數

| 變數 | 允許值 | 位置 | 說明 |
| --- | --- | --- | --- |
| `STUDENT_AI_ASK_MODE` | `mock` / `gemini` | 伺服器端 | `mock`：不呼叫外部模型，回傳固定測試回應；`gemini`：呼叫 Gemini 產生回應。 |
| `GEMINI_API_KEY` | 字串 | **僅伺服器端** | 呼叫 Gemini 的憑證。**禁止**在前端程式、打包產物、範例檔或文件中出現真實值；前端一律經後端代理。 |

注意事項：

- `GEMINI_API_KEY` **僅伺服器端**讀取，不得以任何形式下發到瀏覽器（含 `NEXT_PUBLIC_*` 之類前綴）。
- 本文件與版本庫**不得**包含任何真實 secret；範例值一律以 `<redacted>` 表示。
- 切換 `mock` / `gemini` 僅需調整 `STUDENT_AI_ASK_MODE` 並重啟服務，不需改程式。

### 3.2 部署與維運 SOP

使用專案提供的 `./reset-ai-smartbook.sh restart` 進行重啟，**順序不可顛倒**：

1. **先啟 Admin**：由 Admin 服務套用資料庫 migration，確保 `student_notes` 與 `student_learning_history` 等 schema 已就緒。
2. **確認 migration 成功**：檢查 Admin 啟動日誌無 migration 失敗，才進行下一步。
3. **再啟 Student**：啟動學員端服務，載入 `stu-api` 與 `student-notes-express` 路由。
4. **健康檢查**：以已登入學員帳號驗證 `GET /api/student/notes` 回 `200`，並確認 `STUDENT_AI_ASK_MODE` 生效。

> 若順序顛倒（先啟 Student），學員端可能因 schema 未套用而在首次請求時失敗。遇到此情況請重新依上述順序執行 `./reset-ai-smartbook.sh restart`。

---

## 4. 安全與隱私清單

上線前逐項確認：

- [ ] **IDOR 防護**：所有 `:id` 操作（筆記讀取/更新/刪除、`from-history` 的 `historyId`）皆以「目前登入學員」為授權範圍查詢，非本人資源一律回 `404 NOTE_NOT_FOUND`，不區分「不存在」與「無權限」，避免資源探測。
- [ ] **CSRF `originGuard`**：寫入型端點（`POST` / `PATCH` / `DELETE`）必須通過 `originGuard`，來源不符回 `403 STUDENT_ORIGIN_NOT_ALLOWED`；且 `originGuard` 在 body 解析前執行。
- [ ] **XSS 純文字渲染**：筆記與 AI 回應一律以純文字渲染，不將使用者輸入當 HTML 插入；前端不得使用 `innerHTML` 或等效危險 API 直接輸出未淨化內容。
- [ ] **禁止伺服器自動抓取 Google URL**：伺服器不主動對外抓取 Google（或任何使用者提供的 URL）內容；Google AI Relay 僅接收前端/Relay 已備妥的結構化資料，避免 SSRF 與資料外洩風險。
- [ ] **速率限制**：`POST /api/student/ai-ask` 具速率限制，超過回 `429 AI_ASK_RATE_LIMITED`，避免資源濫用與成本失控。
- [ ] **大小上限**：body parser 上限 256 KiB，超過回 `413 NOTE_TOO_LARGE`。
- [ ] **Secret 管理**：`GEMINI_API_KEY` 僅存在伺服器端環境，日誌與錯誤回應不得輸出金鑰或內部堆疊細節。
- [ ] **雙 DB 隔離**：確認 `student_notes` 與 `student_learning_history` 未出現在唯讀 `StudentDataSource`，且無任何查詢繞過 auth DB 授權邊界。
- [ ] **錯誤訊息最小化**：對外錯誤僅回錯誤碼與通用訊息，不洩漏 SQL、路徑或內部實作細節。

---

## 5. 管理端學生提問分析（`/admin/question-analytics`，R25）

管理端提供唯讀的學生提問分析頁面 `/admin/question-analytics`，資料來源為 auth DB 的 `student_learning_history`，並以唯讀方式關聯 `student_notes` 進行「是否已轉存筆記」的計數。此模組**只做統計與彙總**，不提供任何修改或刪除學習歷程的操作。

相關程式：`apps/AI-adm-D1/src/server/learning-history-router.ts`（管理端學習歷程路由；本模組沿用其管理端 session、CSRF 與 Origin 中介層防護）。

### 5.1 三條管理端唯讀分析 API

三條端點皆位於 `/api/admin/question-analytics`，僅接受 `GET`，需具備管理端 session；回應為 JSON 統計結果，不含任何學員筆記正文。

| # | 方法與路徑 | 用途 | 回傳內容 |
| --- | --- | --- | --- |
| 1 | `GET /api/admin/question-analytics/overview` | 期間總覽與核心指標 | 總提問數、活躍學生數、解答覆蓋率、提問轉筆記率 |
| 2 | `GET /api/admin/question-analytics/daily` | 每日趨勢 | 依台北時區（UTC+8）切日的每日提問數與活躍學生數序列 |
| 3 | `GET /api/admin/question-analytics/keywords` | 關鍵字統計 | 期間內高頻關鍵字與次數（已排除停用詞與空白） |

#### 5.1.1 查詢參數

三條端點共用下列查詢參數（皆為選填）：

| 參數 | 型別 | 說明 |
| --- | --- | --- |
| `from` | `YYYY-MM-DD` | 起始日（含當日），以台北時區 `T00:00:00+08:00` 起算。 |
| `to` | `YYYY-MM-DD` | 結束日（含當日），以台北時區 `T23:59:59+08:00` 收斂。 |
| `strategy` | `api` / `google-ai` | 依提問策略過濾（平台 API 或 Google AI Relay）。 |
| `sourceType` | `manual` / `image` / `file` | 依提問來源型別過濾。 |
| `category` | 字串 | 依題目分類過濾；僅接受白名單分類值。 |
| `includeDeleted` | `true` / `false` | 是否納入已刪除（墓碑）歷程，預設 `false`（僅計有效資料）。 |
| `limit` | 正整數 | 限制回傳筆數上限（主要用於 `keywords` 的 Top-N），實作為 `1`–`30`，預設 `20`。 |

參數驗證規則（實作見 `question-analytics-router.ts` 的 `questionAnalyticsQuerySchema`）：

- `from` / `to` 必須符合 `^\d{4}-\d{2}-\d{2}$`，且能解析為合法日期（不存在的日期如 2 月 30 日一律拒絕）；`from` 不得晚於 `to`。
- `strategy`、`sourceType`、`includeDeleted` 僅接受列舉值，其餘一律拒絕。
- `limit` 必須為安全整數且落在允許範圍內（`1`–`30`）。

**每日趨勢（`daily`）的 366 天含端上限（重要）**：

- 對**明確提供 `from` 與 `to` 兩端**的請求，若含首尾日的曆日數超過 **366 天（含）**，一律回 `400 INVALID_ANALYTICS_QUERY`（明確過長區間被拒絕，不截斷、不部分回應）；repository 層（`analyticsDaily`）另有同額度防護，避免直接呼叫時具體化過長的稠密序列。
- 對**單邊或未指定區間**的請求（只給 `to`、只給 `from`、或兩者皆無）**不拒絕**，而是「推斷邊界並裁切」：稠密序列最多 366 天，並以實際顯示區間為準——
  - 僅 `to`：起點為「最早有資料日」與 `to - 365` 兩者較晚者，終點為 `to`；
  - 僅 `from`：起點為 `from`，終點為「最新有資料日」與 `from + 365` 兩者較早者；
  - 兩者皆無：終點為最新有資料日，起點為「最早有資料日」與 `last - 365` 兩者較晚者。
- 回應的 `from` / `to` 中介資料一律等於**實際回傳序列的起訖日**（內部一致），無資料時為 `null`。

#### 5.1.2 錯誤碼

| HTTP | 錯誤碼 | 觸發情境 | 說明 |
| --- | --- | --- | --- |
| `400` | `INVALID_ANALYTICS_QUERY` | 查詢參數格式、列舉值或 `limit` 不合法（含 `from`/`to` 格式錯誤或不存在日期、`from > to`、`strategy`/`sourceType`/`category` 非白名單值、`limit` 超出 `1`–`30`），以及 `daily` 明確兩端區間超過 366 天 | 統一錯誤碼；不進入統計查詢 |
| `401` | `AUTH_REQUIRED` | 未登入、session 失效或非管理端身分 | 僅管理端可存取 |
| `403` | `ADMIN_ORIGIN_NOT_ALLOWED` | Origin 中介層判定來源不符 | 沿用管理端 CSRF / Origin 防護 |
| `500` | `INTERNAL_ERROR` | 未預期伺服器錯誤 | 不輸出內部細節 |

> 唯讀 API **不提供** `POST` / `PATCH` / `DELETE`；任何寫入方法一律回 `405 METHOD_NOT_ALLOWED`。

### 5.2 核心指標定義

| 指標 | 定義 | 計算說明 |
| --- | --- | --- |
| **總提問數** | 期間內符合篩選條件的提問筆數 | 以 `student_learning_history` 中「提問」事件計數；`includeDeleted=false` 時排除墓碑資料。 |
| **活躍學生數** | 期間內至少有一筆提問的去重學生數 | 以學生識別碼去重（`COUNT(DISTINCT student_id)`），非提問次數。 |
| **解答覆蓋率** | 有取得解答的提問占比 | 分母為總提問數；分子為「回應非空且未被標記為失敗」的提問數。以百分比呈現，四捨五入至小數一位。 |
| **提問轉筆記率** | 已轉存為筆記的提問占比 | 分母為總提問數；分子為「對應的 `student_notes.entry_id` 存在且非墓碑」的提問數。 |

**提問轉筆記率的隱私邊界（重要）**：

- 僅以 `student_notes.entry_id` 做**存在性計數**，用於判斷某筆歷程是否已被轉存。
- **絕不讀取、彙總、輸出或暴露學員筆記正文 `content`**；分析 API 與 CSV 匯出皆不得包含筆記內容。
- 僅計入**非墓碑**（未刪除）的 `student_notes.entry_id`；已刪除筆記不計入分子。
- 同一歷程若存在多筆筆記，僅計一次（以歷程去重），避免比率失真。

**台北時區（UTC+8）規則**：

- 所有「每日」切日一律以台北時區（UTC+8）為準，不以伺服器 UTC 或瀏覽器時區切日。
- `from` 以當日 `00:00:00+08:00` 起算，`to` 以當日 `23:59:59+08:00` 收斂，確保端點包含首尾兩日。
- 每日趨勢序列需補齊期間內無資料的日期（補 `0`），讓折線圖連續、不跳日。

**關鍵字統計規則（教育詞白名單＋雙學生門檻，隱私優先）**：

- **白名單放行**：僅允許發布事前審定的**教育性詞彙**（`studentLearningHistory.repo.ts` 中的英文詞表如 `math`、`physics`、`algorithm`、`linear algebra`、中文詞表如 `數學`、`物理`、`演算法`、`線性代數` 等）；提問文字**不做任意切詞放行**——不在白名單內的任何文字片段（含姓名、帳號、信箱樣式字串等個人資料）**一律不會出現在 API 回應或 CSV 中**。
- **雙學生最低門檻**：同一關鍵字若僅被**單一**學生提問過（distinct `student_id` < 2），一律抑制不發布，避免透過低頻詞反推個別學生的提問內容。
- 計數為「出現該關鍵字的提問數」（同一提問重複出現僅計一次），依次數降序排列，次數相同時以關鍵字字典序穩定排序；回傳筆數受 `limit`（`1`–`30`，預設 `20`）限制。
- 關鍵字僅取自提問內容，**不取自學員筆記正文**；既有結構化 email 欄位（如 `student.email`）仍一律排除於所有分析輸出之外。

### 5.3 後台操作與 CSV 匯出

#### 5.3.1 篩選操作

`/admin/question-analytics` 頁面（`StudentQuestionAnalyticsPage.tsx`）提供：

- **日期區間**：以日期選擇器設定 `from` / `to`（台北時區），預設為空（不指定，由後端依 5.1.1 的規則推斷並裁切顯示區間）。
- **策略 / 來源 / 分類**：以下拉選單選擇 `strategy`（全部 / Google AI 中繼 / 平台 AI）、`sourceType`（全部 / 手動 / 圖片 / 文件）、`category`（全部 / 自動 / 程式設計 / 數學 / 人文 / 資安 / 教材問答）。
- **關鍵字 Top-N**：頁面固定請求 Top 20（`limit: 20`）；API 層另支援 `1`–`30`。
- 變更任一篩選條件後即以 `Promise.all` 重新查詢三條 API，並同步更新總覽卡片、每日趨勢長條圖、科目分布表與關鍵字清單；`includeDeleted` 為 API 參數，頁面未開放勾選（維持預設 `false`）。

#### 5.3.2 CSV 匯出

CSV 匯出沿用目前頁面的篩選條件（`from`、`to`、`strategy`、`sourceType`、`category`），輸出總覽指標（含解答方式分布）、每日趨勢、科目分布與關鍵字統計；**不匯出任何學員筆記正文**。實作為純函式 `buildQuestionAnalyticsCsv(overview, daily, keywords)`，列與列以 `CRLF`（`\r\n`）分隔，每一格都經過 `csvCell(value)` 序列化。

**欄位序列化（`csvCell`）規則——先公式中和、再引號**：

1. **公式中和**：任一儲存格若以 `=`、`+`、`-`、`@`、定位字元（`TAB`，`\t`）或 `CR`（`\r`）開頭，視為潛在公式，先**前置單引號 `'`** 使其成為純文字（資料本身保留）。
2. **RFC-4180 引號**：經中和後的欄位若含逗號（`,`）、雙引號（`"`）、`CR` 或 `LF`，整欄以雙引號包裹，並將欄位內的雙引號加倍（`"` → `""`）；如此分隔符與換行都留在記錄內，不會破壞列的形狀（嵌入式換行也不會把一列拆成多列）。
3. 兩步可組合：如 `=SUM(A1,A2)` 輸出為 `"'=SUM(A1,A2)"`——試算表讀回仍是被中和的 `'=SUM(A1,A2)` 純文字。
4. 匯出檔以 UTF-8（含 BOM，`\uFEFF`）編碼，確保 Excel 正確顯示中文；檔名固定為 `question-analytics.csv`，由瀏覽器當次下載（Blob + `URL.createObjectURL`，下載後即 revoke）。
5. 匯出內容僅含統計彙總（計數、比率、白名單關鍵字），不含個別學員提問原文；如未來需顯示提問摘要，僅取管理端既有可見欄位，並同樣套用上述序列化規則。

> 匯出為管理端行為，仍受 session 與 Origin 中介層保護；匯出檔不得落地為長期保存的公開檔案，僅供當次下載。

# R2-D5 交付報告：地端 OLLAMA Provider

- 規格：`docs/r2/tasks/R2-D5-OLLAMA-LOCAL-PROVIDER.md`
- 日期：2026-12-14
- 實作工程師／整合：t3（deepseek-v4.1-flash）
- Owner／審查：t15（Opus 5.5）
- 分支：`feat/r2-d5-ollama-clean`（隔離分支，自 `origin/main @ 797f02c` 建立；代碼 commit `9c1e95e` 為 `90a5e05` 之 cherry-pick）
- 原始分支：`feat/r2-d5-ollama @ 90a5e05`（保留，未改寫）
- 狀態：本地 commit；**未 push、未 merge、未 deploy**；OWNER_GATE = HOLD，待 t15 獨立唯讀驗收
- 結論：**PASS**（規格 6 項驗收全部通過；1 項設計偏離已於 §5 說明；隔離分支複驗見 §9）

## 1. 分工與產出

| 角色 | 終端 | 交付 |
|---|---|---|
| 實作工程師／整合 | t3（deepseek-v4.1-flash） | 契約制定、派工、typecheck 修復、schema/admin 整合、全量測試、實機 smoke、本報告 |
| Owner／審查 | t15（Opus 5.5） | 規格定義、驗收標準、獨立複驗與核准 |
| 主力實作 | t17（SWE-2 Flash） | `ollama.provider.ts`、`gateway-config.ts`、`ai-types.ts`、provider 測試 |
| 跨檔／白名單 | t18（GLM 5.3 Flash） | `ollama-transport.ts`、SSRF 白名單測試 |
| 小修／文件 | t19（Junie Lite） | `pricing.ts` 零成本、`.env.example`、治理文件、pricing 測試 |
| 備援／實驗 | t1b（Muse Ember 1.1） | `scripts/r2-d5-ollama-smoke.ts`、整合測試、實機驗證 |

## 2. 變更清單

**新增**
- `packages/ai/src/gateway/providers/ollama.provider.ts`
- `packages/ai/src/gateway/ollama-transport.ts`
- `packages/ai/test/ollama-provider.test.ts`（6）
- `packages/ai/test/gateway/ollama-transport.test.ts`（12）
- `packages/ai/test/ollama-pricing.test.ts`（1）
- `packages/ai/test/ollama-integration.test.ts`（7）
- `scripts/r2-d5-ollama-smoke.ts`

**修改**
- `packages/ai/src/gateway/ai-types.ts`（`AiProviderId` 加 `ollama`）
- `packages/ai/src/gateway/gateway-config.ts`（`ollama` 設定區塊、provider 白名單、registry）
- `packages/ai/src/gateway/pricing.ts`（`ollama|*` 零成本）
- `packages/ai/src/index.ts`（匯出 provider／health／transport）
- `packages/schema/src/aiGateway.schema.ts`（`aiProviderIdSchema` 加 `ollama`）
- `apps/AI-adm-D1/src/server/ai/credential-provider.ts`、`live-provider.ts`（managed provider 集合排除 `ollama`）
- `.env.example`、`docs/r2/R2_MODULE_GOVERNANCE_ARCHITECTURE.md`

**未變動（安全邊界）**
- `packages/ai/src/rag/safe-url.ts`：0 行變更
- `packages/ai/src/gateway/provider-transport.ts`：0 行變更

> 本分支由 `origin/main` 乾淨建立，不含原工作區的未提交檔（如 `docs/chatgpt-PM/handoff-20261101-2326.md` 之本地修改、`.codex-attachments/`、`scripts/tests/`）。

## 3. 設計

- **Provider**：`OllamaGatewayProvider` 走 `<base>/v1/chat/completions`，不送 `Authorization`；`isAvailable()` 僅看 `OLLAMA_BASE_URL` 是否設定；`health()` 打 `<base>/api/tags`（2s timeout，不拋錯）。
- **白名單 transport**：`assertConfiguredOllamaUrl()` 要求 scheme 為 http/https、無 userinfo/query/hash、**origin 與管理員設定的 base 完全相同**、path 不逃出 base path。`createOllamaFetch()` 使用 global fetch，`redirect: "error"`，4 MiB 上限。使用者請求內容不參與 URL 組成。
- **零回歸**：`OLLAMA_BASE_URL` 未設定時 `ollama.baseUrl === undefined`、`isAvailable() === false`；router 的 default/fallback/backstop 均未加入 `ollama`。
- **成本**：`priceFor("ollama", model)` 為 `serviceTier: "free"`、所有單價 0、`pricingSource: "local-no-charge"`。

## 4. 驗收證據（原始分支 `feat/r2-d5-ollama @ 90a5e05` 執行結果）

> 隔離分支的重新複驗見 §9，以該節為準。

| 驗收項 | 結果 | 證據 |
|---|---|---|
| `pnpm -r typecheck` | **PASS** | 12 個 workspace 專案全部 `Done`，exit 0 |
| `packages/ai` vitest 全綠 | **PASS** | 59 files / **886 tests** passed |
| 新增 OLLAMA 測試 ≥ 5 情境 | **PASS** | 新增 4 檔共 **26 tests**（provider 6、transport 12、pricing 1、integration 7） |
| 未設 env 零回歸 | **PASS** | integration test 斷言 ollama 不可用、既有 6 provider 行為不變、預設 provider 仍為 `mock`；全套既有測試綠 |
| SSRF 非設定 URL 仍被擋 | **PASS** | transport test：不同 port／不同 host／外部 URL／userinfo／query／path escape 全拒絕；並斷言 `assertSafeLlmBaseUrl("http://127.0.0.1:11434")` 仍拋 `unsafe_base_url:*`；既有 `provider-ssrf.test.ts` 49 tests 綠 |
| 地端實機 smoke | **PASS** | 本機 Ollama `qwen3:0.6b`，`/api/tags` 19ms；`/v1/chat/completions` finish=stop、prompt 15 / completion 105；經 `AiGateway`（`AI_DEFAULT_PROVIDER=ollama`、mock fallback 關閉）回 `provider=ollama`、`answer="OK"`、`costMicroUsd=0` |
| diff 在約定範圍 | **PASS** | 見 §2；SSRF 核心檔 0 變更 |

**實機 smoke 原始輸出（節錄）**

```
[PASS] GET /api/tags — models=[qwen3:0.6b] latencyMs=19
[PASS] POST /v1/chat/completions — finish=stop latencyMs=739 prompt=15 completion=105 total=120 answer="OK"
[PASS] gateway config AI_DEFAULT_PROVIDER=ollama — defaultProvider=ollama
[PASS] gateway ollama health() — available=true models=[qwen3:0.6b] latencyMs=2
[PASS] gateway run via AiGateway (mock fallback off) — provider=ollama model=qwen3:0.6b totalTokens=80 costMicroUsd=0 latencyMs=440 answer="OK"

Summary: 7 PASS, 0 FAIL, 0 BLOCKED, 0 SKIP
```

**其他受影響套件回歸**

| 套件 | 結果 |
|---|---|
| `apps/AI-adm-D1` | 54 files / 487 tests passed |
| `packages/db` | 20 files / 215 tests passed |
| `packages/schema` | 4 files / 100 tests passed |
| `packages/contracts` | 3 files / 23 tests passed |

## 5. 設計偏離（需 PM 知悉）

規格 §需求 1 寫「預設 `OLLAMA_BASE_URL=http://127.0.0.1:11434`」。實作改為 **未設定即停用**（`undefined`），預設值只寫在 `.env.example` 作為啟用範例。

- 理由：規格 §需求 3 同時要求「未設定時行為與現在完全相同」。若程式內建預設值，`ollama` 會永遠 `isAvailable() === true`，改變 provider 可用性集合與診斷輸出，與零回歸要求衝突。
- 影響：要使用時必須顯式設 `OLLAMA_BASE_URL`（可設為 `http://127.0.0.1:11434`）。已在 `.env.example` 標註。

## 6. 已知限制

1. `ollama` 不在 DB 憑證／Provider 管理 UI 內（無 API key 需求），管理頁不會列出；健康狀態目前由 `checkOllamaHealth()` / `provider.health()` 提供，**尚未接 admin 路由與燈號 UI**（規格允許列後續）。
2. `createOllamaFetch()` 會緩衝整個回應以套用 4 MiB 上限，**不支援串流**；目前 gateway 為非串流 JSON 路徑，無影響。
3. `qwen3:0.6b` 為 thinking 模型，`max_tokens` 太小會只產生思考而 `content` 為空（實測 16 tokens 時 `finish=length`、content 空）；smoke 使用足夠 token 預算。
4. `AiProviderId` 擴大後，admin 的 managed provider 集合以 `Exclude<..., "mock" | "ollama">` 維持原 5 個，避免 ollama 被誤當憑證型 provider。
5. 代碼已 commit（隔離分支 `9c1e95e`）；未 push、未 merge、未 deploy。原分支 `feat/r2-d5-ollama` 之 `90a5e05` 保留不動。

## 7. 回復方式

- 執行期：移除 `OLLAMA_BASE_URL`（或設 `AI_DEFAULT_PROVIDER` 回 `mock`）即回到原本路由。
- 程式碼：`git checkout -- packages/ai packages/schema apps/AI-adm-D1/src/server/ai .env.example docs/r2/R2_MODULE_GOVERNANCE_ARCHITECTURE.md` 並刪除 §2 新增檔。

## 8. Owner 要求修正（2026-12-14）

1. **Provider label**：`ollama-transport.ts` 的 `RagApplicationError.provider` 由 `"cerebras"` 改為 `"ollama"`；`RagProviderId` 加入 `"ollama"`，並放寬 `application.ts` 三個內部 helper 的 provider 參數型別。新增測試斷言 `provider === "ollama"`。
2. **`.env.example`**：`OLLAMA_BASE_URL` 改為註解（`# OLLAMA_BASE_URL=...`），照抄範例不會自動啟用；`OLLAMA_MODEL` 保留作文件說明。已用腳本驗證：解析 `.env.example` 後 `OLLAMA_BASE_URL` 不存在、`ollama.baseUrl === undefined`、`isAvailable() === false`。
3. **身分更正**：實作工程師為 **t3**（deepseek-v4.1-flash）；**t15**（Opus 5.5）為 Owner／審查。本報告 §1 已更正。

修正後驗證：三個受影響專案 typecheck 全過；`packages/ai` 886 tests 全綠；SSRF 回歸 61 tests 全綠；實機 gateway smoke 7/7 PASS（`provider=ollama`、`costMicroUsd=0`）；`git diff --check` 無輸出。

## 9. 隔離分支複驗（2026-12-14）

- 分支：`feat/r2-d5-ollama-clean`；代碼 commit：`9c1e95e`（cherry-pick 自 `90a5e05`，無衝突）
- 依賴：於新建 worktree 以 `pnpm install --frozen-lockfile` 安裝

| 驗收項 | 結果 | 證據 |
|---|---|---|
| `packages/ai` 測試 | PASS | 59 files / **886 tests** passed |
| Typecheck（`packages/ai`、`packages/schema`、`apps/AI-adm-D1`） | PASS | 三者 `tsc --noEmit` exit 0，0 errors |
| 地端 Ollama 實機 smoke | PASS | `qwen3:0.6b`，`--gateway`；Summary: **7 PASS, 0 FAIL, 0 BLOCKED, 0 SKIP** |
| Mock fallback | disabled | smoke 以關閉 mock fallback 之 `AiGateway` 執行，回 `provider=ollama`、`costMicroUsd=0` |
| SSRF／精確 endpoint／重導拒絕 | PASS | `packages/ai/test/gateway/ollama-transport.test.ts`、`ollama-provider.test.ts`、`ollama-integration.test.ts`、`ollama-pricing.test.ts` 與 `test/rag`（含 SSRF adversarial）：19 files / 232 tests passed；`assertConfiguredOllamaUrl` 要求 origin 與管理員設定完全相同、無 userinfo／query／hash、path 不逃逸；`fetch` 採 `redirect: "error"` |
| 回應上限 | 4 MiB | 常數 `MAX_OLLAMA_RESPONSE_BYTES = 4 * 1024 * 1024`；測試 `rejects responses larger than the 4 MiB cap` 通過 |
| 預設停用 | PASS | `OLLAMA_BASE_URL` 未設時 `baseUrl === undefined`、`isAvailable() === false`；`.env.example` 中該行為註解 |
| SSRF 核心檔 | 0 變更 | `packages/ai/src/rag/safe-url.ts`、`packages/ai/src/gateway/provider-transport.ts` 相對 `797f02c` 無 diff |
| `git diff --check` | PASS | 無輸出 |

- 範圍：`origin/main...HEAD` 僅含 19 個 R2-D5 相關檔案；不含 `bf21c99`、`cff0962`；diff 掃描未發現憑證或 token 樣式字串。
- 未 push、未 merge、未 deploy；等待 t15 獨立唯讀驗收。

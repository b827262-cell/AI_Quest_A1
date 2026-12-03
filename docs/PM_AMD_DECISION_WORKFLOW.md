# PM 派工與 Pi AMD Decision

每張新派工單先走 Gate-In。已在進行的工作可用相同流程判斷下一輪的交付與審查範圍。工具使用本機 Pi 已設定的原生 classifier CLI，直接呼叫模型並將結果寫入檔案。

| 階段 | 模型 | PM 用法 |
|---|---|---|
| Gate-In | D3-flash | 依任務說明、受影響檔案及限制判斷開發路徑。單一低風險改動交一席，跨介面變更依依賴安排實作。分類模糊時檢查各領域旗標。 |
| Gate-Out | D3 與 Clef | 兩者並行讀取同一份精簡證據。D3 依條件評估殘餘風險，Clef 獨立判斷是否有阻斷。涉及授權、資料庫隱私、憑證、外部 API 或匯出時安排雙審。 |

從 repo 根目錄執行。Gate-In 的 brief 第一行以 `FEATURE_SPEC:` 開頭，後面可列出檔案與風險範疇。

```sh
node scripts/pm-amd-gate.mjs gate-in TASK brief.md gate-in.json
node scripts/pm-amd-gate.mjs gate-out TASK sanitized-diff.md objective-tests.md gate-out.json path/to/changed-file
```

Gate-Out 前凍結該任務的變更範圍，跑必要的 typecheck、lint、單元與整合測試。將實測指令、exit code、測試數與未覆蓋項目寫入 objective-tests。摘錄本次改動與關鍵邊界，刪除金鑰、token、個資、原始資料和上游錯誤字串，再存成 sanitized-diff。指令只將這兩份經人工確認的證據及版本識別交給 Pi。範圍檔案的內容在本機雜湊，請列全受審檔案，包含未追蹤的新檔。已刪除的路徑可透過摘要記錄，範圍清單使用仍存在的檔案。

Gate-Out 報告記住 HEAD、淨化差異的 SHA-256 及範圍檔案指紋。檔案在評估中改變時，重新取得測試證據後再審。輸出路徑使用新的檔名，每次判定保留各模型原始結果、延遲與 D3 的評分條件和換算公式。

模型為 Shadow Mode 的審查輔助。Clef 的拒絕機率暫以 0.20 為轉人工複審門檻。呼叫失敗、證據不足、模型有實質分歧、主要風險與路由判斷矛盾時，由 PM 檢查或交獨立 reviewer。客觀產品門檻獨立判定，發布由原有流程核定。腳本回傳 0 代表產出可讀的建議，亦包含有條件結果，回傳 1 代表需要複審。

目前本機 Pi 的原生 Gate-Out 題組偏向管理端分析、隱私和 CSV。其他領域仍由 QA 與獨立 reviewer 按功能契約審查，題組與功能不匹配時將結果視為證據不足。每輪 PM 記錄命令耗時、分類結果、是否需要人工改派及實際測試結果，累積資料後再比較整體派工與審查耗時。

學生提問可使用專用題組。以相同證據格式分別檢查登入、跨學員可見性、草稿、發布、轉存筆記及其客觀測試。

```sh
node scripts/pm-amd-student-review.mjs sanitized-diff.md objective-tests.md student-gate-out.json path/to/changed-file
```

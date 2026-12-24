# 伺服器端條件單（fork 功能）設計

> 狀態：設計第 2 版（2026-12-23），已納入獨立審查意見，尚未實作。
> 資料模型以 [`src/cond/core/model.ts`](../../src/cond/core/model.ts) 為準，本文不重複列型別。
> 標「未證實」的項目在 [§13](#13-未證實事項與確認方式)。

目標：電腦（Docker）上的引擎監看行情並送單，手機鎖屏或關閉 App 仍有效；手機負責設定、查看、暫停、取消。電腦關機、睡眠、斷網時引擎不會動作，畫面必須明講。

已確認的現況（唯讀查得）：sidecar SDK 1.8.1、`simulation=true`、`SJ_PRODUCTION=false`；web 只綁 `127.0.0.1:8080`、Basic Auth 關閉；沒有頁面開著時行情訂閱數為 0。

## 1. 重要決策

| # | 決策 | 理由 |
|---|---|---|
| D1 | 獨立容器 `cond-engine`，Node 22＋TypeScript 打包成單檔，執行期沒有 npm 套件 | 可重用約 15 個有測試的純函式模組（§3.2），Python 要重寫並永久維護兩份 |
| D2 | 與 web、sidecar 共用網路命名空間，只聽 `127.0.0.1:8091` | sidecar 只聽 `127.0.0.1:21322`（`docker-compose.yml:62,69`） |
| D3 | 共用現有 sidecar，不另外登入 | 省連線數；引擎送的單自然出現在現有委託頁 |
| D4 | 另寫 fork 自己的狀態機核心 | 上游 `execution/core.ts` 只處理價位／時間觸發，且會隨上游改變；移植它的規則與情境案例 |
| D5 | 先落盤再送單；結果不明永不自動重送；對帳只認唯一標記 | 兩家券商的下單 API 都沒有冪等鍵 |
| D6 | 第一批程式**不含**正式環境送單路徑 | 設定錯誤也送不出去；P6 才加入開關 |
| D7 | 對監看商品的退訂由引擎攔下 | 訂閱全域共用，任何頁面都能讓引擎斷行情（§6.2） |
| D8 | 手機用輪詢讀狀態，不用 SSE | HTTP/1.1 長連線有限，行情與玉山回報已佔用 |
| D9 | 上游檔案只改 `src/main.tsx` 與 `src/lib/trigger-engine.ts` 各兩行 | 其餘接點都在 fork 擁有的檔案（§10） |

## 2. 架構

```mermaid
flowchart LR
  P[手機 mobile.html] -->|/cond/| N[nginx web]
  D[桌面網頁] -->|/cond/ 風控鎖、停損停利摘要| N
  N -->|注入 X-Cond-Engine-Token| E[cond-engine 127.0.0.1:8091]
  N -->|退訂請求先問引擎| E
  N --> S[永豐 sidecar 127.0.0.1:21322]
  E -->|行情 SSE、訂閱、下單| S
  E -.->|P5 起| B[玉山 bridge esun-bridge:8090]
  E --> V[(volume cond-state)]
```

### 2.1 語言比較

| 方案 | 優點 | 缺點 | 建議 |
|---|---|---|---|
| Node/TypeScript 獨立容器 | 重用升降單位、試撮、時段、信用規則、結果分類、玉山委託轉換；vitest 與 `tsc -b` 直接涵蓋；手機共用同一份型別 | 多一個 Node 映像；記憶體估 60–90 MB（未證實） | **採用** |
| Python 標準函式庫獨立容器 | 與 bridge 同語言；記憶體較少 | 規則全部重寫，每次上游同步要對照兩份 | 不採用 |
| 併入玉山 bridge | 少一個容器 | 改動會重建連著正式環境的 bridge | 不採用 |

### 2.2 容器

- `network_mode: "service:shioaji-pro-web"`、`depends_on` web 並設 `restart: true`、`restart: always`、`init: true`、`read_only: true`、`tmpfs: /tmp`、`cap_drop: ALL`、`no-new-privileges`、非 root uid、volume `cond-state:/app/state`、沿用 `x-logging`。
- **不可改動 `esun-bridge` 區段**：改了會讓下次 `up` 重建連著正式環境的 bridge。
- `Dockerfile` 新增 `cond-engine` stage，只 COPY 打包結果；builder 要多 COPY `vite.engine.config.ts`。

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `COND_ENGINE_SEND` | `off` | `off`＝影子模式，只記錄；`simulation`＝在模擬環境送單。其他值拒絕啟動 |
| `SJ_PRODUCTION` | 同 sidecar | 引擎也讀取；**不是完全等於 `false` 就拒送** |
| `COND_ENGINE_TOKEN` | 無 | 沒設就拒絕所有 `/cond/v1/` 請求 |
| `COND_ENGINE_SIDECAR_URL` | `http://127.0.0.1:21322` | 行情與永豐下單 |
| `WEB_BIND`、`WEB_BASIC_AUTH`、`WEB_SERVER_NAMES`、`PORT` | 同 web | 判斷暴露範圍（§8.1）與 web 是否存活 |
| `COND_LIMIT_*` | §8.2 | 只能由伺服器調整 |

`COND_ENGINE_PRODUCTION_BROKERS`、`COND_ENGINE_ESUN_URL` 在第一批不存在，分別到 P6、P5 才加入。

### 2.3 網路命名空間與復原

compose 的 `depends_on.restart: true` 只在 compose 操作（例如 `up` 重建 web）時連帶重啟引擎。web 自己當掉重啟或被 `docker restart` 時，sidecar 與引擎都留在舊的命名空間，nginx 連不到它們。約 2 分鐘後兩者各自結束，由 `restart: always` 重新加入新的命名空間（細節見 [esun.md](esun.md#永豐-sidecar-與條件單引擎卡在舊的網路命名空間)）。引擎由程式自己結束，條件是：這次啟動後曾經連得到 web、連續 24 次（每 5 秒一次）失敗、沒有出場單在排隊、也沒有請求在等回應。等不及時手動恢復：

```bash
docker compose up -d --no-deps --force-recreate shioaji-server cond-engine
```

還沒恢復之前，引擎與 sidecar 仍可能互通、照樣會送單，但使用者打不開畫面、無法暫停。所以引擎每 5 秒查 `127.0.0.1:${PORT}/healthz`，**連續 3 次失敗就停止送單**（`webUnreachable`）；恢復後走缺口規則。

### 2.4 部署與回滾

- 兩支部署腳本的全容器路徑與 `-HostBridge` 路徑，都改為指定服務：`docker compose up -d --build --no-deps shioaji-pro-web shioaji-server cond-engine`。現在全容器路徑沒有指定服務（`scripts/deploy-docker.sh` 的 `action_up`、`deploy-docker.ps1:413`），會動到 bridge。
- 首次安裝時 bridge 容器不存在，腳本另外執行 `docker compose up -d --no-deps esun-bridge`；已存在（不論是否停止）就不動它，並印出目前狀態。
- 兩支腳本比照 `ESUN_BRIDGE_TOKEN` 產生 `COND_ENGINE_TOKEN`；重複執行不更換。
- web 一律盤外部署，因為會連帶重啟引擎。
- **回滾前先停引擎**：`docker compose stop cond-engine`，再回滾 web、sidecar，確認行情與畫面正常後才啟動引擎。狀態檔版本比程式新時，引擎進入安全模式，不嘗試轉換。

## 3. 程式位置

### 3.1 目錄（全部 fork 擁有）

```
src/cond/core/      純函式：model（已定案）、schema 驗證、條件判斷、狀態機、數量、出價、對帳
src/cond/server/    Node：main、http-api、access-policy、journal、epoch、sidecar-client、feed、dispatcher
src/cond/testing/   假 sidecar、情境執行器與 JSON 案例
src/cond/client/    瀏覽器：api、store（輪詢）、risk-lease、exit-digest、exit-guard、pin-quotes
src/mobile/components/cond/  手機畫面（延遲載入）
vite.engine.config.ts        SSR 單檔打包與 alias
```

`src/**` 已在 `tsconfig.app.json` 與 vitest 範圍內。伺服器測試檔加 `// @vitest-environment node`。以測試檢查匯入方向：`core` 不匯入 `server`、`client`；瀏覽器只匯入 `core/model` 與 `core/schema`。

### 3.2 重用的上游純函式

- 直接用：`odd-lot`、`warrant-rules`、`trial-frame`、`contract-market`、`display-book`、`trigger-credit`、`stock-exit-cond`、`conditional/session`、`order-refusal`、`order-outcome`、`order-status-label`、`working-order-quantity`；P5 加 `esun/order-mapping`、`esun/report-adapter`。
- 要切掉依賴：`ticksize`、`limit-state` 的完整閉包有 79 個模組。以 alias 把 `tick-bands`、`server-info-store`（必要時 `shioaji`）換成引擎自己的實作後剩 7 與 17 個。
- 不可用：`risk.ts`（頂層使用 `window`）、`trigger-engine.ts`、`bracket.ts`。
- 測試檢查打包產物不含 `react`、`localStorage` 寫入與頂層 `window.` 存取。

## 4. 狀態

狀態分成兩個維度，不可混用：

- **Plan 狀態**（`PlanStatus`、`PLAN_TRANSITIONS`）：條件目前在做什麼。
- **委託累計狀態**（`DispatchStatus`＋`OrderProgress`）：送出結果與成交、刪單、終結。

### 4.1 Plan

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> armed: arm 且 digest 相符
  armed --> paused: 使用者／全部暫停
  armed --> held: 環境不符／行情中斷／衝突
  paused --> armed: 恢復且未穿價
  held --> armed: 原因消失且未穿價
  armed --> needsConfirm: 先問我／缺口後穿價／護欄外
  paused --> needsConfirm: 恢復時已穿價
  held --> needsConfirm: 恢復時已穿價
  armed --> suspended: 另一腳已送出
  suspended --> armed: 另一腳未成交並終結
  suspended --> needsConfirm: 另一腳結案為沒有送出
  suspended --> cancelled: 另一腳全部成交
  armed --> firing: 條件成立並已落盤
  needsConfirm --> firing: 使用者確認
  firing --> needsConfirm: 出場單確定未送出或被拒
  firing --> done: 全部 leg 終結
```

`armed`、`paused`、`held`、`suspended`、`needsConfirm` 都可以取消或到期。`firing` 不可回到 `armed`，每個 Plan 最多觸發一次。`suspended` 到期或取消時只結束這一腳，不影響已送出的另一腳。

### 4.2 委託

- `OrderProgress` 以 max／or 合併：成交量、刪單量只增不減，`terminal` 不可改回。早到的回報、送單回應、委託清單不論順序，結果都相同。
- **早到回報**：標記相符的回報先於送單回應到達時，直接記為 `accepted`；之後的回應只補欄位。
- **接受後才拒絕**：`accepted` 之後收到拒絕回報 → `terminal`、`terminalKind: refusedLater`；出場單轉 `needsConfirm`。
- **對帳後直接終結**：`unknown` 對上的委託若已全部成交或刪除，直接套用該列並進入 `done`。
- **先前判斷被推翻**：`notSent`、`refused`、`closedNotSent` 之後出現標記相符的委託 → 改為 `accepted`、重算保留帳、警示 `lateOrderFound`。
- `closedNotSent`（使用者結案為沒有送出）時，另一腳轉 `needsConfirm`，不自動恢復監看；標記仍監看到當日收盤。

### 4.3 唯一鍵

`IntentKey = planId#attempt#legNo`。審查建議 `(planId, legNo)`，這裡多一段 `attempt`：出場單確定未送出後，使用者可以在手機確認再送一次，需要新的鍵才能與前一次區分。`attempt` 只在使用者確認時加一，自動流程永遠是 1，所以「自動最多送一次」仍由唯一鍵保證。`prepare()` 一開始就取走待送標記，沒有送成也不能再用同一次觸發或確認。同一次觸發的全部 leg 在同一筆 journal 產生；leg 送出中途失敗，其餘照送，各自記結果。

### 4.4 刪單

使用者在條件單頁刪單（`cancelOrder`）。只能刪引擎送出、已對上、`tradeId` 屬於目前 instance、還沒終結的委託；同一個 intent 同時只有一筆進行中。全部暫停時仍可刪單。

- 順序：`cancel(prepared)` 落盤 → 伺服器回報 `dispatchStarted` 並落盤 → 確認 journal 內狀態是 `dispatchStarted` 才呼叫券商。期間委託已終結或換了 instance → `notSent`，不送出。
- `accepted` 只代表券商收下請求。`confirmed` 只由回報或委託清單證明委託已終結；收盤後推定的失效不算。
- 結果 `refused`、`notSent`、`unknown` 之後，使用者可以再刪一次（重複刪單不會多成交）；引擎不自動重試。
- 重啟時 `prepared` → `notSent`、`dispatchStarted` → `unknown`。

### 4.5 清除

換日後第一次時鐘事件，清除結束超過 30 天（`PRUNE_AFTER_MS`）的條件，連同 intent、保留帳、刪單紀錄，寫入一筆 `pruned`，重播結果相同。有不明委託、委託未終結、標記仍在監看期內或 `plan.alert` 還沒看過的不清。

### 4.6 組合（後期實作，型別已定）

- **AND**：任一為假 → 假；沒有假但有不知道 → 不知道；全部為真才觸發。瞬間條件成立後維持 `latchSec`（預設 5 秒）。任一條件為「先問」就整組先問。
- **OCO**：一腳落盤的同一筆 journal 內把另一腳設為 `suspended`。
  - 停利限價單在場上時停損觸發：`cancelling`（送刪單）→ 確認委託已終結 → 重讀成交量 → 以剩餘量送停損。刪單期間成交的量要扣掉；剩餘 0 就結束。
  - 刪單結果不明或 5 秒內沒有確認 → 不送停損，轉 `needsConfirm`（`cancelUnknown`），避免兩邊都成交。
- **進場後自動帶停損停利**：以進場累計成交量建立子 OCO。子單已觸發後才到的成交列為 `lateFill`，不自動加送。
- **分批**：2～5 個 Plan，各自觸發一次，共用總量上限。

## 5. 條件判斷規則

共通前提，任一不符就是「不知道」：

1. 行情連續性剛核對過（§6），且資料屬於目前交易日與時段。
2. 試撮的 tick 與五檔一律忽略，並清空持續秒數與滾動窗口。
3. 時間用行情自帶時間判斷先後，持續秒數用單調時鐘。
4. 暫停交易：合約的 `trading_suspended` 為真 → 不判斷也不送（`suspended`，時間條件也一樣）。讀不到（`null`）不可當成沒有暫停；不論標示為何，盤中五檔兩側全空且超過 60 秒沒有成交，都推定為暫停。官方文件另有 `suspend` 欄位，但前端型別（`src/lib/types/market.ts`）沒有，實際是否送出**未證實**。
5. **行情證據 15 秒有效**：最近 15 秒內沒有收到該商品的行情，也沒有核對過行情仍連續，就是不知道（`feedDown`），並清空持續秒數與窗口。所以伺服器至少每 5 秒要送一次 `feedVerified`。**五檔另外要求**快照的最佳買賣價量與手上一致（`bookFresh`）；訂閱清單只表示「想要訂閱」，不足以證明久沒變動的五檔仍然有效。快照不一致或讀不到，15 秒後就是不知道。

| # | 條件 | 成立 | 不知道或先問 | 批次 |
|---|---|---|---|---|
| 1 | 某價位委買／委賣量 ≥ 或 ≤ N，持續 S 秒 | 價位在五檔內、量符合並持續 S 秒 | 見 §5.1 | 一 |
| 2 | 某價位掛單量 W 秒內減少 X% | (窗口最大量 − 目前量) ÷ 最大量 ≥ X%，且最大量 ≥ 基準量（預設 50 張） | 見 §5.1；至少兩次觀察 | 一 |
| 3 | 五檔委買÷委賣總量 | 兩側總量都 > 0 時計算；價格 0 的市價檔不計 | 任一側全空為不知道 | 一 |
| 4 | 到價／突破／跌破 | 到價只看目前在哪一側；突破、跌破要先看過另一側 | 還沒看過另一側：等待 | 一 |
| 5 | 漲跌幅 | (`close` − 參考價) ÷ 參考價 | 參考價不是當天的為不知道 | 一 |
| 6 | 移動停利 | 先到啟動價，再從極值回落 | 缺口期間只在 tick 的 `high` **大於缺口前已知的當日 `high`** 時才採用；補完已回落 → 先問 | P3 |
| 7 | 漲停或跌停打開 | 先確認鎖住，再出現非漲停（跌停）成交 | 沒看過鎖住不成立；只開放股票 | P3 |
| 8 | 單筆大單 | 單筆量與內外盤符合 | 無法判定內外盤不成立 | P3 |
| 9 | 短時間爆量 | W 秒內累計 ≥ N | 窗口內有缺口為不知道 | P3 |
| 10 | 創今日新高／新低 | 目前成交價**等於**當日 `high`，且高於基準 | 每個交易日重設基準；開盤第一筆只用來建立基準 | 一 |
| 11 | 站上或跌破均價 | 先看過另一側再穿越 | `avg_price` ≤ 0 為不知道 | P3 |
| 12 | 收盤前自動出清 | 到時間（股票預設 13:20） | 庫存讀不到 → 先問 | 一 |
| 13 | 指定時間 | 到時間後 60 秒內 | 逾時 → 先問，不補送 | 一 |
| 14 | 當日總量 ≥ N | `total_volume` | 期權夜盤起算點未證實，先只開放股票 | 一 |
| 15 | 看大盤或其他商品 | 條件的商品與下單商品不同；套用 4、5、10、14 | 指數只開放 4、5 | P3 |
| 16 | 持倉損益 | 以成本與最新價估算毛損益 | 庫存逾 60 秒未更新為不知道 | P3 |

停損範本一律用「到價 ≤」，不用「跌破」。跌破要先看過另一側，設定時已在停損價之下就不會觸發。

### 5.1 掛單量條件

| 價位在哪裡 | 判斷 |
|---|---|
| 在五檔內 | 正常比較 |
| 優於最佳一檔（委買高於最佳買價、委賣低於最佳賣價），非試撮且有真實最佳價 | 可確知沒有掛單。「≤ N」與「減少 X%」視為成立，但只**先問**（`levelEmpty`）；「≥ N」為不成立 |
| 比第五檔更差 | 不知道 |
| 那一側全空，或只有市價檔 | 不知道 |

對使用者的承諾是「不在五檔內不會觸發送單」，所以第二列永遠不自動送，即使條件設為直接送單。建立時顯示警告 `askWhenEmpty`。

**持續秒數到期**：五檔沒變動就不會推送，舊資料撐到期滿不能算成立。到期後必須符合其一：

- 到期後收到新的五檔，且仍符合；或
- 引擎核對到訂閱存在，且到期後取得的快照（`/api/v1/data/snapshots`）最佳買賣價量與手上五檔一致。快照只有最佳一檔，因此只用來證明五檔沒有過時。

5 秒內兩者都做不到 → 不知道（`staleBook`），持續秒數重新計算。

### 5.2 跨日

- 午夜換日後到券商更新合約（`update_date`）之前，參考價讀不到是正常的：開盤前維持監看，不改變狀態。09:00 後仍讀不到 → `held(referenceChanged)`；讀到之前一律不判斷，第一筆成交比時鐘事件早到也一樣。
- 指定日期的條件在每個交易日開盤前重讀合約。參考價與引擎記錄的前一日收盤不同（除權息），或沒有記錄到前一日收盤 → `held(referenceChanged)`，使用者確認價位後才恢復。
- 沒有推播，所以除權息日的停損在使用者確認前沒有保護。建立跨日條件時要說明這一點。

## 6. 行情保證

### 6.1 查證結果

- 訂閱整個 sidecar 共用，不分連線或分頁（`src/lib/quote-ownership.ts:136`）。
- 每日約 08:22 維護會默默丟掉全部訂閱，SSE 不斷線（`src/lib/stream.ts:1256`）。
- 訂閱上限：官方限制頁寫 200 個，repo 的 `docs/design/option-chain-range.md` 寫文件未載明；以官方頁為準。選擇權 T 字頁尖峰約用 192 個，引擎的補訂可能因此失敗。
- `/api/v1/monitor/subscriptions` 支援 `type`、`search`、`limit`、`offset`。回應的 `partial` 或 `unavailable` 為真時，結果是**不知道**，不可當成沒有訂閱，也不可據此補訂。

### 6.2 三層做法

1. **引擎核對**：每 5 秒讀訂閱清單，確定缺少才補訂（每 5 秒最多 40 筆）。同時看 `/health` 的 `last_maintenance`、`session_recovering`，`/info` 的 `instance_id` 與 `simulation`，以及 SSE 心跳（75 秒沒動靜視為斷線）。
2. **攔下退訂（第一批採用）**：nginx 把 `POST /api/v1/stream/unsubscribe` 先交給引擎。
   - 商品正在監看 → 引擎回與 sidecar 相同格式的成功，不轉送；不在監看 → 轉給 sidecar 並回傳原結果。
   - 引擎連不到或逾時（連線 1 秒、讀取 3 秒）→ nginx 改送 sidecar，現有功能不受影響。
   - 採用理由：另外兩層只能縮短缺口，這層能避免最常見的成因（使用者關頁面或換商品）；約 25 行，全在 fork 擁有的檔案；涵蓋手機、桌面與所有分頁。代價是退訂多一段轉送，條件結束後訂閱會留到每日維護才清掉，最多 20 檔。
   - 不涵蓋：不經 nginx 的程式（原生桌面 App、開發伺服器）。
3. **瀏覽器釘住**：建立條件後、離開頁面前，先以 `pinQuote()`（`src/lib/quote-ownership.ts:258`）釘住該商品，再由引擎的 `watched` 清單維護。**讀不到引擎清單時保留現有釘住**，只有明確讀到「不再監看」才放開。

**訂閱狀態不知道**（清單 `partial`、讀不到）又連續 45 秒沒有收到該商品任何行情 → 開啟訂閱缺口（日誌 `subscriptionSilent`）並重新訂閱，收到行情或在清單看到才結束。只在 09:00–13:30、連線正常時計時；清單可讀且看得到訂閱的冷門股不受影響。重新訂閱每 45 秒最多一次，重複訂閱沒有副作用。

**連線**：SSE 10 秒內沒有收到回應標頭就重連。單一事件處理失敗只記錄事件種類（`streamMessageFailed`，同一種每分鐘一次）並讀下一則；內容無法解析（單行過長）才重連。

補訂連續 3 次失敗 → `held(feedDown)`。引擎只在條件結束後才停止監看，不主動退訂。

### 6.3 缺口

| 優先 | 缺口 | 起算點 | 處理 |
|---|---|---|---|
| 1 | `instance_id` 改變、引擎重啟 | 最後一次確認正常的時間 | 進場、出場都先問；委託 id 失效（§7.4） |
| 2 | 每日維護、電腦睡眠（計時器跳動超過 15 秒） | 同上 | 依時間長短 |
| 3 | 訂閱消失 | 最後一次核對到訂閱存在的時間 | 依時間長短 |
| 4 | SSE 斷線或心跳逾時 | 最後一筆事件 | 依時間長短 |
| 5 | 暫停或環境不符後恢復 | 暫停時間 | 出場也先問，因為是使用者停下來的 |

缺口持續 15 秒以上，條件轉 `held(feedDown)`；更短的只停止判斷。

**長度只計交易時段**（平日 09:00–13:35）。所以 08:22 維護、收盤後到開盤前的重啟與 sidecar 換程序，不會讓開盤的停損變成先問；跨過交易時段的重啟、換程序仍然先問。

- 起算點：伺服器每次核對到行情完整就更新狀態目錄的 `last-good`，重啟後由此起算，不用日誌時間。
- 盤外自動解除的 `held`，若停下後沒有任何成交，不加恢復缺口。盤中解除的照舊，使用者手動恢復的一律先問。
- 含手動恢復的缺口在判斷完之前寫入 journal（`unjudgedGap`，`Plan.unjudgedGap`；舊紀錄沒有這個欄位，視為沒有），所以盤外再重啟，隔天開盤仍會先問。
- 重啟前就 `held` 而且跨過交易時段的，恢復後先問。
- 沒有假日行事曆：平日休市會被當成交易時段，結果是多問，不是多送。
- 「跌破」「突破」從 snapshot 還原後，不確定是否看過另一側，開盤已穿價時仍可能先問；停損範本用「到價」，不受影響。

**缺口結束後讀一次快照**，以最新價與當日總量補上最後成交。否則缺口中穿價、之後又沒有新成交時，會一直等下一筆。快照的總量小於手上的成交 → 太舊，立即重排；讀取失敗則等下一次核對（5 秒）。兩次讀取至少隔 1 秒。期間收到新的成交就不需要。

**過時的成交**：行情時間比本機慢超過 10 秒（先扣掉近 20 筆的最小時差，所以時鐘固定偏差不受影響）→ 不用來觸發，改讀快照證明目前價。已在等快照時，後來的過時成交不會讓正在讀的快照作廢；只有新的缺口結束才需要更新的快照。五檔的快照核對只在 09:00–13:30 做。

多種缺口重疊時，時間取聯集，規則取優先順序最高的。恢復後等第一筆非試撮成交再判斷：

- **已穿價，進場** → 一律先問，不論缺口多短。
- **已穿價，出場，缺口 ≤ 60 秒**（優先 2～4）→ 可自動送出，但數量與護欄必須以缺口結束**後**才開始查詢的庫存與行情重算；讀不到就先問。
- **已穿價，出場，缺口 > 60 秒** → 先問。
- **未穿價** → 繼續監看。

判斷一律偏保守（多問，不多送）：

- 恢復後的資料必須**晚於**缺口結束時間才算數，同一毫秒到達的不算；重算用的庫存同樣要晚於缺口結束才開始查詢。
- 缺口尚未判斷完又有新的缺口，合併計算，期間的長度也合併。
- `atTime` 與其他條件用 AND 組合時，到時間 60 秒後才湊齊 → 先問（`lateTime`）。

瞬間條件（跌破、創新高、減少 X% 等）恢復後重新建立「看過另一側」與基準。跌破類的比較方式：缺口前在另一側、恢復後第一筆已在這一側，視為缺口中穿價，套用上面的規則；缺口前還沒看過另一側，就繼續等待。

### 6.4 環境與帳戶

`env` 是執行券商的環境。不符或未知 → `held(envMismatch)`，不送單、不改條件；切回來走缺口規則。`instance_id` 改變時另外全部暫停（§7.2）；例外是在平日 09:00–13:35 以外、而且沒有任何未結或不明的委託：這時沒有錯過成交，也沒有失效的委託編號，全部暫停只會讓隔天的停損失效。

**合約資料**：開盤後讀到的不是當日的 → 立即 `held(referenceChanged)`；一直讀不到的 → 15 秒後 `held(referenceChanged)`（剛啟用、剛重啟時稍等，不閃一下暫停）。沒有合約資料時不判斷條件，讀到後走缺口規則。盤外讀不到是正常的，維持原狀。

`/info` 只是太久沒讀（超過 2 秒）不算環境不符：觸發流程留在原處並重讀，30 秒內仍讀不到才轉 `needsConfirm`。

## 7. 送單

### 7.1 時段

股票只在 09:00–13:30，且當天已有非試撮成交時可送。

- 13:25–13:30 只收限價 ROD。市價出場改以跌停價（回補為漲停價）限價送出，建立時先說明；市價進場轉 `needsConfirm`。
- 13:30 收盤成交才觸發的條件：今天已無法送出 → `needsConfirm`（`closingTrade`），期限延到下一交易日 13:30，畫面註明「下一個交易日開盤後才能確認」。盤後不開放確認，避免變成預約單。
- 當日條件在 13:30 之後保留 5 分鐘（到 13:35）才到期，讓晚到的收盤成交仍能觸發並轉為需要確認。
- 回應為預約單（`unbookedKind` 為 `reserved`，`src/lib/order-status-label.ts:41`）→ 立即警示 `reservedOrder`，並在畫面提供刪單。

### 7.2 送出順序

單一送單佇列，出場優先。

1. **先做完所有非同步讀取**：`/info`（2 秒內有效；其他讀取做完後若已超過 2 秒才重讀）、委託清單（`refresh: false`，逾時 1 秒）、庫存（只有出場，最多等 3 秒）。
   - **出場**：逾時時用手上**當天**最近一次的庫存與清單繼續，不耽擱停損；前一天的不拿來決定賣出數量。當天還沒讀到過庫存，或行情中斷後還沒重讀到時，條件留在觸發流程繼續等，觸發後滿 15 秒仍沒有才轉 `needsConfirm`（`positionUnknown`）。
   - **進場**：不讀庫存（用不到）；讀不到委託清單 → `needsConfirm`（`ordersUnreadable`）。
   - 庫存請求本身的逾時是 15 秒，晚到的結果照樣併入；進行中的那次超過 2 秒就不再擋住下一次讀取，較舊的結果不會蓋掉較新的。出場送出前，手上的委託清單是 0.3 秒以前開始讀的就重讀（這次流程剛讀失敗的除外），而且一律用最晚開始讀的那份；較早開始、較晚回來的用來對帳，並補上較晚那份沒有的委託，避免漏掉剛掛出的賣單。2026-12-24 開盤後，模擬環境常要 2～12 秒以上才回；當時逾時 2 秒而且進場也要庫存，4 筆買進因此都停在先問。
   - 觸發後 30 秒內 `prepare()` 沒有回來，同樣轉 `needsConfirm`，之後才到的 `prepare()` 不送。
2. **同步重查所有閘門**（`core.prepare()`，中間不可有 `await`）：`rev`、Plan 狀態、全部暫停、風控鎖、有效期、時段、`SJ_PRODUCTION`、`simulation === true`、`instance_id`、帳戶、世代編號、web 是否存活、瀏覽器衝突、上限、數量與護欄。
   影子模式（`COND_ENGINE_SEND=off`）在這一步結案：記錄會送出的內容，`done(shadow)`，釋放保留，不進入送單佇列。「先問我」也能走完確認流程，結果同樣只有紀錄。
3. 同步寫入 `intentsPrepared`（全部 leg、保留帳、OCO 另一腳）並 fsync。
4. 等待送單速率；等待中仍可被取消或暫停。
5. 再查一次閘門，同步寫入 `dispatchStarted` 並 fsync。
6. fsync 後再查一次全部暫停、環境與世代編號，**立刻**送出，只送一次。這一刻才被擋下時，記 `notSent`。
7. 寫入結果。回應期間 `instance_id` 改變 → 全部暫停（`instanceChanged`，例外見 §6.4）。

第 5、6 步使用同步寫入，中間不會插入其他請求。暫停與取消 API 遇到已進入 `dispatchStarted` 的條件，回 `ALREADY_DISPATCHED` 或列入 `alreadyDispatched`，不可顯示成「已取消」。

journal 寫入失敗 → 不送出，進入安全模式（恢復方法見 §8.4）。

### 7.3 結果

| | 永豐（第一批） | 玉山（P5） |
|---|---|---|
| 下單 | `POST /api/v1/order/place_order`，`{ contract, stock_order: {..., account} }`（`src/lib/shioaji.ts:1108-1135`） | `POST /esun/orders/place`，`{ payload, expected_environment, expected_account }`（`server/esun_trade_server.py:5130`） |
| 刪單 | `POST /api/v1/order/cancel_order`，`{ trade_id }`（`src/lib/shioaji.ts:1410`），`trade_id` 必須屬於目前的 instance | bridge 的刪單端點 |
| 逾時 | 10 秒 → 不明 | 15 秒 → 不明 |
| 確定失敗 | `Failed`；`classifyHttpOrderError` 判為未送出；400 明確拒絕 | `rejected`、`not_sent` |
| 不明 | `order-refusal.ts:16` 的代碼、408、409、5xx、讀不到回應 | `unknown`、502、504 |
| 標記 | `custom_field`＝`c`＋5 碼 base36，每個 intent 唯一 | 沒有：委託列的 `user_def` 為空，只能由使用者指定 |

分類一律呼叫 `order-outcome.ts`、`order-refusal.ts`，不重寫。

**對使用者的承諾**：出場單確定未送出或被拒，一律轉 `needsConfirm` 並列在「需要你處理」，不靜默結束，也不自動重試。進場單則直接結束並留下紀錄。

- **沒有全部成交**：出場單終結（收盤失效、在委託頁或券商端刪單、部分成交後終結）但成交不足 → `needsConfirm(exitUnfilled)`，期限到下一個交易日收盤。只有使用者從條件單頁刪單（`cancelOrder` 且已確認）才直接結束。
  - 確認時只送剩餘量；「全部可賣」以曾經送達券商的那一筆為準，不包含之後買進的。
  - 刪單回報不含數量：委託清單還沒說明成交與刪除各多少時不可確認，沒有時間上限，避免多賣。15 秒後仍沒有說明就用 `refresh: true` 更新清單（§7.4 第 6 點）。
- **成交不明**：委託在場上時電腦睡眠或回報漏失，收盤後不能直接當成沒有成交。
  - 14:30 後伺服器先用 `refresh: true` 對帳。更新後的清單已終結或仍掛著的，成交量視為確定：全部成交 → 結案，不足 → `exitUnfilled`。
  - 14:35 仍沒有交代 → 委託記為 `expired`，出場 `needsConfirm(unknownOutcome)`，進場結束並設定 `alert(unknownOutcome)`。
  - 這時不可確認剩餘量，`confirm-offer` 會說明原因：請使用者到委託頁核對，已全部成交就取消條件，沒有就取消後重新建立。委託已有編號，不適用「指定是哪一筆」的 `resolve`。
  - 之後成交回報或更新的清單有了交代，自動改為結案或 `exitUnfilled`。隔天的清單不含前一天的委託，不能當成沒有成交的證明。
  - 等待確認時剩餘的成交才到 → 自動結案。
- **被拒就是被拒**：被拒的委託仍會出現在清單與回報，不改成 `accepted`，也不算「後來出現」。接受後才被拒（`refusedLater`）計入連續被拒的筆數。
- **判定未送出、後來卻出現的委託**：設定 `plan.alert(lateOrderFound)` 並列入需要處理，使用者按「我知道了」（`acknowledge`）才清除。為此，只要有未終結、不明、或當天判定未送出的委託，該帳戶就持續讀取，即使條件已結束。
- **確認後被擋下**：回 `CONFIRM_BLOCKED`，`detail.reason` 是原因代碼，條件仍停在待確認。

### 7.4 對帳

啟動順序：取得世代編號 → 載入 journal → `prepared` 記為 `notSent`、`dispatchStarted` 記為 `unknown` → 讀環境、帳戶、委託、庫存 → 對帳 → 補訂 → 缺口檢查 → 開始判斷。`prepared` 可判定未送出，前提是第 5 步一定先落盤才呼叫券商。

1. **只有唯一標記相符才自動接上**（同 `src/lib/odd-spread-reconcile.ts:5-12`）：標記、商品、帳戶、方向、單位相同，且恰好一列。
2. 內容相同只列為候選，由使用者指定。標記不同的列不列候選；標記空白的列可以列候選，但不自動採用。
3. 使用者結案「沒有送出」後，仍監看該標記到當日收盤。
4. **委託 id 綁 `instance_id`**：換 instance 後舊 `tradeId` 失效，以標記加 `seqno`／`ordno` 接回；接不回就不可刪單，請使用者到委託頁處理。
5. **去重**：成交用 `帳戶｜交易日｜ordno｜exchange_seq`（`fillKey`），回報另以 `event_id` 去重。成交先到、`ordno` 還不知道時先暫存。
6. **對帳不可擋停損**：
   - 先用回報與 `refresh: false`；送出後 15、60 秒仍不明才用 `refresh: true`，之後每 5 分鐘一次到收盤。
   - `refresh: true` 期間 sidecar 會讓新委託等待，等不到就回未送出（`src/lib/order-outcome.ts:55-56`）。所以它與送單共用同一個排程，有待送出場單時不啟動，也不在 13:15 到 14:30 啟動。
   - 成交沒有交代的委託（§7.3）：14:30 後到隔天 08:30 前立即對帳，刪單後沒有數量的 15 秒後對帳；之後每 2 分鐘一次，每筆委託最多 10 次。
   - 剩餘風險：已開始的 `refresh: true` 無法中止，瀏覽器按「更新委託」也有相同效果。這時出場單可能得到未送出，轉 `needsConfirm`。

### 7.5 保留帳

`可送量 = 庫存快照 − 引擎保留 − 其他來源的在途同方向委託`

以委託為單位，每個 intent 只佔一列（`ReservationEntry`），數量以股計：

- **未對上委託**（含不明）：保留全量。
- **已對上**：保留委託清單的剩餘量；這筆委託從「其他來源」扣除，不重複計算。
- **已成交**：成交量繼續保留，直到庫存快照反映為止。判斷方式是快照的**開始查詢時間**晚於成交到達時間加 1 秒。券商在成交後約 0.5 秒內仍可能回舊庫存（`src/lib/trigger-engine.ts:2014-2015`），開始時間較早或太接近的快照不可用來釋放。瀏覽器現有做法是持倉數量改變或逾時就釋放（`src/lib/conditional/exit-intent.ts:112-118`），引擎不採用逾時釋放。
- 其他來源：委託清單中沒有對上任何 intent 的同方向有效委託。

其他規則：

- **看不懂的庫存列**（信用別、方向或數量異常）→ 該商品整檔視為讀不到，不補 0；連商品代碼都沒有 → 該帳戶全部不補 0。
- **庫存突然變成 0**：上一份大於 0、又沒有對應方向的成交回報 → 至少隔 1 秒再讀一次，仍是 0 才採用。觸發流程會等這次確認，確認前不用較早的庫存送出，等不到就先問。
- **觸發前讀到的 0**：可能早於之後的買進，不可據此結束停損；要有觸發後才開始的讀取也是 0，才以 `noPosition` 結束。
- **讀了超過 2 秒而且途中有成交**：不知道內容是成交前還是成交後，不採用，沿用上一份並扣除成交。
- **讀取次數**：成交以外的回報只讀委託清單。庫存查詢至少間隔 1.5 秒，期間的查詢沿用剛讀到的內容（期間有成交則等到可以再讀）；出場送單前一定重新讀取。
- 庫存以 `Share` 單位讀取（`/api/v1/portfolio/position_unit`），**不用 `yd_quantity` 判斷可賣量**。
- 同一部位可以有多個出場條件（例如到價停損加收盤出清），建立時共用保留量，不逐筆扣除；送出時才各自佔用，合計送出量不超過庫存。
- 觸發時不足 → 改送可用量並記錄。庫存為 0 → 結束並說明（`noPosition`）；庫存大於 0 但被其他賣單占用、一張都不能賣 → `needsConfirm`（`positionOccupied`），不可結束；只剩零股 → `needsConfirm`（`exitNotSent`）；庫存讀不到 → 依 §7.2 第 1 步等待，之後 `needsConfirm`。
- **第一批只送整張**。2,500 股只賣 2 張，建立時以 `oddSharesNotSold` 明示 500 股不會賣出，並要求勾選。
- 不能當沖的股票，當天買進的部分今天賣不出去，建立時警告（`noDaytrade`）。

## 8. 安全

### 8.1 存取控制

- nginx 新增 `location ^~ /cond/`（以 `/esun/` 為範本，`deploy/nginx.conf.template:138`）：跨來源與跨站回 403、非 JSON 寫入以 `$shioaji_pro_api_bad_type` 擋下（`/esun/` 沒有這條，要另外加）、`limit_except GET POST`、本文 64 KiB、清除 `Authorization` 與 `Cookie`、注入 token、`no-store`。未知 Host 已由預設 server 回 444。
- `location = /api/v1/stream/unsubscribe` 要重複 `/api/` 的全部檢查與標頭，因為精確比對的 location 不會繼承。
- `Dockerfile:145` 的 `NGINX_ENVSUBST_FILTER` 加入 `COND_ENGINE_UPSTREAM`、`COND_ENGINE_TOKEN`。
- 引擎依序檢查：Host 允許清單 → token（`crypto.timingSafeEqual`）→ `Sec-Fetch-Site`／`Origin` → 方法、`Content-Type`、`Content-Length` → schema。未知欄位、非有限數字、過長字串一律 400。
- **暴露範圍**：token 由 nginx 注入，不是使用者登入，打得開網站的人就能操作。
  - `WEB_BIND` 不是 loopback 且 `WEB_BASIC_AUTH=off` → `arm`、`resume`、`resume-all`、`confirm`、`resolve` 回 `EXPOSURE_BLOCKED`；只能查看、暫停、取消、刪單。
  - 只綁 loopback 但經 Tailscale 或 Caddy 轉送時，引擎無法從 `WEB_BIND` 得知。**能連到 tailnet 該主機的所有裝置與使用者都能操作條件單。** 狀態頁在 `WEB_SERVER_NAMES` 不為空時顯示這段說明，並建議設定 Tailscale ACL 或 Basic Auth。
- `confirmDigest` 綁定 plan、`rev`、環境、`instance_id`、數量與價格範圍，30 秒有效且只能用一次。確認時最新價超出範圍 → 重新取得。
- 日誌只寫 plan id、狀態、原因代碼；不寫帳號、姓名、身分證字號、token 與券商原始回應。狀態檔權限 0600，帳戶只存雜湊與末三碼。

### 8.2 模擬環境的硬性保護

三道都要通過，任一不符就不送：

1. 引擎的 `SJ_PRODUCTION` 完全等於 `false`。
2. 送出前 2 秒內的 `/info`：`simulation === true`，且 `instance_id` 與 intent 記錄的相同。
3. 程式沒有正式環境送單路徑：`SendMode` 只有 `off` 與 `simulation`，`env` 為 `production` 的 Plan 在建立時就被拒絕。

### 8.3 上限

| 項目 | 預設 | 超過時 |
|---|---|---|
| 每筆數量 | 整股 10 張（零股 999 股、期權 5 口，後期） | 拒絕建立 |
| 每筆進場金額 | 100 萬元 | 拒絕建立；觸發時 → `needsConfirm`。**出場不看金額**：高價股 1 張就可能超過，出場已受庫存與張數限制 |
| 每日進場 | 20 筆、300 萬元 | `needsConfirm` |
| 每日出場 | 硬上限 200 筆 | `needsConfirm` 並明顯警示 |
| 同商品 60 秒內 | 3 筆 | `needsConfirm` |
| 啟用中條件／監看商品 | 30／20 | 拒絕建立 |
| 指定日期最長 | 30 天 | 拒絕建立 |
| 進場價格護欄 | 觸發價 ±2% | `needsConfirm` |
| 出場價格護欄 | 漲跌停 | 使用者收窄時提示「停損可能因此不送」 |

- 每筆數量是硬上限：「全部可賣」觸發時超過 → `needsConfirm`，使用者確認也不能超過。每筆金額、筆數與頻率上限，使用者確認後可以超過。
- 連續 3 筆被拒或 2 筆不明 → **只停止進場**（`entryStopped`）。出場照常送出，並在清單頂部明顯警示。使用者按「恢復全部」後解除。
- 全部暫停會寫入 journal，重啟後仍然暫停；不會刪除已在券商的委託，畫面附上委託頁連結與刪單。
- 行情時間與本機時間差超過 5 秒 → 時間條件 `held(clockBad)`。

### 8.4 持久化與單一實例

- `journal.jsonl` 只附加，每行含序號、世代編號與檢查碼；超過 5 MB 或每日收盤後寫 snapshot（暫存檔 → fsync → rename → fsync 目錄）再輪替，保留 30 天。
- 輪替時刪不掉過期的封存檔：只記 `archivePruneFailed` 警告，下次再試，不進入安全模式。封存檔不影響目前的紀錄。
- 最後一行不完整 → 捨棄。中段損毀、序號不連續或版本較新 → **安全模式**：停止判斷與送單、只能查看，並列出「可能失去保護的部位」（最後已知有出場條件或在途出場單的部位）。
- **單一實例鎖放在 volume**：啟動時以 `O_EXCL` 建立 `epoch/<N+1>`，成功者取得世代 N+1。每次寫 `intentsPrepared` 與 `dispatchStarted` 前，確認沒有更大的編號，否則立刻停止。新實例取得編號後等 15 秒（大於送單逾時）才開始送單。只靠埠號不夠，因為兩個實例可能在不同的網路命名空間。
- 假日沒有行事曆：以「今天有真實成交」判斷開市。

**安全模式怎麼恢復**

安全模式在程式執行期間不會自動解除（避免帶著不確定的紀錄送單），容器也不會因此重啟。期間條件單沒有保護作用。

1. **先到券商查今天的委託與成交**，找出引擎已經送出的委託：它們可能還有效或已經成交，只是結果沒有記錄到。確認之前不要手動下單，也不要另外設定停損停利，否則同一個部位可能賣兩次。
   查清楚後，還沒有保護的部位再到券商或用瀏覽器的停損停利處理。
2. 看原因：`docker compose logs --tail 200 cond-engine`，找最後一筆 `safeMode` 或 `journalCorrupt`。
3. `writeFailed`（寫檔失敗，多半是磁碟滿了）：清出磁碟空間，再執行 `docker compose restart cond-engine`。沒寫完的最後一批會被捨棄，這只代表引擎沒有採用它；如果那一批是送單的結果，委託已經在券商，重新啟動後會顯示為結果不明，請依步驟 1 查到的結果處理。
4. `superseded`（另一個引擎接手）：執行 `docker ps`，確認只有一個 `cond-engine`，再重新啟動它。
5. `journalCorrupt`：重新啟動沒有用。`version` 是紀錄的版本比程式新，部署回較新的版本即可；其他原因是檔案損毀。
   **不要刪除 `cond-state`**：裡面有條件、委託紀錄與暫停狀態。先停掉引擎並備份這個 volume，再決定怎麼處理。
6. 確認已恢復：`curl -s http://127.0.0.1:8080/cond/healthz` 要是 `"ready":true` 與 `"safeMode":false`，手機「條件單」標題不再是「狀態異常，已停止送單」。

### 8.5 與瀏覽器並存

**風控鎖**（鎖單存在瀏覽器，`src/lib/risk.ts:22`，伺服器看不到）

- 桌面：`src/main.tsx` 啟動 `risk-lease`。
- 手機：`src/mobile/start.ts` 的 `startMobile()` 在 secure context 分支啟動。`src/mobile/main.tsx` 只呼叫 `startMobile()`，不需另外修改。
- 按下鎖單時**直接呼叫 `pause-all`** 並顯示結果：「伺服器條件單已暫停 N 筆」或「尚未暫停，請檢查連線」；已在送出的筆數另外列出。失敗時持續重試。
- 續租會讓整體 `rev` 增加。`resume-all` 只比對條件單內容最後一次改變時的 `rev`（`contentRev`，不含 `browser` 紀錄），否則開著的頁面越多越容易誤報 `REV_CONFLICT`。
- 續租每 30 秒都帶 `locked`。引擎只在**這個瀏覽器上一份摘要沒有鎖單**（或沒有上一份）時才全部暫停，使用者在別的裝置按「恢復全部」後不會又被暫停。
- 解鎖不會自動恢復。沒有開啟任何瀏覽器時，鎖單與日虧上限不會傳到引擎，畫面要說明。

**當日虧損上限**（`entryBlocked`）

- 只停進場：任一瀏覽器回報時，進場條件轉 `held(entryBlocked)`，待確認的進場不可確認，`prepare()` 與 `startDispatch()` 都會擋。出場完全不受影響。
- 解除：同一個 `clientId` 回報 `false`，或過了回報當天的 13:30。瀏覽器關掉、租約到期不解除，但也不會跨日卡住。解除後走恢復的缺口規則（已穿價先問）。
- 使用者確認「那個瀏覽器的停損停利已不存在」時，仍有效的虧損上限會保留。
- 瀏覽器端：`risk.ts` 在設定與當日損益變動時都會通知 `subscribeRiskSettings`，跨過上限就立即續租，不需要定期檢查。重新整理後、讀到當日損益之前，沿用今天已達上限的記錄。手機頁不計算當日損益，所以只有桌面網頁會回報。
- 現有文字「只對本裝置有效」不再正確，要改為「新單鎖定只對本裝置有效；伺服器條件單會一併暫停」。位置：`status-bar.tsx:15,150,174` 與 `risk-card.tsx:82,123`。

**與桌面停損停利互斥**

審查指出原本的接點不夠，查證屬實：`trigger-rules.ts` 對非玉山帳戶與收盤前平倉提早回 `null`（`:31`、`:34`），`withContext` 在已帶環境與帳戶時提早返回（`trigger-engine.ts:1180`），修改走 `applyModify`（`:1161`），括號單走 `bracket.ts:756`。改為兩段：

1. **建立與修改前擋下**：`trigger-engine.ts:414` 是所有視窗的觸價單指令進入執行視窗的唯一入口。改一行，加一行 import：

   ```ts
   handle: cmd => { assertNoServerExit(cmd, triggers); return handleCommand(cmd); },
   ```

   `assertNoServerExit` 在 fork 的 `src/cond/client/exit-guard.ts`，處理 `add`、`add-group`、`add-chart-exit`、`modify`、`modify-group`、恢復（單筆與整組）、待確認送出；刪除、暫停不檢查。引擎清單取自最近一次 `leases` 回應。清單逾時、連不到引擎、引擎在安全模式、從未連上 → 一律放行：這時引擎沒有保護部位，不可再擋住使用者自己的停損。

   `engineExits` 只列**真的正在保護**的出場條件：送單模式為 `simulation`、不是全部暫停、`ready` 為真，且狀態是 `armed`（觸發後「先問我」的不算；盤中還要讀得到合約資料），或 `firing`、`needsConfirm` 而仍有未終結或結果不明的委託。`paused`、`held`、一般的待確認與影子模式都不列。沒列出的條件要回到 `armed` 時，核心會重新檢查瀏覽器摘要，有衝突就停在 `held(browserConflict)`，不會兩邊同時有效。
2. **所有來源的摘要**：`exit-digest.ts` 在執行視窗每秒讀 `getTriggers()`、`getBrackets()`（都是記憶體內的快照，不改上游），有變動就上報，另外每 30 秒續租。摘要涵蓋觸價單、括號單、收盤前平倉（整個帳戶以 `code: null` 表示）與待確認項目。

括號單沒有事前擋下：它在進場單送出**之後**才登記（`panel-bracket.ts:141-152`），這時拒絕會讓新部位沒有保護。改由摘要在一秒內發現衝突，引擎把自己的條件轉 `held(browserConflict)` 並警示。

衝突規則：

- 出場以同一部位比對（環境、帳戶、商品、信用別、平倉方向），不只比商品與方向。零股與整股是同一筆庫存，也算衝突。
- 影子模式不會送單，影子條件不因瀏覽器的停損停利而停下。
- 安全模式下 `leases` 照常回應（`safeMode: true`、`engineExits` 為空），讓瀏覽器知道引擎目前沒有保護。
- **租約過期不會解除衝突**。引擎持久保存最後一份摘要，只在瀏覽器明確回報已移除，或使用者按「那個瀏覽器的停損停利已不存在」時解除。
- 手機頁不載入觸價引擎，`exits` 送 `null`，表示看不到，不是沒有。
- 原生桌面 App 若連到別的 sidecar，引擎看不到，列為限制。

引擎送出的委託會由回報加入現有清單（`src/lib/order-projection.ts:129`），前端的可平倉量會自動扣除。尚未觸發的條件前端看不到，手機平倉頁要提示「此部位有 N 個伺服器條件單」。

## 9. HTTP API

請求、回應、錯誤碼與 HTTP 狀態以 `model.ts` 的 `ApiRoutes`、`API_ERRORS` 為準。另有 `GET /cond/healthz`（不需 token、不含個資；程式活著就回 200，本文的 `ready`、`safeMode` 說明能不能用。容器 healthcheck 只看狀態碼，部署腳本會另外檢查 `safeMode`）與內部用的 `POST /api/v1/stream/unsubscribe`（§6.2）。所有回應帶 `no-store`。

- **建立**：`drafts` 回傳預覽（一句話描述、實際委託、最壞金額、目前條件值、可賣量、警告）→ 滑動確認 → `arm` 帶 `digest` 與勾選過的警告。修改等於建立帶 `replaces` 的草稿，啟用時同一筆 journal 取消舊的。
- **待確認**：`confirm-offer` 取得報價 → 滑動 → `confirm`。
- **重複呼叫**：同一 `requestId` 回同一份草稿；重複 `arm` 回目前狀態；重複 `confirm` 回 `CONFIRM_EXPIRED`，不會多送。
- **狀態**：`ready` 為真代表對帳完成、環境已知、行情連線正常且沒有全域缺口，引擎正在判斷；全部暫停另由 `pausedAll` 表示。`now` 是伺服器時間。
- **修改到價條件**：`inputGuard` 保存使用者原本填的價格範圍；沒有填的，自動範圍依新的觸發價重算。
- **退訂**的 token 不符回 502，讓 nginx 改送 sidecar；`/cond/` 維持 403。
- **刪單**：`cancel-order` 只能刪引擎自己送出、已對上且 instance 相同的委託。

## 10. fork 接點

| 檔案 | 所屬 | 改動 |
|---|---|---|
| `src/main.tsx` | **上游** | 2 行：匯入並啟動桌面端 `risk-lease`＋`exit-digest` |
| `src/lib/trigger-engine.ts` | **上游** | 2 行：匯入，並改 `:414` 的 `handle` |
| `src/mobile/start.ts`、`components/status-bar.tsx`、`components/account/risk-card.tsx` | fork | 風控鎖連動與文字 |
| `src/mobile/app.tsx`、`lib/hash-router.ts`、`lib/deferred-modules.ts`、`routes/orders-page.tsx`、`trade-page.tsx`、`positions-page.tsx` | fork | 路由 `#/orders/conditional`、入口、延遲載入 |
| `docker-compose.yml`、`Dockerfile`、`deploy/nginx.conf.template`、`scripts/deploy-docker.*`、`.github/workflows/fork-ci.yml` | fork 已改 | 新容器、location、token、部署指令 |
| `vite.fork.config.ts` | fork | 開發時的 `/cond` proxy |
| `docs/fork/mobile.md:162`、`mobile-trading-spec.md`（R7、§12）、`mobile-design.md`（S9） | fork | 現在明文「不提供條件單」，理由是前端引擎會被暫停；上線時改寫 |
| `docs/fork/upstream-sync.md` | fork | 衝突熱點表新增兩個上游接點與 §3.2 的重用清單 |

## 11. 手機畫面

- **入口**：委託頁分段新增「條件單」；交易頁「設條件單」帶入商品；持倉頁「停損停利」帶入商品與可賣張數。有待處理項目時，委託分頁顯示數字；有未結束的條件但伺服器連不到、在安全模式或尚未就緒時，加上「?」標記。
- **建立精靈**（底部面板）：目的（停損、停利、進場、收盤前出清、自訂）→ 條件（最多 4 個，即時顯示目前值或不知道的原因）→ 動作與價格範圍、直接送單或先問我 → 有效期限 → 預覽、勾選警告、滑動啟用。
  從交易頁開啟後換商品或離開交易頁，面板（含載入中）會關掉，不會出現在別檔的頁面上；已經滑動啟用的不中斷，結果用通知告知（面板還在播退場動畫時也是）。
- **清單**：頂部固定顯示引擎狀態、環境、「全部暫停」；分成「需要你處理」「監看中」「已結束」。
- **詳細**：條件即時值、歷程、委託與成交、候選委託；可暫停、恢復、取消、修改、刪單。
- **遮蔽金額**：清單與詳細的數量、建立精靈的可賣張數與由它算出的金額以 ••••• 顯示或略過。啟用前的預覽、詳細面板開始確認操作後（刪單、恢復、取消、待確認送出、結案），以及結果不明的委託與候選，一律照實顯示。
- **滑動確認**：啟用、恢復、待確認送出、結果不明結案。全部暫停、暫停、取消點一下就執行；取消停損時提示部位將失去保護。

| 情況 | 顯示 |
|---|---|
| 引擎連不到 | 「無法連線條件單伺服器，目前狀態未知」，保留上次清單並標示時間，停用建立 |
| 影子模式 | 「測試模式：只記錄，不會送單」 |
| 行情中斷 | 「行情中斷，暫停判斷」與開始時間 |
| 停止進場 | 「連續被拒絕，已停止進場；停損停利仍會送出」 |
| 安全模式 | 「狀態異常，已停止送單」、恢復方法（§8.4）與可能失去保護的部位 |
| 來不及取消 | 「委託已在送出，無法取消」與委託頁連結 |
| 網站開放給其他裝置 | §8.1 的說明 |

原因文字取自 `REASONS`，畫面不自行撰寫。**輪詢**：條件單頁每 5 秒、其他頁每 15 秒且只在有未結束條件時；隱藏即停止，回到前景立即讀一次；用 `rev` 省流量。**首屏**：畫面與 store 全部延遲載入，受 `scripts/check_mobile_budget.py` 的 1,024,000 bytes 預算檢查。

## 12. 測試與分期

### 12.1 測試

- **條件**：每種都有成立、不成立、不知道、先問、試撮、缺口、跨日案例。
- **狀態機**：`PLAN_TRANSITIONS`、`DISPATCH_TRANSITIONS` 以外的轉移必須拒絕；`OrderProgress` 的合併與順序無關（隨機排列驗證）。
- **移植上游情境**（`src/lib/execution/scenarios/`）：`trigger-fire-once`、`trigger-not-sent-no-resend`、`trigger-simtrade-ignored`、`restart-mid-flight-unknown-reconciled`、`restart-unknown-reconciled-not-sent`（本設計改為維持不明）、`restore-past-needs-confirm-keep`、`env-switch-isolation`、`disconnect-short-long-stall`、`unknown-outcome-live`、`stock-limit-price-on-tick-grid`；P3 加 `trigger-oco-levels`、`bracket-partial-fills-oco`、`bracket-dedupe`。
- **當機**：在 `prepared` 與 `dispatchStarted` 的落盤前後、送出前後、收到結果前後各中止一次，重啟後斷言假 sidecar 最多收到一次下單，且狀態為 `notSent` 或 `unknown`。
- **競態**：讀取期間、速率等待期間、fsync 後分別按全部暫停、切環境、換 instance。
- **雙實例**：兩個程序共用同一個狀態目錄，舊的不可再送單。
- **保留帳**：成交後拿到舊庫存快照、同一委託同時在清單與保留帳、多個出場條件同時觸發，送出總量都不超過庫存。
- **端對端**：一次性容器執行 nginx＋引擎＋假 sidecar，不接觸正式容器。
- 時間相關測試以 `TZ=UTC` 與 `TZ=Asia/Taipei` 各跑一次。

### 12.2 第一批（合併 P0～P2）

範圍：永豐整股現股、模擬環境、條件 1–5、10、12–14、AND、全部暫停、直接送單／先問我、瀏覽器互斥、手機完整介面。功能清單以 `FIRST_BATCH_FEATURES`、`FIRST_BATCH_SCOPE` 為準，其餘在建立時回 `FEATURE_NOT_ENABLED`。

原建議切成 4 包，這裡把「手機介面與瀏覽器端」拆成 C、D：C 只有畫面，D 會改上游檔案與風控鎖，需要更嚴格的審查，且兩者沒有共用檔案。

| 包 | 獨佔檔案 | 輸入介面 | 必要測試 | 驗收 |
|---|---|---|---|---|
| **A 核心** | `src/cond/core/**`（`model.ts`、`contract.ts` 除外） | `model.ts`、`contract.ts` 的 `Core` | 條件、狀態機、保留帳、對帳、缺口、移植情境、隨機事件序列 | 沒有 I/O 與時鐘；隨機測試中每個 Plan 自動最多一次下單、賣出不超過庫存 |
| **B 伺服器** | `src/cond/server/**`、`src/cond/testing/**`、`vite.engine.config.ts` | `contract.ts` 的 `Core`、`ApiRoutes`；A 完成前用假核心 | journal、當機、競態、雙實例、存取控制、訂閱核對、退訂攔截、暴露範圍、打包內容 | 假 sidecar 丟訂閱後 10 秒內補回；`partial` 時不補訂；三道模擬保護各自單獨有效 |
| **C 手機畫面** | `src/mobile/components/cond/**`、`src/mobile/app.tsx`、`src/mobile/lib/hash-router.ts`、`src/mobile/lib/deferred-modules.ts`、`src/mobile/routes/{orders,trade,positions}-page.tsx` 與對應測試、`docs/fork/mobile*.md` | `ApiRoutes`、`REASONS`、`WARNINGS`；D 的 `client/api.ts`、`client/store.ts` | 精靈、清單、每一種錯誤狀態、滑動確認、輪詢停止與恢復 | 首屏在預算內；引擎連不到時不顯示舊狀態為目前狀態 |
| **D 瀏覽器並存** | `src/cond/client/**`、`src/main.tsx`、`src/lib/trigger-engine.ts`（2 行）、`src/mobile/start.ts`、`src/mobile/components/status-bar.tsx`、`src/mobile/components/account/risk-card.tsx` 與對應測試、`docs/fork/upstream-sync.md` | `ApiRoutes['POST /cond/v1/leases']`、`BrowserExit` | 每一種觸價單指令、括號單、收盤前平倉、待確認都會被擋下或列入摘要；鎖單失敗重試；釘住 | 沒有部署引擎時，現有行為完全不變；上游既有觸價測試全過 |
| **E 部署** | `docker-compose.yml`、`Dockerfile`、`deploy/**`、`scripts/deploy-docker.*`、`vite.fork.config.ts`、`.github/workflows/fork-ci.yml`、`docs/fork/esun.md` | §2.2 的環境變數、B 的打包檔名 `dist-engine/main.mjs` | nginx 模板、部署腳本（兩條路徑）、token 產生、Dockerfile、退訂備援 | `docker compose config` 中 `esun-bridge` 區段與現在完全相同；引擎停止時退訂仍正常 |

相依順序：

1. `model.ts` 已定案。之後任何修改由主代理統一處理，各包不可自行改。
2. A、B、D、E 同時開始。D 先交 `client/api.ts` 與 `client/store.ts` 的介面，C 隨後開始，等待期間用假資料。
3. 整合：B 接上 A 的核心 → C 接上 D → E 的一次性容器跑端對端。
4. 獨立的資安與併發審查 → 修正 → 全套測試（`tsc -b`、vitest、Python 部署測試、手機預算、映像建置）。
5. 盤外以 `COND_ENGINE_SEND=off` 上線。
6. **影子核對**：至少 3 個交易日，把觸發紀錄與實際行情逐筆比對，並統計缺口。通過後才改 `COND_ENGINE_SEND=simulation`。

### 12.3 後續

| 期 | 內容 |
|---|---|
| P3 | OCO（含先刪單再送停損）、進場自動帶停損停利、分批、條件 6–9、11、15、16、零股 |
| P4 | 融資融券、當沖先賣、期貨選擇權與夜盤 |
| P5 | 玉山 |
| P6 | 正式環境：加入 `COND_ENGINE_PRODUCTION_BROKERS` 與送單路徑，需使用者另行同意 |

## 13. 未證實事項與確認方式

**唯讀，盤中可做**

| 事項 | 影響 | 確認方式 |
|---|---|---|
| 股票 tick 與五檔實際有沒有 `suspend` | 暫停交易判斷 | 記錄既有 SSE 的欄位名稱 |
| 訂閱清單的更新速度與 `partial` 出現的時機 | 核對頻率 | 開著行情頁時讀清單並對照 |
| 期權夜盤 `high`、`low`、`total_volume`、`avg_price` 的起算點 | P4 | 記錄日夜盤交界的 tick |
| 指數 `quote_idx` 的更新間隔 | 條件 15 | 記錄一個開盤時段 |
| 喚醒後的時鐘偏差 | 時間條件 | 引擎影子模式的紀錄 |
| volume 上單次 fsync 的時間 | 送單延遲 | 一次性容器量測 |
| nginx `error_page` 轉到具名 location 時，POST 本文是否保留 | 退訂備援 | 一次性容器 |
| 引擎記憶體 | 容器限制值 | 一次性容器 |

**會改變訂閱，只能盤後做**

| 事項 | 影響 | 確認方式 |
|---|---|---|
| ~~重複訂閱是否有參考計數~~ **已證實沒有**（2026-12-23，SDK 1.8.1） | 任何頁面退訂一次，所有人都斷行情；重複訂閱與沒訂閱時退訂都回成功、沒有副作用 | 訂閱兩次、退訂一次後清單即消失 |
| 引擎補訂後瀏覽器是否照常收到行情 | 三層做法 | 同上，另開一個頁面觀察 |

不測試訂閱上限，避免影響使用中的行情。

**要送出模擬委託，需先得到使用者同意**

| 事項 | 影響 | 確認方式 |
|---|---|---|
| **模擬委託列是否保留 `custom_field`** | 不保留就無法自動對帳，所有不明結果都要使用者指定 | 先看既有的模擬委託列；沒有帶標記的列時，送一筆遠離市價的 1 張限價單，讀回後刪單 |
| 送單回應、回報、清單三者的標記是否一致 | 早到回報的比對 | 同一筆委託 |
| 模擬環境的撮合行為（部分成交、市價、收盤集合競價） | 能實測的範圍 | 開啟模擬送單後觀察；測不到的由假 sidecar 涵蓋 |
| 預約單的回應內容 | `reservedOrder` | 不主動測試，沿用 `order-status-label.ts` 的固定文字 |

## 14. 風險與未決事項

1. **需要處理時沒有推播**：缺口後穿價、出場單未送出、除權息日都要使用者打開 App 才看得到，這段時間沒有保護。
2. **電腦睡眠、關機、斷網、Windows 更新**：條件不執行；恢復後已穿價的進場與較長缺口的出場只會詢問。
3. **`refresh: true` 期間的出場單**可能被 sidecar 退回，要使用者確認。瀏覽器的「更新委託」也會造成，引擎無法防止。
4. **停損不保證成交**：跌停鎖死、快速跳空時單子可能掛著，引擎不追價。
5. **成交不明要人工核對**：收盤後到隔天都沒有對帳成功時，引擎不會提供剩餘量，部位在使用者重新建立條件前沒有保護。
6. **隔天庫存讀不到**：出場仍沿用手上最近一次的庫存，可能是前一天的，數量可能多於實際庫存。券商是否會退回沒有實測。
7. **兩套引擎並存**：括號單的衝突最多約一秒後才發現；最後防線是保留帳的庫存上限。

**需要使用者決定**

1. §8.3 的上限預設值是否接受。
2. 開啟模擬送單前，是否同意送一筆模擬委託以確認 `custom_field` 是否保留。
3. P5 測試玉山時，bridge 要切到模擬環境，期間無法用玉山正式帳戶。
4. P6 正式環境必須另行同意，本設計不視為已同意。

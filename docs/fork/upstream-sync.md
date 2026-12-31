# 同步上游（Sinotrade/shioaji-pro-app）流程與檢查清單

上游更新非常頻繁（例如 `src/App.tsx` 近 90 天 109 個 commit）。fork 維持可合併的關鍵是：
**fork 邏輯放在 fork 擁有的檔案，上游檔案只留 1～5 行的掛鉤**，並且固定節奏小步同步。

## 一次性設定

```bash
git remote add upstream https://github.com/Sinotrade/shioaji-pro-app.git   # 若尚未設定
git config rerere.enabled true      # 記住衝突解法，下次同樣的衝突自動套用
git config rerere.autoupdate true
```

## 固定節奏

- **每週至少一次**（或上游發新版、`SHIOAJI_VERSION` 變更時）同步；間隔越久衝突越大。
- 每次同步都在獨立分支進行，不直接在 `main` 上合併。

```bash
git fetch upstream
git switch main && git pull --ff-only
git switch -c sync/upstream-$(date +%Y%m%d)
git log --oneline main..upstream/main          # 先看這次要進來什麼
git diff --stat main...upstream/main -- src/App.tsx src/lib/shioaji.ts src/lib/stream.ts src/lib/trade.ts   # 熱點檔案（見下表）
git merge upstream/main                         # 不要 rebase：保留可追溯的合併點與 rerere 記錄
```

## 衝突熱點

下表依審查時（2026-10，修正前）的統計：上游近 90／30 天 commit 數與 fork 在該檔的增刪行數。
上游改得越頻繁、fork 改得越多，越容易衝突。合併時優先檢查這些檔案；新的 fork 修改也應避免再擴大這些檔案的差異。

| 檔案 | 上游 90 天 | 上游 30 天 | fork +／− | 處理原則 |
| --- | ---: | ---: | ---: | --- |
| `src/lib/trigger-engine.ts`（2026-12-23 統計） | 130 | 73 | +18／−7 | 只留掛鉤與 `reserveKeyFor` 的修正；伺服器條件單的接點見[下方](#伺服器條件單的接點與重用清單) |
| `src/App.tsx` | 109 | 75 | +7／−3 | 只留掛鉤 |
| `src/components/flash-order.tsx` | 86 | 80 | +5／−2 | 只留掛鉤 |
| `src/components/candle-chart.tsx` | 84 | 65 | +3／−1 | 只留掛鉤 |
| `src/lib/shioaji.ts` | 55 | 27 | +126／−9 | 玉山分派移到 `src/lib/esun/**` |
| `src/components/order-ticket.tsx` | 47 | 38 | +15／−71 | 還原上游程式碼＋小條件停用 |
| `src/lib/trading-state.ts` | 39 | 22 | +38／−2 | 移到 fork 模組 |
| `src/lib/trade.ts` | 37 | 27 | +25／−10 | 還原純縮排變動 |
| `src/lib/boot.ts` | 33 | 24 | +5／−0 | 只留掛鉤 |
| `src/lib/stream.ts` | 30 | 19 | +49／−2 | 回報轉換移到 fork 模組 |
| `src/components/settings-dialog.tsx` | 22 | 8 | +19／−17 | 只留掛鉤 |
| `src/components/conditional-form.tsx` | 22 | 22 | +6／−4 | 只留掛鉤 |
| `src/lib/order-confirm.ts` | 21 | 18 | +3／−1 | 只留掛鉤 |
| `src/components/bottom-dock.tsx` | 18 | 5 | +10／−4 | 只留掛鉤 |
| `src/components/bottom-dock-account.tsx` | 14 | 9 | +13／−8 | 只留掛鉤 |
| `src/components/chart-order-popover.tsx` | 14 | 14 | +2／−0 | 只留掛鉤 |
| `src/components/hud-header.tsx` | 13 | 7 | +304／−11 | 頂欄元件移到 `src/components/header-*.tsx` |
| `src/components/hud-header.css.ts` | 11 | 4 | +274／−0 | 樣式移到 fork 新檔 |
| `src/main.tsx`（2026-12-23 統計） | 8 | 2 | +2／−0 | 只啟動 `startCondDesktop()` |
| `vite.config.ts` | 9 | 0 | +198／−1 → 只剩 `/esun` proxy | 不再加入 fork 邏輯 |
| `src/lib/account-store.ts` | 8 | 7 | +106／−18 | 只新增、不改簽章；選取規則見 [2026-12-31](#account-store-接點) |
| `package.json` | 7 | 3 | +7／−2 | 只動 `scripts` 的 `esun-bridge`／`docker:*`；`name` 已改為 fork 名稱 |
| `README.md` | 7 | 4 | +237／−13 → +290／−0（開頭連續區塊） | fork 說明只放在檔案最前面、`# Shioaji Pro — 專業交易終端 Trading Terminal` 之前的一個連續區塊；從這一行到檔尾與上游逐位元組相同，衝突只會出現在開頭區塊。詳細內容放 `docs/fork/` |

fork 自有、不會與上游衝突的檔案：`server/**`、`src/lib/esun/**`、`src/cond/**`、`deploy/**`、`docs/fork/**`、`Dockerfile`、
`docker-compose.yml`、`scripts/deploy-docker.*`、`esun-config*.example`、`.env.docker.example`、`.github/workflows/fork-ci.yml`，
以及手機版（[mobile.md](mobile.md)）的 `mobile.html`、`vite.fork.config.ts`、`src/mobile/**`、`deploy/Caddyfile.mobile.example`。
手機入口由 `vite.fork.config.ts` 合併上游 `vite.config.ts` 加入，不在上游設定檔加 fork 邏輯；`src/mobile/**` 只呼叫 `src/lib` 既有函式。

估算某個上游檔案的 fork 差異行數：

```bash
git diff $(git merge-base HEAD upstream/main) -- <檔案> | grep -c '^[+-][^+-]'
```

## 解衝突原則

1. 上游的修改優先完整保留；再把 fork 的掛鉤（呼叫 `src/lib/esun/**` 等 fork 模組）補回去。
2. 不要為了解衝突而重排、重新縮排或改寫上游程式碼。
3. 若 fork 曾刪除上游程式碼，優先「還原上游程式碼＋以小條件停用」。
4. 上游新增的委託／回報語意（CONTEXT.md）要同步檢查玉山路徑是否也要跟上（見 [context-esun.md](context-esun.md)）。

## fork 修正的上游信用交易缺陷（合併時要保留）

2026-10 玉山正式帳號實測發現，上游把「融券買進（回補）」當成禁止組合，而且有幾處會把融券空單與現股混在一起。
台股的融券回補就是「買進＋融券」（Shioaji 為 `Buy`＋`ShortSelling`，玉山為 `B`＋trade `4`），只有借券、借券豁免限賣出。
這些缺陷在上游共用程式碼裡，永豐也會受影響。本 fork 以最小差異修正下列上游檔案。合併上游時，**不要讓上游版本蓋掉這些修正**：

| 檔案 | 修正 | 原因 |
| --- | --- | --- |
| `src/lib/odd-lot.ts` | `SELL_ONLY_CONDS` 只保留 `SBLShort`、`SBLShortPriceExempt`；`CREDIT_TEXT.shortBuy` 改為說明借券限賣、融券回補請用「融券」買進 | `creditProblem` 會擋下 `Buy`＋`ShortSelling`，而 `placeStockOrder`、`placeQuickOrder` 都經過這個閘門，所以 App 沒有任何路徑能送出融券回補 |
| `src/lib/credit-eligibility.ts` | 同步 `SELL_ONLY_CONDS`；可否融券為 0 時只擋融券賣出，回補照常 | 閃電與 K 線的買邊被停用。信用了結不受暫停限制 |
| `src/lib/chart-order-settings.ts` | 同步 `SELL_ONLY`；摘要與提示寫明「融券買進（回補）」 | K 線點價買被停用 |
| `src/components/order-ticket.tsx` | 移除「切回買進時把融券改成現股」的 effect；買進提供「融券（回補）」；借券類買進保留選取並明確擋下說明；確認視窗帶 `credit`，動作名稱為「融券買進」 | 原本會靜默把融券改成現股，送出的是現股買進而不是回補 |
| `src/components/flash-order.tsx`、`src/lib/flash-trigger.ts` | 股票的持有量只算與面板信用條件相同 cond 的列（`sameCondRows`）；持倉依 cond 分開顯示（`stockPositionGroups`）；現股面板遇到融券空單時顯示「現股買進不會回補融券」；融券面板的買邊為「融券買（回補）」 | 原本融券空單與現股合併成一個淨額：有空單時，現股買進會被判成「減倉」而不附保護；淨額為 0 時，持倉列整個消失 |
| `src/lib/trigger-credit.ts`、`src/components/flash-order.tsx`（2026-11-11，上游 #399） | 觸價單的 Buy＋ShortSelling 改回傳 fork 專用的 `TRIGGER_CREDIT_TEXT.shortCover`（觸價單不支援融券回補，請直接下融券買進）；閃電融券面板的觸買欄另外停用（Row 的 `trigBuyBlock`、`placeTriggerAt` 的 sideBlock），限價／市價的融券買（回補）照常可送 | 上游 #399 讓觸價單帶信用條件，但以「融券只能賣」拒絕融券買進，用的是 `CREDIT_TEXT.shortBuy`；fork 已把這段文字改成借券說明（「回補融券空單請用融券買進」），訊息會自相矛盾，觸買欄也沒停用。兩個引擎都只收融券賣出，所以不開放回補觸價 |
| `src/lib/trigger-engine.ts` `reserveKeyFor()`（2026-11-11 起；2026-12-22 改用上游寫法） | 融資、融券的保留 key 已由上游自己分開（`\|<cond>`），fork 的 `creditReserveSuffix` 移除。剩下的 fork 差異只有現股當沖先賣：上游給它獨立的 key，fork 讓它留在現股 key；`ExitRecord.daytradeShort` 標記這種出場，它的成交不算進庫存減少（`dealtUnder`、`unshownUnder`、`waitedLimit`） | 當沖先賣當日沒買回時要以現股庫存交割，在途時必須佔量，否則會和現股停損一起超賣；但成交後另開空單列、現股庫存沒有減少，等待中的停損不能因此少送 |

同一批修正也改了持倉面板平倉、全平、`placeStockExitByShares` 與成交投影（`src/components/bottom-dock-positions.tsx`、`src/lib/conditional/flatten.ts`、`src/lib/trade.ts`、`src/lib/portfolio-projection.ts`），讓信用部位能用正確的條件平倉並套用成交。合併時同樣要保留。
測試時序修正（2026-11-08，使用者同意修改上游測試檔）：`src/components/candle-chart-order.test.tsx` 的兩個信用條件案例在 CI 負載高時常失敗——「融券／借券只能賣」點價後沒等下單函式被呼叫就讀參數，改為先 `vi.waitFor` 等到呼叫；「融券買進查無空單」的 `withTradingState` 改為整個檔案只在第一次換成帶 `getTradingState` 的 mock、之後不再換回（原本每個測試結束時 `vi.doMock` 換回、下一個再換過去，CI 負載高時動態 `import()` 會取到換回的那份：`No "getTradingState" export is defined on the mock`），並先載入一次。合併上游時保留這兩處（上游若自行修正則以上游為準）。

相關測試：`src/lib/odd-lot.test.ts`、`src/lib/trade-credit.test.ts`、`src/lib/credit-eligibility.test.ts`、`src/lib/chart-order-settings.test.ts`、`src/lib/flash-trigger.test.ts`、`src/components/order-ticket-credit.test.tsx`、`src/components/flash-order-credit.test.tsx`、`src/components/flash-order-short-cover.test.tsx`、`src/components/flash-order-cost.test.tsx`；2026-11-11 起另有 `src/lib/trigger-credit.test.ts`、`src/lib/trigger-background.test.ts`、`src/components/flash-order-trigger-credit.test.tsx`（三處融券觸買改為 fork 文字）與 `src/lib/bracket.test.ts` 的「fork：」案例。上游若改寫這些規則，這些測試應該會失敗；不要直接改回上游的預期。

## 手機版在上游共用檔的接點

2026-12-24 使用者同意的小修改，桌面也會經過這些檔案。每處都有「Fork」註解，合併時要保留：

| 檔案 | 接點 | 少了會怎樣 |
| --- | --- | --- |
| `src/lib/shioaji.ts` `updateOrderPrice`／`updateOrderQty` | 可選的 `beforeSend`：送出前一刻（同步）呼叫，丟錯就以 `mutationNotStarted` 結束；玉山由 `esun/dispatch.ts` 呼叫。`noteMutationIntent` 因此移到同一個位置，沒送出的不留下紀錄。桌面不給這個選項，其他行為不變 | 手機滑動改價後鎖屏或斷線，回來時舊價格仍可能送出 |
| `src/lib/stream.ts` | `emitFullContractRefresh` 的 `local` 與 `setReconnectRefreshWait`：頁面剛開第一次就連上時不通知自己重讀；手機等委託與持倉讀完才通知。彈出視窗一律立即收到（它們靠這個通知恢復訂閱） | 冷啟動時自選清單讀到一半重來；重新連線時商品重讀和委託、持倉搶網路 |
| `src/lib/quote-ownership.ts` `noteFeed`／`unsure`、`src/lib/stream.ts` `breakFrames`／`breakAllFrames`、`unreplayed`、`handleTick`／`handleBidAsk` 的 `late` | （審查修正時加入，使用者 2026-12-24 同意）五檔與成交開始訂閱、退訂、連線狀態改變、伺服器維護、重新訂閱成功、訂閱失敗後沒人看時，記下手上的已不連續（`book-continuity.ts`，fork 檔）。只標記，不改 store 內容，桌面顯示不變 | 手機會把好幾分鐘前的五檔或成交當成現在的，帶入下單面板 |
| `src/lib/quote-ownership.ts` `resendContractQuotes` | （同上，使用者 2026-12-24 同意）再送一次還在用的成交與五檔訂閱，排在同一個佇列。逾時後才成功的（`settleLate`）納入管理，已經沒人看就退訂。只有手機的 `quiet-book.ts` 呼叫 | 別的裝置退掉共用訂閱後，手機的交易頁一直收不到行情 |
| `src/lib/shioaji.ts` 下單回應、`src/lib/esun/service.ts` 下單 | （審查修正時加入，使用者 2026-12-24 同意）券商拒絕新單時，錯誤多帶 `brokerRejected: true`。只多一個欄位，錯誤文字與桌面行為不變。手機由 `src/mobile/lib/errors.ts` 讀取 | 手機分不出「送到券商被拒」和「送出前就擋下」，被拒時沒有失敗音效與震動 |
| `src/lib/contracts-cache.ts` `refreshCachedContracts`、`src/hooks/use-watchlist.ts` `resolveWatchlistContract` | 前者先以 `contract-reread.ts`（fork 檔）登記整批讀取，後者共用；已知型別的商品直接讀 `/info` | 重新連線時每檔讀 3 次 |
| `src/hooks/use-watchlist.ts` `loadList` | `showReady`：第一次載入時先顯示查到的列並查價；`firstLoadSeq`：載入中的商品異動延到載入完 | 一檔商品很慢時，整份清單只有一列、沒有價格 |
| `src/hooks/use-watchlist.ts` `waitingLists`、`RECOVER_GAPS_MS` | 開啟（或重試）時一直讀不到清單，之後自己再讀：先只發一個讀取，讀到清單才 `retryLoad({ auto: true })`；最多 6 次、間隔 30 秒～5 分鐘，連線恢復、回到前景、網路恢復、商品檔更新時重新計次（兩次至少隔 10 秒）。讀到空的不採用、不建預設清單；403 與存檔失敗不自動重讀 | 券商晚一點才連上時，桌面與手機的自選清單都會自己回來 |
| `src/lib/trade.ts` `placeStockExitByShares` | （使用者 2026-12-25 同意）可選的 `onAnswered`：每一筆得到回應後立刻同步交出該筆委託，零股那筆失敗時也拿得到整張那筆。丟出的錯誤不理會。送哪些單、順序、內容、檢查與錯誤都不變；沒給就和上游一樣 | 整張送出、零股失敗後，整張又被券商退回時，手機只有一般的「委託失敗」，沒說部位還在 |
| `src/lib/close-guard.ts` | （同上，使用者 2026-12-25 同意）只新增：`trackClose`、`closeIsOut` 可帶信用條件（沒帶＝現股），持倉與在途紀錄依條件分開；別的視窗傳來沒有條件的紀錄算現股；反手仍等任何條件的平倉，`lockClose` 仍以商品為單位。`TrackedClose.sent` 可另帶沒有委託可追蹤的零股部分（`CloseRest`；`stockRest` 由錯誤判斷），結果不明時整段追蹤時間都算在途，通知也只說一部分失敗。持倉標示待對帳或可能已賣出時，不說部位還在；停損出場單只影響現股與期貨的說明。桌面的呼叫處見下一列；測試在 `close-guard.test.ts` | 桌面說明融資、融券平倉與零股沒送成的情況時，會把別種部位或沒送出的股數算錯 |
| `src/components/bottom-dock-positions.tsx`、`src/components/flash-order.tsx` | （使用者 2026-12-25 同意）只接上面兩項說明：持倉面板的融資、融券平倉帶信用條件登記追蹤（通知寫「融資平倉」「融券平倉」）；整張已送出、零股沒有時，用 `onAnswered` 收到的委託與 `stockRest` 交給 `trackClose`。送出的委託不變 |

## 伺服器條件單的接點與重用清單

設計見 [conditional-orders.md](conditional-orders.md)。上游檔案只有兩個接點，合併時要保留：

| 檔案 | 接點 | 少了會怎樣 |
| --- | --- | --- |
| `src/lib/trigger-engine.ts` | 匯入 `assertNoServerExit`，並在 `createCommandBus` 的 `handle` 先呼叫它再執行 `handleCommand` | 伺服器已有同一部位的停損停利時，桌面仍會建立第二組，引擎要靠摘要發現後暫停自己那一邊 |
| `src/main.tsx` | 匯入並呼叫 `startCondDesktop()`，放在 `startConditionalRuntime()` 之後 | 桌面鎖單不會暫停伺服器條件單，伺服器也看不到桌面的停損停利 |

`assertNoServerExit` 只在引擎清單新鮮、而且同一環境、帳戶、商品、方向、信用別的部位確實在清單中時才擋。連不到、清單逾時、安全模式，或無法確定是不是同一部位時一律放行：引擎停止時，瀏覽器的停損停利是唯一的保護，不可擋住玉山、正式環境或期貨的單。整個帳戶的收盤前平倉也放行。兩邊重複時，引擎依瀏覽器上報的摘要暫停自己的條件。

合併後要檢查：

- **觸價單指令**：上游在 `Command` 新增指令時，`src/cond/client/exit-guard.test.ts` 會失敗。會新增、放大或恢復出場的指令加進 `CHECKED_OPS` 並在 `subjectsOf` 處理，其他加進 `UNCHECKED_OPS`。
- **觸價單、括號單的欄位**：`src/cond/client/exit-shape.ts` 讀 `TriggerOrder` 的 `kind`、`role`、`time`、`account`、`env`、`orderCode`、`orderLot`、`orderCond`、`daytradeShort`、`octype`、`pending`、`bracketId`，以及 `BracketPlan` 的 `env`、`account`、`market`、`orderCode`、`orderLot`、`action`。上游改變語意時一起改。
- **瀏覽器端用到的上游函式**：`getTriggers`、`onBecomeExecutor`、`getBrackets`、`isLive`、`envBase`、`pinQuote`、`subscribeRiskSettings`、`isMainWindow`。
- **玉山代號**：`src/cond/client/account-key.ts` 為了讓伺服器直接使用，另外寫了一份 `isEsunBroker` 的規則；兩邊不同時測試會失敗。帳戶 key 的算法不可改，改了伺服器上既有的條件會對不到帳戶。

伺服器引擎重用的上游純函式。上游改了規則，伺服器的判斷會跟著改，合併後要重跑 `src/cond` 的測試：

- 直接使用：`odd-lot`、`warrant-rules`、`trial-frame`、`contract-market`、`display-book`、`trigger-credit`、`stock-exit-cond`、`conditional/session`、`order-refusal`、`order-outcome`、`order-status-label`、`working-order-quantity`（都在 `src/lib/`）；玉山階段另加 `esun/order-mapping`、`esun/report-adapter`。
- 以 alias 切掉依賴後使用：`ticksize`、`limit-state`。`tick-bands`、`server-info-store`（必要時 `shioaji`）換成引擎自己的實作；上游若新增匯入，可能把瀏覽器專用的模組帶進引擎。
- 不可使用：`risk.ts`（頂層使用 `window`）、`trigger-engine.ts`、`bracket.ts`。

## 同步紀錄

### 2026-12-31（上游 52 個提交：不再默默換下單帳戶、核准視窗與核准時間、走勢線補夜盤、啟動記錄遮蔽個資）

- 上游 `3d89d058`（前次為 `362721d9`），5 個衝突檔。`AGENTS.md` 在 fork 已刪除，維持刪除。
- **上游內容**：
  - #762：每個登入、市場、模式各自記住使用者選的帳戶；選定的帳戶不能用時停用下單並提示重選，不再自動換成第一個帳戶。
  - 桌面 App 的 Agent Station 核准視窗、核准時間設定、防連點（只在桌面 App）。
  - #749 期貨小走勢線在休市後補回前一晚的夜盤；#758 啟動記錄與診斷先遮蔽證號與 IP；#760 讀不到本機設定的判斷。
  - 委託回報訂閱：啟動時模式或名單剛更新，不再誤報失敗。
  - 新增 `docs/NAMING.md`（命名規範）。
- <a id="account-store-接點"></a>**`src/lib/account-store.ts` 的 fork 接點**（以上游版為底重新加上，下次合併要保留）：
  - `selectedAccount`（頂欄作用中帳戶）改由「最後選的市場」推得，存成 `active: 'stock' | 'futures'`；舊版存的帳戶鍵讀取時換算。
  - 登入身分只看永豐列：玉山列的 `person_id` 可能是空的，混進來會讓身分無法判斷。
  - `replaceExternalAccountsForBroker` 的 `followSwitch`：只有在這個視窗切換玉山環境時，選取才改指向新環境的帳戶，而且不蓋掉別的視窗之後存的選擇；別的裝置切換時停用、要重選，避免已武裝的點價與鋪單改送正式環境。
  - 玉山不當成預設帳戶；永豐清單載入前選的玉山（`early`）沿用到之後的登入身分。
  - `src/components/header-env-menu.tsx`：沒有選定帳戶時顯示「未選擇（下單停用）」，不再寫「伺服器預設帳號」。
  - `replacedExternal`：讀取帳戶途中玉山剛換環境時，不把舊環境的列寫回清單。
  - 「玉山帳戶已恢復連線」的提示（`default-displaced-notice.ts`）已刪除：選取不再被頂替，帳戶回來就恢復。
- **`src/lib/utils/contract-cost.ts` 與上游不同**（PR #62，2026-12-31）：債券 ETF 免證交稅到 2036-12-31，2027-01-01 起含 D 結尾的主動式債券 ETF。上游這次沒有改；之後上游若更新，要同時涵蓋 B、D 兩種結尾與相同日期才改用上游版。
- **其他衝突**：`order-ticket.tsx`（主視窗的帳號選單仍由頂欄控管，但沒有選定帳戶時開放選擇）、`conditional-form.tsx`、`flash-order.tsx`（保留頂欄鎖定，選項值改用上游的序號）、`trigger-engine.ts`（保留玉山送單規則）。
- **手機版**：帳戶規則由共用程式直接生效；下單面板的文字改為「尚未選擇證券帳戶，或沒有可用的帳戶」。其餘上游項目是桌面專用。
- **部署**：`SHIOAJI_VERSION`、`server/`、`deploy/`、`Dockerfile`、compose 都沒有改，只重建 web 映像。

### 2026-12-28（上游 6 個提交，Sinotrade #755、#756：美股帳戶餘額分幣別、交割款轉檔時段說明）

- 沒有衝突，也沒有新增 fork 接點。只改桌面的美股帳戶面板（`src/components/us-account-panels.tsx`、`src/lib/us/us-account-api.ts`、`us-account-batch.ts`）；手機版不引用這些檔案。
- **上游內容**：美股餘額分別查 USD 與 TWD，分幣別顯示、不相加；模擬環境只查 USD；券商轉檔時段的交割款查詢，改說明是系統轉檔中。
- **手機版**：沒有可移植的項目（手機不提供美股帳戶，2026-12-25 已決定不做）。
- **部署**：`server/`、`deploy/`、`Dockerfile` 沒有改，只重建 web 映像。
- **檢查**：`tsc -b` 通過；vitest 全套 16,646 項通過；手機首屏 364,261 bytes（門檻 1,024,000）。

### 2026-12-23 第二次（上游 69 個提交：賣出後持倉回舊股數、部分成交後刪單、自選清單寫入確認、走勢參考價、指數與期權標誌）

- 上游 `ca06fdf1`（前次為 `c88a5191`），4 個衝突檔，都是兩邊修改並存：`bottom-dock-positions.tsx`（`esun.toggle` 與 `doubtful` 標示）、`use-watchlist.ts`（`removeSymbol` 仍回傳成功與否）、`order-status-label.test.ts`、`trigger-engine.ts`（匯入）。
- **這次新增的 fork 接點**（下次合併要保留）：
  - `src/lib/stock-holdings.ts` `settleStockRows` 的 `trim`：玉山帳戶只標 `doubtful`、不減股數，停損張數照券商顯示的股數。玉山重新登入期間可能漏收成交，`mat_qty` 是單筆還是累計、庫存多久反映成交也還沒有實測；真的股數被當成舊的扣掉，停損會少賣。確認後才考慮拿掉。
  - `src/lib/trading-state.ts`：
    - `applyDeal` 記玉山成交時用回報自己的 id 當 key（「已含在快照」的成交共用 `:agg` 序號，第二筆會被當成重複）。
    - 玉山重新登入（`accountsChanged`）先呼叫 `stockDealsMissed()`。
    - 玉山補讀失敗、下一次已排好時不提出 `query-failed`；再失敗才提出。
- **全平**：上游以股票代號計算刪單期間成交的股數。同一檔同時有現股與信用部位時 `planFlatten` 本來就略過，所以不會混算。股票全平會先多讀一次持倉當基準。
- **手機版跟進**：
  - 持倉可能還沒扣掉成交時標「待對帳」，單筆平倉提醒先核對，批次平倉不列入。
  - 還沒有書號（全 0 或與 id 相同）時不顯示成書號。
  - 加入／移出自選沒有收到結果時寫「結果未確認」，不說失敗。
  - 部分成交後結束的委託寫「成交 n／m，其餘已取消」；券源 0 寫「0（或沒有查到）」。
  - 指數與期權標誌、走勢參考價跟著圖上的時段、籌碼面板的流量說明：見 `mobile-design.md` 第 16 節第 29 項。
- **部署**：`SHIOAJI_VERSION`、`server/`、`deploy/`、`Dockerfile`、compose 都沒有改，只需要重建 web。

### 2026-12-23（上游 270 個提交，Sinotrade v0.1.67：沒收到回覆的委託改為「結果不確定」、流量用完的說明、環境未知時不送單、Windows 安裝程式）

- 上游 `e68d8207`（前次為 `3fcd0c2d`），11 個衝突檔，解法已由 rerere 記錄。
- **衝突解法**：
  - `src/components/hud-header.tsx`：保留 fork 的 `HeaderEnvMenu`，不用上游的 `ServerModeBadge`。兩者都讀 `server-info-store`；未知時 fork 顯示「環境未知」。
  - `src/components/order-ticket.tsx`：保留 `OrderRoutingBadge`；永豐路由在模式未知時不送單，玉山路由看自己的環境。
  - `src/lib/order-projection.ts`：採上游 `isRefusalReport`，保留 `esunReserved`。
  - `src/lib/trading-state.ts` `mergeOrders`：status 完整時沿用同一個物件（玉山列的旗標以它為鍵），再加上游的 `released`。
  - 其餘檔案兩邊的修改並存。
- **這次新增的 fork 接點**（下次合併要保留）：
  - `src/lib/order-status-label.ts` `isIdNotBookNo`：上游把「書號與 id 相同」當成還沒有書號；玉山一般委託就是以 5 碼書號當 id，剛好 5 碼時算真的書號。`hasOrderNo`、`shared-order.ts` 的 `bookNo` 都用它。
  - `src/lib/shioaji.ts` `updateOrderQty`：玉山也經過 `guardQtyChange`，減量結果不明時不能再減同一筆。
  - `src/lib/shioaji.ts` `fetchTrades`：玉山列不套用 `withUnknownResult`（那些代碼與文字是永豐的）。
  - `src/lib/trading-state.ts` `dropOtherModeAccounts`：永豐切換模擬／正式時，玉山的委託與持倉照留。
  - `src/lib/esun/dispatch.ts`：`noteStockOrderConditions` 帶 `id`，預約單才對得上。
  - `src/components/esun-order-meta.tsx` `mutationErrorNotice`：`orderRefused` 顯示「被拒」與原因。
- **手機版跟進**：
  - 上游把商品異動重讀從 `use-watchlist` 移到 `src/main.tsx`，手機改在 `src/mobile/start.ts` 呼叫 `startContractRefresh()`；少了它，期貨夜盤前的參考價與漲跌停不會更新。
  - 結果不明但有編號的委託列入「未成交」、畫委託線、可以刪單；狀態文字改用 `orderRowStatusLabel`。
  - 新單結果不明且有編號時，平倉佔量交給那一列，不重複計算。
- **首屏體積**：301,717 → 322,605 bytes，主要是委託結果規則與括號單回報模組；上限由使用者放寬為 1,024,000 bytes（`scripts/check_mobile_budget.py`）。
- **行為改變**：永豐伺服器的模式未知時，玉山的平倉與改價也會先等確認，確認不了就不送；刪單與減量不受影響。
- **部署**：`SHIOAJI_VERSION` 仍為 1.8.1，`server/`、`deploy/`、`Dockerfile`、compose 沒有改，只需要重建 web。

### 2026-12-22（上游 362 個提交，Sinotrade v0.1.65、v0.1.66 與其後未發行的修正：自選清單改版與庫存清單、即時成交量修正、保護單等待機制、期貨共用編號委託、NASDAQ 指數）

- 上游 `3fcd0c2d`（前次為 `19c2c799`），15 個衝突檔，解法已由 rerere 記錄。`AGENTS.md` 維持不收。
- **衝突解法**（原則照舊：上游修改完整保留，再補回 fork 掛鉤）：
  - `src/lib/trigger-engine.ts`：採上游的 `reserveKeyFor` 與「口數被保留時等待」機制；現股當沖先賣留在現股 key（見上方缺陷表）。
  - `src/lib/conditional/flatten.ts`：採上游的 `sendClose(…, beforeSend)`、讀取時限與成交後重查；保留 fork 的信用部位整張檢查與 `orderCond`。
  - `src/lib/trading-state.ts`、`src/lib/chart-fills.ts`：列鍵改用上游 `orderRowId`；保留 `esunCacheUpsertRow`、`esunTimedDeals`。
  - `src/hooks/use-query.ts`：上游的 `dropped` 與 fork 的 `version`／`accountScoped` 並存。
  - `src/hooks/use-watchlist.ts`：採上游 `removeMembers`；`removeSymbol` 仍回傳成功與否（手機依賴）。
  - `src/components/bottom-dock-*.tsx`、`flash-order.tsx`、`conditional-dialogs.tsx`、`src/lib/shioaji.ts`、`order-projection.ts`：上游改動與玉山、信用掛鉤並存。
- **這次新增的 fork 接點**（下次合併要保留）：
  - `src/lib/order-projection.ts`：玉山減量回報的「這次減量」為 0、剩餘量與本地列相符時視為已套用（委託讀取早於補送的 ACK）；玉山興櫃（`IntradayOdd`，以股計）不套用上游的興櫃整股排除。
  - `src/lib/esun/report-adapter.ts`：`UpdateQty` 的 `order_quantity` 改為不含成交的剩餘量，與上游新定義相同，部分成交後的減量因此可以投影。
  - `src/lib/shioaji.ts` `cancelVerifiedOrder` → `src/lib/esun/dispatch.ts`：玉山刪單也帶 `readTimeoutMs`，全平並取消不會被玉山查詢拖住。
  - `vite.fork.config.ts` `addSharedShellGroup`：手機與桌面首屏都會載入的 `src` 模組合成一個 `shell-shared` chunk。
- **手機版跟進**：
  - 上游移除舊 sidecar 的美股延長時段退路，手機圖表同步移除。
  - 其他通路共用編號（`seqno` 為 `000000`）的期貨委託：以 `orderRowId` 分列；不能在手機刪改，並寫明原因。
  - K 線與走勢的即時量改用累計成交量計算（`chart-live-bars.ts` 的 `liveTradeVolume`），與桌面相同。
  - 桌面加入自選的美股指數（`US:IND:COMP`）在手機自選正確顯示報價；仍不能開圖。
- **首屏體積**：合併後 308,034 bytes，超過 307,200 的上限；`shell-shared` 讓小檔合併壓縮後降到 300,431 bytes，桌面首屏也少約 8 KB。
- **部署**：`SHIOAJI_VERSION` 仍為 1.8.1，`server/`、`deploy/`、`Dockerfile` 沒有改，只需要重建 web；nginx 不用改（新的查詢都在 `/api/v1/` 下，公司標誌由瀏覽器直接向公開網站下載，CSP 沒有限制圖片來源）。
  - 上游新增沒有雜湊的 `public/approval-boot-guard.js`，照既有規則走 no-cache；`deploy/test_nginx_template.py` 改為不要求 `public/` 的 JS 帶雜湊。
- **已知、未修**：同一檔有兩張以上現股當沖先賣在途時，停損可能在第一張結束後就先送出當下可賣的張數，其餘由通知提示未受保護（上游的部分送出規則）。
- **檢查**：`tsc -b` 通過；vitest 全套通過（手機以外 584 檔 9,952 項，手機 202 檔 2,696 項）；玉山 bridge 與 `deploy/` 的 Python 測試通過；`docker compose config -q` 通過；三個入口建置成功。
  - 假資料瀏覽器實測：手機 390 寬深色字級 1、360 寬淺色字級 1.3 的八個畫面沒有水平溢出與例外；桌面新版標準看盤正常載入。
  - 還沒測：真實行情下的即時成交量與美股指數報價、真實的其他通路委託、實機。

### 2026-12-13（上游 295 個提交，Sinotrade v0.1.62～v0.1.64：中性配色、K 線停損停利 OCO、美股夜盤、日虧上限下的平倉、語音播報、Shioaji 1.8.0 → 1.8.1）

- 合併提交 `f39adf24`（上游 `19c2c799`）。`AGENTS.md` 維持不收。
- **這次新增的 fork 接點**（下次合併要保留）：
  - `src/lib/trading-state.ts`：`mergeOrders` 在 `deals` 已是陣列時保留原本的 `status` 物件（玉山的待確認旗標以它為鍵）；快取合併先跑 `esunCacheUpsertRow`，採用快取列時才補 `keepHeldDeals`。
  - `src/lib/order-projection.ts`：floor 規則先用 `esunFloorDeals` 從玉山彙總成交扣掉本筆，否則停放的成交重播時會重複計量。
  - `src/lib/esun/dispatch.ts`：玉山送單成功後也呼叫 `noteStockOrderConditions`（上游只在永豐路徑記錄）。
  - `src/lib/esun/report-adapter.ts`：成交回報帶 `daytrade_short`。
  - `src/hooks/use-watchlist.ts`：`removeSymbol` 伺服器移除失敗時回 `false`（上游改為吞掉錯誤），手機靠它顯示失敗。
  - `src/lib/trade-permission.ts`：玉山 bridge 的 403 不當成永豐金鑰權限問題。
  - `src/design-rules.test.ts`＋`src/test/fork-design-rules.ts`：fork 檔案不套上游介面規則，但下單與刪單呼叫點仍以白名單檢查（新增呼叫點要更新 `FORK_ORDER_CALLS`）。
  - `Dockerfile`：複製 `scripts/chart-fills-demo`（`tsconfig.app.json` 會編譯它）。
- **手機版跟進**：中性強調色（`mobile-design.md` §4.8）、美股圖表全時段含夜盤、待對帳的持倉不能平倉（單筆與批次，送出前再查一次）、移除美股新鮮度徽章。
- **部署**：`SHIOAJI_VERSION` 為 1.8.1，sidecar 映像要重建。`server/`、`deploy/` 沒有改，玉山 bridge 不必重建。
- **同日後續（手機移植，`mobile-design.md` §16 第 25 項）再新增的 fork 接點**：
  - `src/lib/trade.ts`：`placeStockExitByShares` 在日虧上限下的買進，整股與零股分開檢查可回補量（上游全以零股計，整股當沖先賣會被誤擋）。桌面的「平倉」鈕同樣受惠。
  - `src/lib/chart-fills.ts`：`projectChartFills` 的成交先經 `esunTimedDeals`，沒有自己時間的玉山成交不畫在委託時間上。
  - `src/lib/flash-order-totals.ts`：`dealFills` 把這種玉山成交視為沒有時間；`dayShortCoverRoom` 另取不看順序的下界（先賣總量扣掉今天全部現股買進），先賣沒有成交時間時仍能回補（`src/lib/esun/cover-room-untimed.test.ts`）。
  - `src/lib/broadcast/broadcast-hub.ts`：`setBroadcastPaused`，手機在背景時不出聲。
  - `server/esun_trade_server.py`：`esun_fills` 帶 `mat_ts`（見 [esun.md](esun.md)）。**玉山 bridge 要重建才有**；舊 bridge 照常可用，只是重新整理後的玉山成交不標在圖上。
- **已知、未修**：
  - 玉山「已含在快照內」的第二筆成交只提出整體待對帳，沒有標到個別持倉。
  - 日虧上限下的平倉判斷沿用上游 `manualExitCheck`，有兩個邊界：
    - 當天先現股買進、再當沖先賣同量（淨額 0），之後再買同量會被當成回補而放行（上游測試固定了這個規則，桌面與手機相同）。
    - 永豐的先賣旗標只存在送單的那台裝置；在桌面先賣、改用手機回補時查不到旗標，會被當成新倉擋下。要在原裝置回補。
  - `trading-state-401-review.test.ts` 的「R9 perf」是計時測試（門檻 500ms），電腦忙碌時會失敗；單獨跑純上游 354–421ms、合併後 311–376ms。

### 2026-11-29（上游 207 個提交，Sinotrade v0.1.58～v0.1.61：美股看盤與下單、台股庫存明細與沖銷明細、Shioaji 1.7.11 → 1.8.0）

10 個衝突檔，解法已由 rerere 記錄，細節見合併提交 4cd1fd55。原則照舊：上游修改完整保留，再補回 fork 的玉山掛鉤。

- **上游內容**：
  - 美股（複委託 `H` 帳戶）：自選、報價板、K 線、成交明細、下單面板、閃電下單、持倉與今日已實現損益（USD，不和台幣相加）。程式在 `src/lib/us/**`、`us-ticket-body.tsx`、`flash-order-us.tsx`。
  - 台股帳務：持倉列可展開庫存明細、已實現損益可展開沖銷明細（sidecar 的 `position_detail`、`profit_loss_detail`）、30 日已實現損益表；股票數量改以 `unit: 'Share'` 查詢並顯示股數。
  - 交易額度只在交易日 08:30–15:00 查詢；券商暫時查不到資料時顯示灰字與重試，不列為錯誤。
  - API Key 申請導覽、憑證下載導覽：只有桌面 App（Tauri）有，Docker 網頁版與手機版沒有。
- **衝突解法**：
  - `src/lib/shioaji.ts`：`accountQueryPost` 採上游簽章（`guard`、`query`），保留 `esunAccountQuery` 分派。
  - `src/lib/account-store.ts`：上游的 `selectedIntl`（H）與 fork 的 `selectedAccount`（頂欄作用中帳戶）並存。作用中帳戶不含 H：H 可能和證券帳戶同券商同帳號，帳戶鍵會撞在一起；`selectAccount(H)` 只換 `selectedIntl`。
  - `src/components/bottom-dock-account.tsx`：採上游的查詢時段、錯誤分類與沖銷明細。交易額度與預收仍只查永豐帳戶，報表錯誤併入玉山概覽。今日已實現損益的玉山列不展開上游的沖銷明細，維持玉山交易成本明細。
  - `src/components/bottom-dock-positions.tsx`：上游的庫存明細與玉山庫存明細並存；玉山列不顯示上游的展開鈕。
  - `src/components/pnl-panel.tsx`：採上游的 30 日已實現損益表；玉山帳戶經 `esunAccountQuery` 取完整的列，保留 fork 的「範圍跟隨頂欄帳號」。
  - `src/components/order-ticket.tsx`：上游拆成 `OrderTicket`（美股分流）與 `TwOrderTicket`；fork 的信用提醒與信用交易修正都在 `TwOrderTicket` 內。
  - `src/components/settings-dialog.tsx`、`vite.config.ts` 與兩個測試檔：兩邊都保留。
- **玉山跟上的調整**（fork 檔案，另有 `shioaji.ts` 兩處各 2 行的掛鉤）：
  - **數量單位**：玉山已實現損益列的數量原本是張。`esunAccountQuery` 的 `profit_loss` 在 `unit: 'Share'` 時換算回股數；不帶 unit 的呼叫端（手機已實現損益卡）仍是張。
  - **報酬率**：玉山的 `make_per` 已是百分比。上游新的損益表在沒有 `pnl_pct` 時會把 `pr_ratio`（上游為分數）乘 100，+5.71% 會顯示成 +571%。玉山列補上 `pnl_pct`。
  - **逐筆明細**：玉山沒有對應 `position_detail`、`profit_loss_detail` 的查詢。`fetchPositionDetail`、`fetchProfitLossDetailOf` 對玉山帳戶直接拒絕（`esunDetailUnsupported`）。原本沖銷明細會先重查一次當日損益才被拒絕，佔用 bridge 每分鐘的查詢額度，還會改寫帳務分頁用的成交明細 store。30 日損益表的玉山列仍有展開箭頭，展開後顯示「玉山證券帳戶不提供這項逐筆明細」，不發請求。
  - **頂欄帳號切換**（`header-env-menu.tsx`）只列證券與期貨帳戶，不列 H。
- **交易正確性審查**（deep-reviewer，只讀）：沒有找到會把玉山委託或查詢送到永豐 sidecar 的路徑，也沒有把美股合約送成台股單或送到玉山的路徑。
  - `placeStockOrder`、`placeFuturesOrder` 開頭的美股拒絕在玉山分派之前；fork 的下單路徑（手機、觸價、括號、平倉）都收斂到這兩個函式。
  - 美股流程只取 `H` 帳戶（`us-api.ts` 的 `requireH`），玉山帳戶固定是 `S`，不會被挑到。
  - 上方「fork 修正的上游信用交易缺陷」表逐列核對，全部保留。
- **手機版**：
  - 自選清單存在伺服器，桌面與手機共用。桌面把美股加進清單後，手機原本會整張清單排序失敗、移除與調整順序無效。同步當天手機先隱藏美股成員並提示檔數；之後改為顯示美股列（美股看盤，唯讀，見 mobile-design.md §16 第 23 項）。伺服器上的清單不變。
  - 手機不提供美股下單：下單面板拿不到可送出的美股合約，`H` 帳戶不會出現在帳戶切換、持倉、委託與帳務。
  - 首屏 JS 226,592 → 248,110 bytes（+21,518）；加上隱藏美股成員的提示後為 248,325 bytes。增加的部分是上游美股模組，經 `stream.ts`、`shioaji.ts`、`contracts-cache.ts`、`utils/ticksize.ts`、`hooks/use-watchlist.ts` 靜態帶入，不改上游檔案無法拿掉。使用者決定把首屏目標放寬為 ≤300 KiB（307,200 bytes），見 mobile-design.md §13。
- **Docker 部署**：
  - `SHIOAJI_VERSION` 為 v1.8.0，sidecar 映像要重建（`shioaji --version` 為 1.8.0）。這次沒有改 `server/`，玉山 bridge 不必重建。
  - nginx 新增 `location = /openapi.json`，唯讀代理到永豐 sidecar：上游美股帳務以這份文件判斷 sidecar 是否支援美股庫存。沒有這個路徑時請求會落到 `index.html`，有 `H` 帳戶的人會看到「暫時無法確認美股庫存功能」。只允許 GET，同源檢查與標頭處理和 `/api/` 相同；以臨時容器實測，GET 轉給 sidecar，POST 與跨來源請求回 403。
- **已知、未修**：
  - **美股列在 Dock 預設看不到**：fork 的 Dock 範圍預設跟隨頂欄帳號，上游只在「全部帳戶」顯示美股的持倉、委託與帳務。有 `H` 帳戶的人要先把範圍改成「全部帳戶」。目前這個部署的永豐帳號沒有 `H` 帳戶。
  - **手機的交易額度**：正式環境在 08:30–15:00 以外查交易額度，券商回錯誤，手機帳戶頁顯示紅字查詢失敗。上游的時段閘門只加在桌面元件，手機沒有。這不是這次合併造成的。
  - **權證合約預載**：第一次查證券委託前，上游會先等永豐的權證合約表載入，最長 15 秒；玉山帳戶的委託查詢也會等。只影響 sidecar 剛重啟後的第一次查詢。
  - 2026-11-11 列的四項已知問題（桌面背景引擎、現沖回補欄、玉山預約單、K 線停損與融券空單）沒有變。
- **檢查**：
  - `tsc -b` 通過。
  - vitest 全套通過。合併後有 11 個測試檔、22 項失敗，都是測試的 mock 沒跟上上游新增的美股模組、額度查詢時段與 Web Locks 的呼叫方式，修正後全數通過。
  - `python -m unittest server.test_esun_trade_server` 與 `deploy` 測試通過；`docker compose config -q` 通過。
  - web 與 sidecar 映像建置成功。
  - 瀏覽器假資料冒煙測試：手機 10 個頁面（390 寬字級 1、360 寬字級 1.3）與桌面首頁都沒有例外、沒有水平溢出；帳戶清單含 `H`、自選含美股時也一樣。
  - README 沒有變動。

### 2026-11-11（上游 19 個提交，Sinotrade #396 權證觸價與自動停損停利、#399 觸價單帶信用條件、#400 閃電委託合計與買／賣全刪、v0.1.57）

3 個衝突檔，解法已由 rerere 記錄，細節見合併提交。原則照舊：上游修改完整保留，再補回 fork 的玉山掛鉤與信用交易修正。

- **`src/lib/trade.ts`**：import 保留 fork 的 `esunQuickOrderProblem`、`isEsunAccount`，並加入上游的權證函式。`placeStockExitByShares` 保留 fork 的信用了結檢查：只允許融券買進或融資賣出，信用部位不可零股。原本兩段權證檢查換成上游的 `warrantExitBySharesProblem`，語意等價。
- **`src/components/order-ticket.tsx`**：import 取聯集，包含上游的 `warrantProtectProblem` 與 fork 的 `creditLabel`。
- **`src/components/conditional-form.tsx`**（兩處）：同時保留 fork 的 `<CashCreditWarning/>` 與上游 `SendControl` 的 `marketBlock`。
- **交易正確性審查**（deep-reviewer，只讀）：沒有找到會送錯單的路徑。閃電融券面板的觸買不會變成現股買進，融資面板的觸賣也不會變成現股賣出。買全刪／賣全刪會走 fork 的玉山刪單，範圍只限本帳戶、同代碼、同單位、本交易日。依審查結果修了三項：
  - **觸價不支援融券回補**（上游 #399 與 fork 語意衝突）：上游以 fork 已改寫的借券文字拒絕，訊息自相矛盾，3 個上游測試也會失敗。改為 fork 專用文字，並停用融券面板的觸買欄，見上方修正表。不開放「融券回補觸價單」，因為兩個引擎都只收融券賣出，背景引擎（Rust）的原始碼不在 repo 內，無法驗證。
  - **保留量 key 分開**（上游 #399 帶進的缺陷，永豐與玉山都受影響）：見上方修正表。審查第一輪建議連現股當沖先賣也分開；第二輪核對時指出先賣當日沒買回要以庫存交割，分開會超賣，所以只分開融資、融券。測試涵蓋三種在途進場單：融資賣出加融券賣出時，現股停損仍送 2 張（上游一張都不送）；現股賣出、現股當沖先賣仍佔量，只送 1 張。已反向驗證：拿掉修正，或錯加先賣後綴，對應的測試都會失敗。2026-11-10 使用者對桌面版的上游缺陷選擇「等上游修」；這項因為涉及實際保護量，使用者確認這次一起修（2026-11-11），其他桌面版上游缺陷仍逐案詢問。
  - **玉山觸價單在建立時就檢查**（fork 掛鉤）：上游 #396 開放權證觸價與自動停損停利後，玉山帳戶可以掛權證或興櫃的觸價單、停損單，畫面顯示「已掛」，觸發時才被 `esunQuickOrderProblem` 擋下，使用者會以為有保護。`trigger-engine.ts` 的 `withContext` 在選定帳戶之後呼叫 fork 的 `src/lib/esun/trigger-rules.ts` `esunTriggerProblem`，用同一套 `validateEsunStockOrder` 檢查。價格到觸發時才決定，所以零股視為限價，整股依送出方式（預設市價），限價以觸發價代入。收盤前平倉不檢查：它建立時數量為 0，範圍可以是整個帳戶，時間到時由 `conditional/flatten` 逐筆下單、各自檢查玉山規則。數量未定時，不以數量擋下。
- **首屏**：
  - 合併後手機首屏 JS 為 227,626 bytes（225,251 → 227,626，含 F1 的一段文字），超出 ≤220 KiB（225,280）。增加的部分全在上游共用 chunk：
    - `stock-order-conditions`＋`conditional/session`：經 `shioaji.ts` 帶入。
    - `trigger-credit`：經 `boot → tauri → flash-account → flash-trigger` 帶入。
    - `warrant-rules` 也變大了。
  - 要再壓需修改 `src/lib`（手機規格 R2）。曾評估 fork 輕量模組 `src/lib/account-identity.ts`，加上上游 `tauri.ts` 改 1 行 import，可降到 221,665 bytes。使用者選擇不破例，改為放寬首屏目標為 ≤223 KiB（228,352 bytes），見 mobile-design.md §13。
- **已知、未修**：
  - **桌面版（Tauri）背景引擎**：開「背景持續執行」時，玉山的股票觸價單與面板括號單可能交給背景引擎，進而繞過玉山分派。這是合併前就有的問題；網頁版的 `backgroundSupported()` 為 false，不受影響。
  - **現沖回補欄**：玉山委託的現沖回補欄，在查到玉山委託前可能暫時顯示「待確認」。只影響顯示。
  - **玉山預約單**：前一晚掛的玉山預約單若 `ord_date` 是下單日，買全刪、賣全刪不會刪到（全部刪單仍會刪到）。這取決於玉山欄位的語意，未證實。
  - **K 線停損與融券空單**：只持有融券空單時，K 線停損會送出現股買進，不會回補空單。這是合併前就有的上游行為。
- **檢查**：
  - `tsc -b` 通過。
  - vitest 全套通過。合併後、修正前有 3 項失敗，都是上述融券觸買的上游預期；修正後全數通過。
  - `python -m unittest server.test_esun_trade_server`（221 項）與 `deploy` 測試（57 項，略過 3 項）通過。
  - `docker compose config -q` 通過。
  - 這次上游沒有改 `server/`、`deploy/`、`Dockerfile`、`docker-compose.yml`，只重建 web 映像。
  - README 沒有變動。

### 2026-11-10（上游 8 個提交，Sinotrade #393 朱紅錯誤色、#394 權證閃電下單）

4 個衝突檔，解法已由 rerere 記錄，細節見合併提交 156f09a0。原則照舊：上游修改完整保留，再補回 fork 的玉山掛鉤與信用交易修正。

- **`src/lib/trade.ts`**：`placeStockExitByShares` 保留 fork 的信用了結檢查：只允許融券買進或融資賣出，信用部位不可零股。權證零股改用上游的 `isWarrantContract`，並加上上游的外國標的權證市價檢查。
- **`src/lib/shioaji.ts`**：`placeStockOrder` 改為 `warrantOrderProblem ?? stockOrderProblem`。註解保留 fork 的語意：借券類買進才擋，融券買進就是回補，照常送出。權證規則在玉山路由之前，所以玉山的權證委託同樣受保護。
- **`src/components/order-ticket.tsx`**：兩處送單前檢查串成 `warrantOrderProblem ?? esunStockLegProblem ?? stockOrderProblem`，並保留 fork 的 `creditLabel`。
- **`src/components/flash-order.tsx`**：
  - 買賣鈕提示依序為 `warrantMarketBlock`、原本的封鎖、fork 的回補／了結警告。
  - 買鈕保留上游的鎖頭圖示與 fork 的 `{buyCover}`。
  - 持倉列同時保留上游的外國標的權證橫幅，以及 fork 依 cond 分組的持倉（`posGroups`）。
- **手機版跟上的調整**：
  - **權證判斷**：持倉頁平倉的權證零股檢查與 `lineFlowSupported` 改用上游的 `isWarrantContract`。SDK 1.7 以前權證可能標成 STK，此時改看代號；原本的 `isWarrant(security_type)` 判斷不到這種權證。`lineFlowSupported` 改為接收合約，兩個呼叫端都已改，並補上被標成 STK 的權證測試。
  - **配色**：#393 起 `danger` 是獨立的朱紅，不再等於漲跌紅。手機的對比實算測試原本假設「danger＝紅」，已把 `danger` 加入實心填色的驗證；疊上 inkStrong／inkLarge 後白字對比在深色與淺色模式都合格。手機用 `vars.color.danger` 的 40 處自動改為朱紅，「已鎖單」膠囊與確認面板的實心底都有疊墨，所以不需要改用 `dangerSolid`。
- **首屏**：手機首屏 JS 223,999 → 224,668 bytes，增加的部分全來自上游共用 chunk（`src` +544、`theme.css` +134），超出 ≤219 KiB。目標因此放寬為 ≤220 KiB（225,280），見 mobile-design.md §13。
- **fork CI 的時鐘相依測試**（與上游無關）：這次 PR 的 fork-ci 在台北 00:05 執行，`TestMutationContractWithRealSdk.test_unlisted_or_uncertain_sdk_errors_stay_unknown` 失敗（得到 503 ESUN_SESSION_EXPIRED，預期 504 ESUN_OUTCOME_UNKNOWN）。原因：測試的 session 在今日 00:05 寬限之前登入，被換日規則視為前一天的 session，解析錯誤使它失效。已比照 `TestSessionExpiryAndAutoRelogin`，把該類別的台北時鐘固定在 10:00。驗證：時鐘設在 00:00 會重現同一個失敗；在台北 00:01 的模擬時鐘下，全部 221 項橋接測試都通過，沒有其他測試依賴午夜時段。
- **檢查**：
  - `tsc -b` 通過。
  - vitest 共 543 個檔案、8,257 項通過，另有 1 個檔案、2 項略過；這是合併後、手機調整前的結果，調整後受影響的測試另已重跑。
  - `python -m unittest server.test_esun_trade_server` 與 `deploy` 測試通過。
  - `docker compose config -q` 通過；三個映像都建置成功。
  - README 仍只有開頭一段 fork 區塊。

### 2026-11-09（上游 6 個提交，Sinotrade #384／#370：切換環境後自動重啟套用新設定）

沒有衝突，熱點 `hud-header.tsx` 的 3 行掛載也自動合併。`SHIOAJI_VERSION` 仍為 v1.7.11，套件與 lockfile 都沒變。

- **上游內容**：桌面 App（Tauri）的伺服器管理在切換帳號或模擬／正式環境時，會先停掉舊伺服器，選定設定檔後再自動重啟。
  - 實作在 `server-actions.ts` 的 `timedSwitch` 與 `validateProfileSettings`。
  - 頂欄以 `server-env-notice` 顯示切換中或待處理的提示。
  - 這需要原生程式控制伺服器程序，Docker 網頁版與手機版無法使用。
- **網頁版影響**：頂欄新增 `WebServerHint`（`!isTauri`）。
  - 串流斷線時顯示「伺服器未連線；切換模擬／正式環境後，請重新啟動 Shioaji server」，連線恢復後消失。
  - Docker 部署切換永豐環境的方式不變：改 `.env` 的 `SJ_PRODUCTION`，再執行 `docker compose up -d`。
- **手機版**：程式沒有修改。
  - 首屏 JS 由 223,299 增加到 223,501 bytes（+202）。原因是上游 `server-actions.ts` 的新程式被打包進首屏共用的 `trading-state` chunk，手機並沒有使用。
  - 仍在 ≤219 KiB（224,256）以內。
- **檢查結果**：
  - `tsc -b` 通過。
  - vitest 共 533 個檔案、8,060 項通過，另有 1 個檔案、2 項略過。
  - `python -m unittest server.test_esun_trade_server` 與 `deploy` 的測試都通過。
  - `docker compose config -q` 通過；三個映像（esun-bridge、shioaji、runner）都建置成功。
  - 沒有新的 `/api` 路徑或建置期檔案。README 仍只有開頭一段 fork 區塊。

### 2026-11-06（上游 65 個提交，Shioaji 1.7.10 → 1.7.11）

11 個衝突檔，解法已由 rerere 記錄；細節見合併提交 568df3af 的訊息。

- **交易**：
  - `src/lib/trade.ts`：fork 的信用了結檢查與上游的「權證沒有零股」並存。
  - `bottom-dock-positions.tsx`：沿用 fork 的 `refused()`（確定未送出、不對帳），市場判斷改用上游的 `contractMarket()`，權證歸股票。
  - `flash-order.tsx`：採上游 #376 的「平倉鈕常駐」版面，數量與可否平倉仍看 fork 的 `exitNet`。買賣鈕提示遇到信用部位時，優先顯示 fork 的警告。
- **搜尋**：上游重寫了搜尋。
  - `product-search.ts`、`command-palette.tsx`、`App.tsx` 改採上游版本。
  - `stock-index.ts` 的 `searchStocks` 以上游排序為主。fork 的模糊比對（去除前導 0 的代碼、代碼片段、多關鍵字、名稱子序列）只在上游比不到時補上，排在上游命中之後。「50 → 0050」這類去零後完全相符的代碼視同代碼相符。
  - 頂欄與手機快速切換的模糊搜尋因此保留，「台電」「元大50」仍找得到。
  - 「小台」這類期貨根簡稱的比對隨上游改寫移除，請用「台指」或 `MXF`。桌面頂欄的範例文字已改用「台指」。
  - 審查修正：真正的代碼完全相符永遠排在去零相符之前（`6208` 日揚在 `006208` 富邦台50 之前，去零相符為 rank 0.5）。
  - 上游每次搜尋讀股票目錄有 1.2 秒期限。手機搜尋面板與交易頁快速切換開啟時，先以不帶 signal 的 `loadStockCatalog()` 預熱，比照頂欄 focus 時的做法。
  - 商品目錄或名稱目錄改版時，上游會讓進行中的查詢失敗並要求重查。手機 hook 與頂欄改為版本一變就自動重查；頂欄搜尋失敗時提示「按 Enter 重試」，不再顯示「找不到」。
  - 手機版搜尋已在 QA mock 上端對端實測：自選搜尋面板與交易頁快速切換都正常。
- **上游新的建置與執行期依賴**：
  - `vite.config.ts` 匯入 `scripts/dev-etf-proxy.ts`，web 映像的 builder 階段原本沒有複製，`tsc -b` 失敗。已補上，並新增 `deploy/test_dockerfile.py`，檢查 tsconfig 與 vite 設定用到的檔案都有被複製。
  - 上游新增同源路徑 `/metadata/etf/*`、`/metadata/equity/*`，用來向證交所、櫃買中心取得官方名稱；開發時由上面的代理提供。nginx 部署沒有代理這些路徑，請求會落到 `location /` 拿到 `index.html`，執行期解析失敗後，名稱退回券商的權證標的名稱，和同步前相同。
  - 要讓網頁版也拿到官方名稱，需要在 nginx 加固定路徑的對外代理。這是新的對外連線，目前未做。
- **手機版跟上的調整**：
  - 權證持倉可以平倉（`closePlanFor` 改用 `contractMarket()`；權證有零股時先說明原因）。
    lib 的 `resolveContract` 對權證不給漲跌停價（0），所以只有零股腳才要求漲跌停價；整張是市價 IOC，和 lib 相同。
    玉山帳戶在說明面板就以 `esunStockLegProblem` 逐腳檢查。
  - 交易頁持倉摘要、統計格與量單位把權證當股票整股（張）。
  - 逐筆明細與下單面板的權證單位改為「張」。
  - 產業頁測試補上 `GroupFlow.volumeRatio`。
- **玉山**：`validateEsunStockOrder` 只接受 STK，玉山帳戶的權證委託仍在送出前拒絕（確定未送出），訊息改為明說「尚未支援權證委託」。
  玉山 API 是否支援權證，需要在模擬環境實測後再決定。
  桌面持倉面板平倉玉山的權證時，仍是確認之後才被 lib 擋下（也是確定未送出）。若要提前擋，需在上游熱點檔 `trade.ts` 加掛鉤，目前不加。
- **搜尋的延遲載入體積**：上游搜尋本體含 390 筆 ETF 目錄，成為獨立的 `product-search` chunk，約 18.7 KiB gzip。
  閒置預載或第一次開啟搜尋時才下載，手機首屏不受影響。
- **熱點更新**：搜尋相關的 `product-search.ts`、`command-palette.tsx` 與上游已無差異；fork 差異集中在 `stock-index.ts` 的 `searchStocks`（模糊比對後補）。

## 同步後必跑

```bash
pnpm install --frozen-lockfile
pnpm exec tsc -b
pnpm exec vitest run
python -m unittest server.test_esun_trade_server -v
python -m unittest discover -s deploy -p 'test_*.py' -v   # 先建置並設 SHIOAJI_WEB_DIST，否則建置輸出的快取檢查會略過
docker compose config -q
docker build --target esun-bridge -t shioaji-pro-esun-bridge:sync .
docker build --target shioaji     -t shioaji-pro-sinopac:sync .
docker build --target runner      -t shioaji-pro-web:sync .
```

另外檢查：

- [ ] `SHIOAJI_VERSION` 有變更時，`shioaji` 映像會自動改裝對應的 `shioaji-cli`；確認 PyPI 上有該版本，並在 UI 確認 `/api/v1/info` 的版本。
- [ ] 上游 CI 的 pnpm 主版本（`pnpm/action-setup` 的 `version`）若改變，同步更新 `Dockerfile` 的 `PNPM_VERSION`。
- [ ] `vite.config.ts` 仍只有最小的 fork 差異（見上表）。
- [ ] `README.md` 的 fork 內容仍只在開頭的連續區塊，上游本文（從 `# Shioaji Pro — 專業交易終端 Trading Terminal` 到檔尾）未被改動：
  `git diff upstream/main -- README.md` 只有一個從第 1 行開始、只含新增行的 hunk。合併衝突時保留上游本文，再把 fork 區塊放回最前面。
- [ ] 上游若新增 `/api` 路徑、SSE 或 `index.html` 之外的 HTML 入口，確認 `deploy/nginx.conf.template` 的代理與快取規則仍適用。
  其他同源路徑（例如 2026-11 的 `/metadata/*`）在 nginx 會落到 `location /`、回 `index.html`，要確認執行期有後備。
- [ ] 上游若在 `vite.config.ts` 或 tsconfig 加入新的建置期檔案（例如 `scripts/*.ts`），`Dockerfile` 的 builder 階段要一併 COPY。
  `deploy/test_dockerfile.py` 會檢查；web 映像一定要實際建置一次。
- [ ] 手機版（`src/mobile/**`）只呼叫 `src/lib` 既有函式；上游改了 lib 的型別或語意時，手機版的型別檢查、測試與 QA 都要重跑，
  並量測手機首屏（設計規格 §13 的目標）。
- [ ] fork CI（`.github/workflows/fork-ci.yml`）與上游 CI 都通過後，才合併回 `main`。
- [ ] 合併後重新部署：`pnpm run docker:deploy`（或 `./scripts/deploy-docker.sh up`），確認 `docker compose ps` 四個服務（含 `cond-engine`）都 healthy。

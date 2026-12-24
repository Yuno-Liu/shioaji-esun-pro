// src/mobile/lib/deferred-modules.ts — 殼層與預設分頁上「按了才用到」的模組的延遲載入入口（規格 §13 首次載入體積）
//
// 使用端以 retryableLazy＋ModuleErrorBoundary 包起來（route-error-boundary.tsx）；app.tsx 的閒置預載
// （usePrefetchDeferredModules）呼叫同一組函式，第一次開啟時 chunk 通常已在快取。
// 獨立成檔：app.tsx 不必從 watchlist-page 匯入（測試常整個替換這個模組）。
//
// 刻意不延遲：狀態列的面板（帳戶切換、連線詳情與 ResumeGate 確認、解除鎖單）留在首屏。帳戶切換曾試過延遲載入，
// 只省約 0.3 KiB，但載入中點了沒有回饋、殼層也不會 inert，使用者改開下單面板後，帳戶面板晚到會疊上去並搶走焦點，
// 為了這點體積不值得。
/** 漲跌幅排行（自選頁「排行」分段） */
export const loadRankingList = () => import('../components/ranking-list');
/** 自選頁「持倉」分段（依持倉自動列出；只在該分段掛載） */
export const loadHoldingsList = () => import('../components/holdings-list');
/** 自選清單最後的固定清單「股期近月」「股期遠月」（只在選了該分頁時掛載；連同排序鍵） */
export const loadFuturesList = () => import('../components/futures-list');
/** 自選清單表頭的排序鍵（顯示自己的清單時掛載；載入前表頭沒有排序鍵、清單照伺服器順序） */
export const loadWatchSort = () => import('../components/watch-sort');
/**
 * 自選列迷你走勢（canvas＋1 分 K 資料、時段計算）：只有可見列才載入與掛載；
 * 載入前與載入失敗時走勢欄是同尺寸空白佔位，不影響列與頁面。
 */
export const loadWatchSparkline = () => import('../components/watch-sparkline');
/** 自選列的公司標誌圖（連同標誌索引的讀取器 lib/symbol-logos、company-data）：設定開啟時由可見的股票列載入；載入前與失敗時只有名稱第一個字 */
export const loadWatchLogo = () => import('../components/watch-logo');
/** 自選頁商品搜尋面板（按「搜尋」或空清單的「搜尋並加入」才掛載；連同 lib/product-search 約 4 KiB gzip） */
export const loadSearchSheet = () => import('../components/search-sheet');
/** 自選清單名稱面板（新增清單、重新命名；按「＋」或編輯模式的「重新命名」才掛載） */
export const loadWatchListSheet = () => import('../components/watch-list-sheet');
/**
 * 自選編輯模式的列首「−」、列尾「⋯」＋握把與拖曳排序（lib/watch-reorder 的 useListReorder）：只在編輯模式掛載。
 * 載入前與載入失敗時列首、列尾是同尺寸空白佔位，失敗在清單上方顯示「載入失敗」＋［重試］；非編輯模式的列不受影響。
 */
export const loadWatchEditControls = () => import('../components/watch-edit-controls');
/**
 * 通知中心面板（狀態列的鈴）：首屏只有鈴與未讀數（status-bar.tsx），面板第一次開啟才掛載。
 * 這個 chunk 也帶前景憑證到期提醒（notice-center-sheet 轉出 lib/ca-expiry-check 的 runCaExpiryCheck）：
 * 閒置預載序列的最後一項 import 它並執行一次檢查（app.tsx），面板因此第一次開啟時通常已在快取
 * （狀態列面板延遲載入的「點了沒有回饋」風險見上方說明）。兩者共用一個載入入口：首屏少一個載入函式與預載清單項目。
 */
export const loadNoticeCenterSheet = () => import('../components/notice-center-sheet');
/**
 * 自選頁底部指數列的展開面板（加權｜櫃買兩欄：指數、漲跌、成交金額、當日走勢；連同 watch-index-panel.css.ts）：
 * 只在展開時掛載，收合時不載入、不讀 K 線。載入中與載入失敗時指數列顯示收合的兩格。
 */
export const loadWatchIndexPanel = () => import('../components/watch-index-panel');
/** 離開期間的委託清單與明細（點離開期間的通知才載入） */
export const loadAwaySheet = () => import('../components/away-summary-sheet');
/** 到價提醒的監看：有還沒通知的提醒才載入 */
export const loadPriceAlertWatch = () => import('./price-alert-watch');
/** 到價提醒面板（交易頁的鈴、清單長按、通知中心打開時才載入） */
export const loadPriceAlertSheet = () => import('../components/price-alert-sheet');
/** 條件單的背景讀取（待處理數字）：這個瀏覽器連上過條件單伺服器才載入並啟動 */
export const loadCondWatch = () => import('../components/cond/cond-watch');
/** 設定條件單面板（交易頁、持倉頁、條件單清單開啟時才載入） */
export const loadCondWizardSheet = () => import('../components/cond/cond-wizard-sheet');

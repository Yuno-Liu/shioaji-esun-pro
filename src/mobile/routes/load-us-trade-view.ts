// src/mobile/routes/load-us-trade-view.ts — 美股交易頁（唯讀看盤）的延遲載入入口
//
// 只有 #/trade/US:CODE 才 import（不閒置預載）；交易頁本身是延遲載入，首屏不受影響。
// 獨立成檔：測試可以 vi.mock 這個模組控制載入中與失敗（同 components/load-watch-picker-sheet.ts）。
export const loadUsTradeView = () => import('./us-trade-view');

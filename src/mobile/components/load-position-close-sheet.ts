// src/mobile/components/load-position-close-sheet.ts — 交易頁用的平倉面板延遲載入入口（第一次按「平倉」才 import）
//
// 獨立成檔：測試以 vi.mock 這個模組替換面板（同 trade-info/load-trade-chips-sheet）。持倉頁直接載入面板，不經這裡。
export const loadPositionCloseSheet = () => import('./position-close-sheet');

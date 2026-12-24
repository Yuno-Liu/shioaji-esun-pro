// src/mobile/components/market/load-index-overview.ts — 大盤元件的延遲載入入口（市場頁「大盤」分段、加權與櫃買的交易頁共用）
//
// 獨立成檔：測試可以 vi.mock 這個模組（同 load-watch-picker-sheet）。
export const loadIndexOverview = () => import('./index-overview');

// src/mobile/components/load-chart-period-sheet.ts — 圖表「週期」面板的延遲載入入口（規格 §13 首次載入體積）
//
// 只有使用者按圖表工具列的「週期」時才 import（不閒置預載）。獨立成檔：測試可以 vi.mock 這個模組（同 load-watch-picker-sheet）。
export const loadChartPeriodSheet = () => import('./chart-period-sheet');

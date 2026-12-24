// src/mobile/components/derivs/load-deriv-sheet.ts — 「股期・權證」面板的延遲載入入口：按了交易頁的入口才 import，不閒置預載
export const loadDerivSheet = () => import('./deriv-sheet');

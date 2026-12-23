// src/cond/server/shims/number-format-prefs.ts — fork：打包時取代 src/lib/number-format-prefs.ts（讀寫 localStorage）。
// 引擎產生的文字固定使用千分位。

export const getNumberGrouping = (): boolean => true;

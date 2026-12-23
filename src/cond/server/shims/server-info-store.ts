// src/cond/server/shims/server-info-store.ts — fork：打包時取代 src/lib/server-info-store.ts（依賴 react）。
//
// 重用的純函式只在期權的拒單代碼用到它；引擎第一批只有股票。回 undefined 表示「不知道是不是模擬」，
// order-refusal.ts 會因此採用較保守的判斷（結果不明）。

export const knownServerInfo = (): { simulation?: boolean } | undefined => undefined;

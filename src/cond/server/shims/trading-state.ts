// src/cond/server/shims/trading-state.ts — fork：打包時取代 src/lib/trading-state.ts。
// order-outcome.ts 會動態匯入它來更新瀏覽器的委託清單；引擎有自己的對帳，不會呼叫。

export const reconcileOrdersOnce = async (): Promise<void> => undefined;

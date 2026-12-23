// src/test/fork-design-rules.ts — src/design-rules.test.ts 的 fork 設定（docs/fork/upstream-sync.md）
// - fork 自有檔案有自己的設計規格（手機版 docs/fork/mobile-design.md、玉山面板），不套用上游的桌面介面規則（UI-KIT-1 等）。
// - 送單、刪單、改單（UX-TRADE-3）仍然要檢查：新的呼叫點必須在 FORK_ORDER_CALLS 列出，並走既有的確認流程。

const FORK_OWNED = [
    /^src\/mobile\//,
    /^src\/cond\//,
    /^src\/lib\/esun\//,
    /^src\/components\/(?:esun|header-env-menu|header-symbol-search|order-routing-badge|trading-cost-settings)/,
];

export const isForkOwned = (file: string): boolean => FORK_OWNED.some(re => re.test(file));

/** UX-TRADE-3 各規則（鍵＝規則的 what）在 fork 自有檔案裡允許的次數 */
export const FORK_ORDER_CALLS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    送單函式: {
        // 玉山路由：lib/shioaji.ts placeStockOrder 分派到 bridge
        'src/lib/esun/dispatch.ts': 1,
        'src/lib/esun/service.ts': 1,
        // 手機下單：預覽 → 確認面板滑動確認之後才呼叫
        'src/mobile/lib/mobile-order.ts': 4,
        // 手機平倉：確認面板滑動確認之後才呼叫
        'src/mobile/routes/positions-page.tsx': 4,
    },
    '刪單、改單函式': {
        // 伺服器端條件單：只是 effect 的型別名稱，不是呼叫
        'src/cond/core/model.ts': 1,
        'src/lib/esun/adapter.ts': 1,
        'src/lib/esun/dispatch.ts': 3,
        'src/lib/esun/http-driver.ts': 2,
        'src/lib/esun/mock-driver.ts': 1,
        'src/lib/esun/service.ts': 5,
        'src/mobile/components/order-action-sheet.tsx': 6,
        'src/mobile/routes/orders-page.tsx': 4,
    },
};

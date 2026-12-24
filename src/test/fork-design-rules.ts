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
        // 手機平倉（持倉頁、交易頁共用）：確認面板滑動確認之後才呼叫。
        // 從 positions-page.tsx（4 處）移來，多的 1 處是股票限價平倉；維護者 2026-12-24 同意
        'src/mobile/lib/position-close.ts': 5,
    },
    '送單、刪單、改單、預收券款的 API 路徑，背景執行、彈出視窗下單、Agent 下單核可、Agent 送出的 Tauri 命令與命令常數': {
        // 伺服器端條件單：唯一送單與刪單的地方；啟用條件時已滑動確認
        'src/cond/server/sidecar-client.ts': 2,
        // 測試用的假 sidecar，不進任何打包
        'src/cond/testing/fake-sidecar.ts': 2,
    },
    '刪單、改單函式': {
        // 伺服器端條件單（docs/fork/conditional-orders.md）：core 只有指令與 effect 名稱；
        // 真正呼叫券商的只有 dispatcher.ts → sidecar-client.ts，由條件單詳細頁滑動確認後觸發
        'src/cond/core/engine.ts': 1,
        'src/cond/core/model.ts': 2,
        'src/cond/core/orders.ts': 1,
        'src/cond/server/dispatcher.ts': 1,
        'src/cond/server/engine.ts': 2,
        'src/cond/server/http-api.ts': 1,
        'src/cond/server/service.ts': 1,
        'src/cond/server/sidecar-client.ts': 1,
        'src/cond/testing/fake-sidecar.ts': 2,
        'src/mobile/components/cond/cond-detail-sheet.tsx': 4,
        'src/lib/esun/adapter.ts': 1,
        'src/lib/esun/dispatch.ts': 3,
        'src/lib/esun/http-driver.ts': 2,
        'src/lib/esun/mock-driver.ts': 1,
        'src/lib/esun/service.ts': 5,
        'src/mobile/components/order-action-sheet.tsx': 6,
        'src/mobile/routes/orders-page.tsx': 4,
    },
};

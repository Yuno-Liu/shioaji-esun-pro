// src/mobile/lib/deals-csv.ts — 委託頁「成交」分頁匯出 CSV 的資料（只在延遲載入的匯出 chunk）
//
// 欄位與格式由 src/lib/deals-export 產生；這裡只處理手機畫面已有的規則：
// - 只含畫面範圍（帳戶篩選後）的委託；逐筆成交的取捨同 collectDealRows（validDeals）。
// - 成交量和逐筆明細對不上、委託還沒讀到、讀取失敗或待對帳：不匯出並說明。
// - 玉山重新讀取後的成交只有委託時間：成交時間留空並註記，不把委託時間當成交時間（同 dealFillTs）。
// - 委託沒帶名稱時只取合約快取（畫面列的名稱來源），不另外查詢；沒有就留空。
// - 有其他通路的委託時查詢本來就只回一部分：可匯出，但檔名與通知都標明可能不完整。

import { getCachedContract } from '../../lib/contracts-cache';
import { buildDealsCsv, contractNameKey, contractsMissingName, exportFileName, sortDeals, twDealRows, twDealsIncomplete, type DealExportRow } from '../../lib/deals-export';
import { isSharedOrder, SHARED_ORDERS_PARTIAL } from '../../lib/shared-order';
import type { Trade } from '../../lib/types/order';
import { isFuturesTrade, tradeAccountOf } from '../components/order-action-sheet';
import { dealFillTs, isAggregateDeal, missingDealQuantity, validDeals } from './order-fills';

/** queries.orders 之中判斷完整性需要的欄位 */
export interface OrdersReadState {
    updatedAt: number | null;
    needsReconcile: boolean;
    error: string | null;
    reasons?: readonly string[];
}

export const DEAL_NOTE = { aggregate: '彙總成交（均價）', untimed: '券商未提供成交時間' } as const;

export const dealSource = (t: Trade) => ({ t, market: isFuturesTrade(t) ? 'F' as const : 'S' as const, account: tradeAccountOf(t) });

/** 不能匯出的原因；null＝資料齊全 */
export function dealsCsvProblem(trades: readonly Trade[], orders: OrdersReadState): string | null {
    // 待對帳時 store 的 error 也有值（原因文字），所以讀取失敗要看 reasons
    if (orders.updatedAt === null || orders.reasons?.includes('query-failed') || (orders.error && !orders.needsReconcile)) return '委託尚未讀取成功，請按「⟳ 更新」後再匯出';
    if (orders.needsReconcile) return '委託待對帳、可能不完整，請按「對帳」後再匯出';
    const incomplete = trades.filter(t => twDealsIncomplete(t) || missingDealQuantity(t) > 0).length;
    return incomplete > 0 ? `${incomplete} 筆委託的成交量和逐筆明細對不上，請按「⟳ 更新」後再匯出` : null;
}

export function dealCsvRows(trades: readonly Trade[], names: ReadonlyMap<string, string>): DealExportRow[] {
    const rows = trades.flatMap(t => validDeals(t).flatMap(deal => {
        const ts = dealFillTs(t, deal);
        const aggregate = isAggregateDeal(t, deal);
        const one = { ...t, status: { ...t.status, deals: [{ ...deal, ts, seq: aggregate ? '' : deal.seq }] } };
        const note = aggregate ? DEAL_NOTE.aggregate : ts > 0 ? '' : DEAL_NOTE.untimed;
        return twDealRows([{ ...dealSource(t), t: one }], names).map(r => ({ ...r, note }));
    }));
    return sortDeals(rows);
}

function cachedNames(trades: readonly Trade[]): Map<string, string> {
    return new Map(contractsMissingName(trades.map(t => ({ t }))).flatMap(({ code, securityType }) => {
        const name = getCachedContract(code)?.name;
        return name && name !== code ? [[contractNameKey(code, securityType), name] as const] : [];
    }));
}

export function buildDealsFile(trades: readonly Trade[], at: Date): { csv: string; fileName: string; count: number; warning?: string } {
    const rows = dealCsvRows(trades, cachedNames(trades));
    const partial = trades.some(isSharedOrder);
    return {
        csv: buildDealsCsv(rows),
        fileName: exportFileName(partial ? '成交明細（可能不完整）' : '成交明細', at),
        count: rows.length,
        ...(partial ? { warning: SHARED_ORDERS_PARTIAL } : {}),
    };
}

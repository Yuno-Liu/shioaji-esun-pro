// src/mobile/lib/realized-csv.ts — 帳戶頁「已實現損益」匯出 CSV 的資料（只在延遲載入的匯出 chunk）
//
// 畫面上一列就是檔案一列，不另外查歷史。欄位、費稅與淨損益由 src/lib/realized-export 產生。
// 手機列的證券數量以張計（查詢時由股數換算，見 realized-pnl-card 的 fetchRealizedPnl），檔案欄位是股數，這裡換回。
// 名稱同畫面列：列本身、玉山成交明細、合約快取，不另外查詢；沒有就留空。

import { getCachedContract } from '../../lib/contracts-cache';
import { SHARES_PER_LOT } from '../../lib/odd-lot';
import { buildRealizedCsv, realizedFileName, realizedNameKey, type RealizedExportSource } from '../../lib/realized-export';
import type { Account } from '../../lib/types/portfolio';
import type { RealizedPnlResult } from './account-pnl';
import { realizedLookupCode } from './contract-names';

/** 不能匯出的原因；null＝資料齊全 */
export function realizedCsvProblem(result: RealizedPnlResult, state: { loading: boolean; error: string | null }): string | null {
    if (state.loading) return '查詢中，請等查詢完成後再匯出';
    if (state.error) return '上次查詢失敗，畫面是保留的舊資料；查詢成功後再匯出';
    if (result.incomplete || result.errors.length > 0 || result.hints.length > 0) return '部分帳戶或明細沒有查到，查詢成功後再匯出';
    // 券商只回合計、沒有逐筆明細
    const noRows = result.markets.some(m => m.source === 'sum' && m.total !== 0
        && !result.rows.some(r => r.market === m.market && r.accountKey === m.accountKey));
    return noRows ? '券商只提供合計、沒有逐筆明細，無法匯出' : null;
}

/** 列對回查詢帳戶；找不到帳戶就整份不匯出（不能少列） */
export function realizedCsvSources(result: RealizedPnlResult, accounts: readonly Account[]): RealizedExportSource[] {
    return result.rows.map(row => {
        const account = accounts.find(a => a.account_type === row.market && `${a.broker_id}:${a.account_id}` === row.accountKey);
        if (!account) throw new Error('損益列的帳戶不在目前選定的帳戶，請重新查詢');
        const quantity = row.market === 'S' && Number.isFinite(row.quantity) ? Math.round(row.quantity * SHARES_PER_LOT) : row.quantity;
        return { account, market: row.market, row: { ...row, quantity } };
    });
}

export function buildRealizedFile(
    result: RealizedPnlResult, accounts: readonly Account[], knownNames: readonly (string | null | undefined)[], at: Date,
): { csv: string; fileName: string; count: number } {
    const names = new Map<string, string>();
    result.rows.forEach((row, i) => {
        const own = (row as { name?: unknown }).name;
        const name = (typeof own === 'string' && own.trim()) || knownNames[i] || getCachedContract(realizedLookupCode(row.code, row.market))?.name;
        if (name && name !== row.code) names.set(realizedNameKey(row.market, row.code), name);
    });
    return { csv: buildRealizedCsv(realizedCsvSources(result, accounts), names), fileName: realizedFileName(at), count: result.rows.length };
}

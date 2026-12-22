import { describe, expect, it } from 'vitest';
import type { RealizedPnlResult } from './account-pnl';
import { buildRealizedFile, realizedCsvMismatch } from './realized-csv';

const account = { account_type: 'F', broker_id: 'F002', account_id: '1' } as never;
const result = (total: number, source = 'sum') => ({
    rows: [400, 500].map((pnl, i) => ({ id: i, code: 'TXFL6', quantity: 1, pnl, date: '2026-12-22', market: 'F', accountKey: 'F002:1' })),
    markets: [{ market: 'F', accountKey: 'F002:1', total, source }],
}) as unknown as RealizedPnlResult;

describe('逐筆明細與券商合計', () => {
    it('對不上：檔名與通知標明；捨入誤差與列表加總的合計不算', () => {
        expect(realizedCsvMismatch(result(2000))).toBe(true);
        expect(realizedCsvMismatch(result(901))).toBe(false);
        expect(realizedCsvMismatch(result(2000, 'list'))).toBe(false);
        const at = new Date(Date.UTC(2026, 11, 22, 2, 0));
        const bad = buildRealizedFile(result(2000), [account], [], at);
        expect(bad.fileName).toMatch(/（與券商合計不符）\.csv$/);
        expect(bad.warning).toContain('可能不完整');
        const ok = buildRealizedFile(result(900), [account], [], at);
        expect(ok.fileName).not.toContain('不符');
        expect(ok.warning).toBeUndefined();
    });
});

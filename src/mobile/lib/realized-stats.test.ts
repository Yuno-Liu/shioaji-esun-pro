import { describe, expect, it } from 'vitest';
import type { RealizedPnlRow } from './account-pnl';
import { realizedStats, rowDay } from './realized-stats';

const S = (code: string, pnl: number, date = '20261224'): RealizedPnlRow =>
    ({ id: 1, code, quantity: 1, pnl, date, dseq: '', price: 1, pr_ratio: 0, cond: 'Cash', seqno: '', market: 'S', accountKey: 'A:1' });
const F = (code: string, pnl: number, cost: object, date = '2026-12-23') =>
    ({ id: 1, code, quantity: 1, pnl, date, direction: 'Buy', entry_price: 1, cover_price: 1, ...cost, market: 'F', accountKey: 'A:2' }) as RealizedPnlRow;
const market = (total: number | null, m: 'S' | 'F' = 'S', accountKey = 'A:1') => ({ market: m, accountKey, total, source: 'sum' as const });

describe('realizedStats', () => {
    it('勝率、平均賺賠、每日與每檔合計', () => {
        const s = realizedStats({
            rows: [S('2330', 300), S('2330', -100, '20261222'), S('2317', 100, '20261222'), S('0050', 0)],
            markets: [market(300)],
        });
        expect(s).toMatchObject({ counted: 4, wins: 2, losses: 1, winRate: 50, avgWin: 200, avgLoss: -100, partial: false });
        expect(s.days).toEqual([{ date: '2026-12-22', pnl: 0, count: 2 }, { date: '2026-12-24', pnl: 300, count: 2 }]);
        expect(s.symbols.map(x => [x.code, x.pnl, x.count, x.wins])).toEqual([['2330', 200, 2, 1], ['2317', 100, 1, 1], ['0050', 0, 1, 0]]);
    });

    it('期貨用扣掉費稅的淨額判斷輸贏；缺費稅的列不計入並回報筆數', () => {
        const s = realizedStats({
            rows: [F('TXFA7', 50, { fee: 60, tax: 10 }), F('TXFA7', 500, { fee: null, tax: 10 })],
            markets: [market(550, 'F', 'A:2')],
        });
        expect(s).toMatchObject({ counted: 1, excluded: 1, wins: 0, losses: 1, winRate: 0, avgWin: null, avgLoss: -20 });
        expect(s.days).toEqual([{ date: '2026-12-23', pnl: -20, count: 1 }]);
    });

    it('有帳戶查不到，或明細和券商合計對不上：標示不完整', () => {
        expect(realizedStats({ rows: [S('2330', 100)], markets: [market(100), market(null, 'F', 'A:2')] }).partial).toBe(true);
        expect(realizedStats({ rows: [S('2330', 100)], markets: [market(5_000)] }).partial).toBe(true);
        expect(realizedStats({ rows: [S('2330', 100)], markets: [market(100.4)] }).partial).toBe(false);
    });

    it('沒有可計入的列：勝率與平均都是 null，不寫 0', () => {
        expect(realizedStats({ rows: [], markets: [] })).toMatchObject({ winRate: null, avgWin: null, avgLoss: null, days: [], symbols: [] });
    });

    it('日期兩種寫法都認得；認不得的不列入每日', () => {
        expect(rowDay('2026/12/24')).toBe('2026-12-24');
        const s = realizedStats({ rows: [S('2330', 100, '')], markets: [market(100)] });
        expect(s).toMatchObject({ counted: 1, undated: 1, days: [] });
    });
});

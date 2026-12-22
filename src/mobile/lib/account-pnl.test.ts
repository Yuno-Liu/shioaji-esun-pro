// 已實現損益：區間（台北日期）與合計規則（sum 優先、列表加總後備、逐帳戶判斷、|損益| 排序）
import { describe, expect, it } from 'vitest';
import type { ProfitLoss, ProfitLossSummaryTotal } from '../../lib/shioaji';
import {
    aggregateRealizedPnl,
    customRangeBounds,
    customRangeProblem,
    marketPnlTotal,
    PNL_MAX_RANGE_DAYS,
    PNL_ESUN_QUERIES_PER_MIN,
    PNL_PERIODS,
    pnlDateRange,
    pnlRangeDays,
    type PnlPart,
} from './account-pnl';

// 2026-11-05（週四）10:00 台北 = 02:00 UTC
const THU = Date.UTC(2026, 10, 5, 2, 0, 0);

function stockRow(id: number, code: string, pnl: number): ProfitLoss {
    return { id, code, quantity: 1, pnl, date: '20261105', dseq: `D${id}`, price: 100, pr_ratio: 0, cond: 'Cash', seqno: `S${id}` };
}

function sum(pnl: number, rows = 0): ProfitLossSummaryTotal {
    return {
        profitloss_sum: Array.from({ length: rows }, () => ({ code: '2330', quantity: 1, pnl, pr_ratio: 0, entry_price: 0, cover_price: 0, entry_cost: 0, cover_cost: 0, buy_cost: 0, sell_cost: 0, cond: 'Cash', currency: 'TWD' })),
        total: { entry_amount: 0, cover_amount: 0, quantity: 0, buy_cost: 0, sell_cost: 0, pnl, pr_ratio: 0 },
    };
}

describe('pnlDateRange', () => {
    it('uses Taipei dates for today, week (Monday), month and last 30 days', () => {
        expect(pnlDateRange('today', THU)).toEqual({ begin: '2026-11-05', end: '2026-11-05' });
        expect(pnlDateRange('week', THU)).toEqual({ begin: '2026-11-02', end: '2026-11-05' });
        expect(pnlDateRange('month', THU)).toEqual({ begin: '2026-11-01', end: '2026-11-05' });
        expect(pnlDateRange('30d', THU)).toEqual({ begin: '2026-10-07', end: '2026-11-05' });
    });

    it('rolls to the Taipei day even when UTC is still the previous day', () => {
        // 2026-11-08（週日）23:30 UTC = 2026-11-09（週一）07:30 台北
        const mon = Date.UTC(2026, 10, 8, 23, 30);
        expect(pnlDateRange('today', mon)).toEqual({ begin: '2026-11-09', end: '2026-11-09' });
        expect(pnlDateRange('week', mon)).toEqual({ begin: '2026-11-09', end: '2026-11-09' });
        // 週日：本週從週一起算
        const sun = Date.UTC(2026, 10, 8, 2, 0);
        expect(pnlDateRange('week', sun).begin).toBe('2026-11-02');
    });
});

describe('marketPnlTotal', () => {
    it('prefers the summary total when it has data', () => {
        expect(marketPnlTotal([stockRow(1, '2330', 10)], sum(500, 1))).toEqual({ total: 500, source: 'sum' });
        // total 為 0 但有彙總列：仍以 sum 為準
        expect(marketPnlTotal([stockRow(1, '2330', 10)], sum(0, 1))).toEqual({ total: 0, source: 'sum' });
    });

    it('falls back to the list sum when the summary is empty (simulation) or failed', () => {
        expect(marketPnlTotal([stockRow(1, '2330', 10), stockRow(2, '2317', -3)], sum(0))).toEqual({ total: 7, source: 'list' });
        expect(marketPnlTotal([stockRow(1, '2330', 10)], null)).toEqual({ total: 10, source: 'list' });
    });

    it('returns null when neither list nor summary is available', () => {
        expect(marketPnlTotal(null, null)).toEqual({ total: null, source: 'none' });
        expect(marketPnlTotal(null, sum(0))).toEqual({ total: null, source: 'none' });
    });
});

describe('期貨手續費、期交稅與淨損益', () => {
    const fut = (id: number, pnl: number, over: object = { fee: 40, tax: 20 }): ProfitLoss =>
        ({ id, code: 'TXFL6', quantity: 1, pnl, date: '20261105', direction: 'Buy', entry_price: 1, cover_price: 2, ...over }) as ProfitLoss;
    const futSum = (pnl: number, rows: object[]) => ({ ...sum(pnl), profitloss_sum: rows }) as unknown as ProfitLossSummaryTotal;
    const part = (over: Partial<PnlPart>): PnlPart => ({ market: 'F', accountKey: 'f', list: null, sum: null, errors: [], ...over });

    it('費稅只扣一次；證券損益已含費稅不再扣；淨損益等於各列淨額加總', () => {
        const list = [fut(1, 2000), fut(2, -500, { fee: -40, tax: 18 })];
        const r = aggregateRealizedPnl([part({ list, sum: sum(0) }), part({ market: 'S', accountKey: 's', list: [stockRow(1, '2330', 300)], sum: sum(300, 1) })]);
        expect(r.total).toBe(1800);
        expect(r.cost).toEqual({ fee: 80, tax: 38, rows: 2, missing: 0 });
        expect(r.net).toBe(1800 - 118); // (2000−60)＋(−500−58)＋300
    });
    it('任一筆缺費稅：淨損益未知，不當成 0', () => {
        for (const over of [{ fee: 40 }, { tax: 20 }, { fee: null, tax: 20 }, {}]) {
            expect(aggregateRealizedPnl([part({ list: [fut(1, 2000), fut(2, 100, over)] })])).toMatchObject({ total: 2100, net: null, cost: { rows: 1, missing: 1 } });
        }
    });
    it('彙總與列表對得上時費稅取列表；對不上時取彙總列，和合計同一來源', () => {
        const summary = futSum(2000, [{ pnl: 2000, fee: 50, tax: 25 }]);
        expect(aggregateRealizedPnl([part({ list: [fut(1, 2000)], sum: summary })])).toMatchObject({ total: 2000, net: 1940 });
        expect(aggregateRealizedPnl([part({ list: [fut(1, 900)], sum: summary })])).toMatchObject({ total: 2000, net: 1925 });
        expect(aggregateRealizedPnl([part({ list: null, sum: summary })])).toMatchObject({ total: 2000, net: 1925 });
        expect(aggregateRealizedPnl([part({ list: null, sum: futSum(2000, []) })])).toMatchObject({ total: 2000, net: null });
    });
    it('只有證券：淨損益等於合計；期貨整個查不到時不影響其他帳戶', () => {
        const stock = part({ market: 'S', accountKey: 's', list: [stockRow(1, '2330', 300)] });
        expect(aggregateRealizedPnl([stock])).toMatchObject({ total: 300, net: 300, cost: { rows: 0, missing: 0 } });
        expect(aggregateRealizedPnl([stock, part({ errors: ['x'] })])).toMatchObject({ total: 300, net: 300, incomplete: true });
        expect(aggregateRealizedPnl([part({ errors: ['x'] })])).toMatchObject({ total: null, net: null });
    });
});

describe('aggregateRealizedPnl', () => {
    it('decides sum vs list per account and sorts rows by |pnl|', () => {
        const parts: PnlPart[] = [
            { market: 'S', accountKey: '9A95:1', list: [stockRow(1, '2330', 100), stockRow(2, '2317', -900)], sum: sum(1234, 2), errors: [] },
            { market: 'F', accountKey: 'F002:2', list: [stockRow(3, 'TXF', 50)], sum: sum(0), errors: [] },
        ];
        const r = aggregateRealizedPnl(parts);
        expect(r.total).toBe(1234 + 50);
        expect(r.incomplete).toBe(false);
        expect(r.markets.map(m => m.source)).toEqual(['sum', 'list']);
        expect(r.rows.map(x => x.code)).toEqual(['2317', '2330', 'TXF']);
        expect(r.rows[0]).toMatchObject({ market: 'S', accountKey: '9A95:1' });
    });

    it('marks the total incomplete when an account failed entirely', () => {
        const r = aggregateRealizedPnl([
            { market: 'S', accountKey: 'a', list: [stockRow(1, '2330', 10)], sum: null, errors: [] },
            { market: 'F', accountKey: 'b', list: null, sum: null, errors: ['永豐期貨損益明細查詢失敗：x'] },
        ]);
        expect(r.total).toBe(10);
        expect(r.incomplete).toBe(true);
        expect(r.errors).toEqual(['永豐期貨損益明細查詢失敗：x']);
    });

    it('returns null total when every account failed', () => {
        const r = aggregateRealizedPnl([{ market: 'S', accountKey: 'a', list: null, sum: null, errors: ['x'] }]);
        expect(r.total).toBeNull();
        expect(r.rows).toEqual([]);
    });
});

// 自訂區間：固定時間（不依賴今天是星期幾或月初）。2026-11-09 10:00 台北 = 02:00 UTC
const NOW = Date.UTC(2026, 10, 9, 2, 0, 0);

describe('custom range', () => {
    it('adds 自訂 as the last period option', () => {
        expect(PNL_PERIODS.map(p => p.text)).toEqual(['今日', '本週', '本月', '近 30 天', '自訂']);
    });

    it('counts days including both ends; invalid dates count as null', () => {
        expect(pnlRangeDays('2026-11-09', '2026-11-09')).toBe(1);
        expect(pnlRangeDays('2026-10-11', '2026-11-09')).toBe(30);
        // 跨月底與閏年 2 月
        expect(pnlRangeDays('2028-02-28', '2028-03-01')).toBe(3);
        expect(pnlRangeDays('2026-02-30', '2026-03-01')).toBeNull();
        expect(pnlRangeDays('', '2026-03-01')).toBeNull();
    });

    it('allows exactly 180 days (inclusive) and rejects 181 with the current count', () => {
        expect(PNL_MAX_RANGE_DAYS).toBe(180);
        expect(customRangeProblem('2026-05-14', '2026-11-09', NOW)).toBeNull();
        expect(customRangeProblem('2026-05-13', '2026-11-09', NOW)).toBe('區間最多 180 天（目前 181 天）。');
        expect(customRangeProblem('2026-04-23', '2026-11-09', NOW)).toBe('區間最多 180 天（目前 201 天）。');
        // 與今天無關的歷史區間也一樣：180 天可以、181 天不行
        expect(customRangeProblem('2025-01-01', '2025-06-29', NOW)).toBeNull();
        expect(customRangeProblem('2025-01-01', '2025-06-30', NOW)).toMatch(/目前 181 天/);
        expect(customRangeProblem('2026-11-09', '2026-11-09', NOW)).toBeNull();
    });

    it('rejects begin after end, end after today (Taipei), and blank or invalid dates', () => {
        expect(customRangeProblem('2026-11-05', '2026-11-01', NOW)).toBe('起日不能晚於迄日。');
        expect(customRangeProblem('2026-11-01', '2026-11-10', NOW)).toBe('迄日不能晚於今天（2026-11-09）。');
        expect(customRangeProblem('', '2026-11-09', NOW)).toBe('請選擇起日。');
        expect(customRangeProblem('2026-11-01', '', NOW)).toBe('請選擇迄日。');
        expect(customRangeProblem('2026-02-30', '2026-11-09', NOW)).toBe('起日不是有效的日期。');
        expect(customRangeProblem('2026-11-01', '2026/11/09', NOW)).toBe('迄日不是有效的日期。');
        expect(customRangeProblem('0005-01-01', '2026-11-09', NOW)).toBe('起日不是有效的日期。');
    });

    it('uses the Taipei date for "today" even when UTC is still the previous day', () => {
        // 2026-11-09 23:30 UTC = 2026-11-10 07:30 台北
        const late = Date.UTC(2026, 10, 9, 23, 30);
        expect(customRangeProblem('2026-11-01', '2026-11-10', late)).toBeNull();
        expect(customRangeProblem('2026-11-01', '2026-11-11', late)).toBe('迄日不能晚於今天（2026-11-10）。');
    });

    it('bounds: end max = today; begin max = end; begin min = end − 179 days', () => {
        expect(customRangeBounds('2026-11-09', NOW)).toEqual({ endMax: '2026-11-09', beginMax: '2026-11-09', beginMin: '2026-05-14' });
        expect(customRangeBounds('2026-10-01', NOW)).toEqual({ endMax: '2026-11-09', beginMax: '2026-10-01', beginMin: '2026-04-05' });
        // 迄日無效或晚於今天：以今天為準
        expect(customRangeBounds('', NOW).beginMax).toBe('2026-11-09');
        expect(customRangeBounds('2026-12-01', NOW).beginMin).toBe('2026-05-14');
        // 由 min 推得的區間正好是上限
        const b = customRangeBounds('2026-10-01', NOW);
        expect(pnlRangeDays(b.beginMin, '2026-10-01')).toBe(PNL_MAX_RANGE_DAYS);
    });

    it('the E.SUN window stays under the bridge limit of 10 per minute even in the worst case (2 quota per query)', () => {
        // fetchProfitLoss＋fetchProfitLossSummary → 2 個同區間 GET /esun/portfolio/profit-loss；快取未命中才占額度，最壞 2 個
        const worstQuotaPerQuery = 2;
        expect(PNL_ESUN_QUERIES_PER_MIN).toBe(4);
        expect(PNL_ESUN_QUERIES_PER_MIN * worstQuotaPerQuery).toBeLessThan(10);
    });
});

import { describe, expect, it } from 'vitest';
import { settlementShortfall, type ShortfallInput } from './settlement-shortfall';

// 2026-12-24（四）14:00 台北；以 UTC 寫，不受裝置時區影響
const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);
const rows = (t0: number, t1: number, t2: number) => [
    { date: '2026-12-24', amount: t0, T: 0 },
    { date: '2026-12-25', amount: t1, T: 1 },
    { date: '2026-12-28', amount: t2, T: 2 },
];
const check = (patch: Partial<ShortfallInput>) =>
    settlementShortfall({ rows: rows(0, 0, 0), settledAt: NOW, cash: 200_000, balanceAt: NOW, balanceDoubt: null, settleDoubt: null, now: NOW, ...patch });

describe('settlementShortfall', () => {
    it('逐日累計：T+2 的應收不能抵 T+1 的應付', () => {
        expect(check({ rows: rows(0, -250_000, 300_000) })).toEqual({ status: 'short', date: '2026-12-25', amount: 50_000 });
        expect(check({ rows: rows(0, -150_000, -100_000) })).toEqual({ status: 'short', date: '2026-12-28', amount: 50_000 });
        expect(check({ rows: rows(0, -250_000, -50_000) })).toEqual({ status: 'short', date: '2026-12-25', amount: 100_000 });
    });

    it('剛好夠付算足夠；沒有應付款不下結論也不提醒', () => {
        expect(check({ rows: rows(0, -200_000, 0) })).toEqual({ status: 'ok', date: '2026-12-28' });
        expect(check({ rows: rows(0, 0, 9_000) })).toEqual({ status: 'none' });
        // 沒有應付款時餘額是多少都不影響；交割款不可信時就不能這樣說
        expect(check({ cash: null, balanceDoubt: '還沒確認' })).toEqual({ status: 'none' });
        expect(check({ cash: null, settleDoubt: '可能漏了成交' }).status).toBe('unknown');
    });

    it('今天的款項不知道入扣了沒有：兩種算法不同時只說可能不足', () => {
        // 今天應付 15 萬若還沒扣，後面就不夠
        expect(check({ rows: rows(-150_000, -100_000, 0) })).toEqual({ status: 'maybe', date: '2026-12-25', amount: 50_000 });
        // 今天應收 10 萬若還沒入帳，其實夠付
        expect(check({ rows: rows(100_000, -250_000, 0) })).toEqual({ status: 'maybe', date: '2026-12-25', amount: 50_000 });
        // 只有今天的應付、而且不夠付
        expect(check({ rows: rows(-250_000, 0, 0) })).toEqual({ status: 'maybe', date: '2026-12-24', amount: 50_000 });
        // 兩種都不夠
        expect(check({ rows: rows(-10_000, -250_000, 0) })).toMatchObject({ status: 'short', amount: 50_000 });
    });

    it.each<[string, Partial<ShortfallInput>]>([
        ['沒有餘額', { cash: null, rows: rows(0, -1, 0) }],
        ['餘額不能採信', { balanceDoubt: '不是最新', rows: rows(0, -1, 0) }],
        ['餘額是昨天的', { balanceAt: NOW - 86_400_000, rows: rows(0, -1, 0) }],
        ['沒有交割款', { rows: null }],
        ['交割款是昨天的', { settledAt: NOW - 86_400_000 }],
        ['少了 T+1', { rows: rows(0, 0, -500_000).filter(r => r.T !== 1) }],
        ['金額無法辨識', { rows: rows(0, Number.NaN, -500_000) }],
        ['日期無法辨識', { rows: [...rows(0, 0, -500_000).slice(0, 2), { date: '', amount: -1, T: 2 }] }],
        ['成交後還沒更新', { settleDoubt: '成交後交割款尚未更新', rows: rows(0, -500_000, 0) }],
    ])('%s：不下結論，附原因', (_name, patch) => {
        const r = check(patch);
        expect(r.status).toBe('unknown');
        expect(r).toHaveProperty('reasons.0');
    });
});

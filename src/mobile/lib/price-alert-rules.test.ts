// 到價提醒的判斷：方向、已成立的條件不收、只看今天的價、離開期間只算之後新出現的高低點
import { describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import { alertNotice, crossedSince, inSession, planAlert, reached, seenDay, snapshotIsToday, tickPrices, tradeIsToday, trialSnapshot, type AlertPrices } from './price-alert-rules';
import type { PriceAlert } from './price-alerts';

const at = (iso: string) => Date.parse(`${iso}+08:00`);
const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 590, limit_up: 649, limit_down: 531, update_date: '2026/12/24' } as unknown as ContractInfo;
const txf = { code: 'TXFR1', name: '臺股期貨近月', security_type: 'FUT', exchange: 'TAIFEX', target_code: 'TXFA7', reference: 23000, limit_up: 25300, limit_down: 20700, update_date: '2026/12/24', root: 'TXF', category: 'TXF', underlying_kind: 'I', tick: 1 } as unknown as ContractInfo;
const NOW = at('2026-12-24T10:00:00');
const prices = (over: Partial<AlertPrices> = {}): AlertPrices => ({ price: 597, high: 599, low: 588, reference: 590, at: NOW - 1000, ...over });

describe('設定', () => {
    it('方向由現價決定並寫出來', () => {
        expect(planAlert(stock, 'price', '600', prices(), NOW)).toMatchObject({ draft: { kind: 'above', level: 600, seen: { high: 599, low: 588 } }, sentence: expect.stringContaining('漲到 600 以上時通知（比現價高 0.5%）') });
        expect(planAlert(stock, 'price', '590', prices(), NOW)).toMatchObject({ draft: { kind: 'below', level: 590 }, sentence: expect.stringContaining('跌到 590') });
        expect(planAlert(stock, 'pct', '3', prices(), NOW)).toMatchObject({ draft: { kind: 'change', level: 3 }, sentence: expect.stringContaining('漲或跌達 3%') });
    });
    it.each([
        ['price', '597', '現價就是 597'], ['pct', '1', '已經到了'], ['price', '', '請輸入價格'], ['price', 'abc', '請輸入價格'], ['price', '-5', '請輸入價格'], ['pct', '0', '百分比'], ['pct', '500', '百分比'],
    ] as const)('%s %s 不收：%s', (mode, input, text) => {
        expect(planAlert(stock, mode, input, prices(), NOW)).toMatchObject({ problem: expect.stringContaining(text) });
    });
    it('沒有現價、美股與指數不能設', () => {
        expect(planAlert(stock, 'price', '600', null, NOW)).toEqual({ problem: expect.stringContaining('沒有') });
        expect(planAlert({ ...stock, security_type: 'IND' }, 'price', '600', prices(), NOW)).toHaveProperty('problem');
    });
    it('隔天開盤前：昨天的漲跌幅不算今天的，參考價用今天的商品資料', () => {
        const morning = at('2026-12-25T08:00:00');
        const c = { ...stock, update_date: '2026/12/25', reference: 610 } as ContractInfo;
        const plan = planAlert(c, 'pct', '1', prices({ price: 610, at: at('2026-12-24T13:30:00') }), morning);
        expect(plan).toMatchObject({ draft: { kind: 'change', level: 1 }, sentence: expect.stringContaining('616') });
    });
});

describe('到了沒有', () => {
    it('含等於；漲跌幅兩邊都算；參考價不知道不判', () => {
        expect(reached({ kind: 'above', level: 600 }, 600, null)).toBe(true);
        expect(reached({ kind: 'above', level: 600 }, 599, null)).toBe(false);
        expect(reached({ kind: 'below', level: 600 }, 600, null)).toBe(true);
        expect(reached({ kind: 'change', level: 3 }, 103, 100)).toBe(true);
        expect(reached({ kind: 'change', level: 3 }, 97, 100)).toBe(true);
        expect(reached({ kind: 'change', level: 3 }, 102.9, 100)).toBe(false);
        expect(reached({ kind: 'change', level: 3 }, 200, null)).toBe(false);
    });
    it('成交的參考價由漲跌推出來', () => {
        expect(tickPrices(stock, { close: '607.7', high: '610', low: '600', price_chg: '17.7', date: '2026/12/24', time: '10:00:00' }, NOW)?.reference).toBeCloseTo(590);
    });
});

describe('只看今天', () => {
    it('股票：前一天的成交不判；當天收盤後照樣算', () => {
        expect(tradeIsToday(stock, at('2026-12-23T13:30:00'), at('2026-12-24T08:30:00'))).toBe(false);
        expect(tradeIsToday(stock, at('2026-12-23T13:30:00'), at('2026-12-24T09:01:00'))).toBe(false);
        expect(tradeIsToday(stock, at('2026-12-24T13:30:00'), at('2026-12-24T20:00:00'))).toBe(true);
    });
    it('期貨：夜盤跨午夜算同一個交易日，日盤的不算夜盤', () => {
        expect(tradeIsToday(txf, at('2026-12-24T23:00:00'), at('2026-12-25T03:00:00'))).toBe(true);
        expect(tradeIsToday(txf, at('2026-12-25T04:59:00'), at('2026-12-25T08:20:00'))).toBe(true);
        expect(tradeIsToday(txf, at('2026-12-24T13:44:00'), at('2026-12-24T15:01:00'))).toBe(false);
    });
    it('開盤前半小時的快照可能是試撮，不判', () => {
        expect(snapshotIsToday(txf, at('2026-12-25T08:40:00'), at('2026-12-25T08:41:00'))).toBe(false);
        expect(snapshotIsToday(stock, NOW, NOW)).toBe(true);
        expect(trialSnapshot(stock, { datetime: '2026-12-24T08:45:00' })).toBe(true);
        expect(trialSnapshot(stock, { datetime: '2026-12-24T13:30:00' })).toBe(false);
    });
    it('交易時間', () => {
        expect(inSession(stock, NOW)).toBe(true);
        expect(inSession(stock, at('2026-12-24T18:00:00'))).toBe(false);
        expect(inSession(txf, at('2026-12-25T02:00:00'))).toBe(true);
        expect(inSession(txf, at('2026-12-26T12:00:00'))).toBe(false);
    });
});

describe('離開期間曾到價', () => {
    const above = (seen: PriceAlert['seen']) => ({ kind: 'above' as const, level: 600, seen });
    it('之後的新高到了才算；設定前就有的高點不算', () => {
        const seen = seenDay(stock, prices({ high: 599 }));
        expect(crossedSince(stock, above(seen), prices({ price: 595, high: 602 }))).toBe(602);
        expect(crossedSince(stock, above(seen), prices({ high: 599 }))).toBeNull();
        const already = seenDay(stock, prices({ high: 605 }));
        expect(crossedSince(stock, above(already), prices({ high: 605 }))).toBeNull();
        expect(crossedSince(stock, above(already), prices({ high: 606 }))).toBe(606);
    });
    it('隔天是新的一天；上次的高低點不知道就不判', () => {
        const yesterday = seenDay(stock, prices({ high: 605, at: at('2026-12-23T13:30:00') }));
        expect(crossedSince(stock, above(yesterday), prices({ high: 605 }))).toBe(605);
        expect(crossedSince(stock, above(null), prices({ high: 700 }))).toBeNull();
        expect(crossedSince(stock, above({ ...yesterday, high: null }), prices({ high: 700 }))).toBeNull();
    });
    it('有夜盤的商品：換時段後沿用的高點不算', () => {
        const day = seenDay(txf, prices({ high: 23500, at: at('2026-12-24T13:00:00') }));
        const a = { kind: 'above' as const, level: 23400, seen: day };
        expect(crossedSince(txf, a, prices({ price: 23000, high: 23500, at: at('2026-12-24T16:00:00') }))).toBeNull();
        expect(crossedSince(txf, a, prices({ price: 23000, high: 23450, at: at('2026-12-24T16:00:00') }))).toBe(23450);
    });
    it('跌到與漲跌幅看最低價', () => {
        const seen = seenDay(stock, prices({ low: 588 }));
        expect(crossedSince(stock, { kind: 'below', level: 585, seen }, prices({ low: 584 }))).toBe(584);
        expect(crossedSince(stock, { kind: 'change', level: 5, seen }, prices({ low: 560 }))).toBe(560);
        expect(crossedSince(stock, { kind: 'change', level: 5, seen }, prices({ low: 560, reference: null }))).toBeNull();
    });
});

describe('通知', () => {
    const fired = (id: string, code: string, over: Partial<PriceAlert> = {}): PriceAlert => ({ id, code, name: `名${code}`, type: 'STK', kind: 'above', level: 600, createdAt: 1, state: 'fired', seen: null, firedPrice: 601, how: 'live', ...over });
    const none = vi.fn(() => undefined);
    it('一則寫明商品、條件、價格', () => {
        expect(alertNotice([fired('a', '2330')], none)).toMatchObject({ kind: 'info', title: '到價提醒：名2330 2330', body: '漲到 600 以上，成交 601', alerts: [{ code: '2330' }] });
        expect(alertNotice([fired('a', '2330', { how: 'now' })], none).body).toContain('已到價，現價 601');
        expect(alertNotice([fired('a', '2330', { how: 'away' })], none).body).toContain('離開期間曾到價（601）');
    });
    it('好幾則收成一則，內文最多三行', () => {
        const n = alertNotice(['1101', '1102', '1103', '1104', '1105'].map((c, i) => fired(String(i), c)), none);
        expect(n.title).toBe('到價提醒：5 檔');
        expect(n.body!.split('\n')).toHaveLength(4);
        expect(n.alerts).toHaveLength(5);
    });
});

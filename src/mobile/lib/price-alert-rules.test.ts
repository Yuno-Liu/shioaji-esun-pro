// 到價提醒的判斷：方向、已成立的條件不收、只看今天的價、離開期間只算之後新出現的高低點
import { describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import { alertNotice, crossedSince, expired, inSession, planAlert, reached, seenDay, snapshotIsToday, tickPrices, tradeIsToday, trialSnapshot, type AlertPrices } from './price-alert-rules';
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
    it('再設一次：價格沒改就維持原本的方向，已經成立就說明；改了價格才由現價決定', () => {
        const above = { kind: 'above', level: 600 } as const;
        expect(planAlert(stock, 'price', '600', prices(), NOW, above)).toMatchObject({ draft: { kind: 'above', level: 600 } });
        for (const price of [600, 605]) expect(planAlert(stock, 'price', '600', prices({ price }), NOW, above)).toEqual({ problem: expect.stringContaining(`現價 ${price}，原本的「漲到 600 以上」已經成立`) });
        expect(planAlert(stock, 'price', '580', prices({ price: 575 }), NOW, { kind: 'below', level: 580 })).toEqual({ problem: expect.stringContaining('「跌到 580 以下」已經成立') });
        expect(planAlert(stock, 'price', '602', prices({ price: 605 }), NOW, above)).toMatchObject({ draft: { kind: 'below', level: 602 } });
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
    it('最後交易日過了才算到期；連續月份不算', () => {
        const opt = { ...txf, code: 'TXO23000L6', security_type: 'OPT', target_code: null, last_trading_date: '2026-12-24' } as ContractInfo;
        expect(expired(opt, at('2026-12-24T23:59:00'))).toBe(false);
        expect(expired(opt, at('2026-12-25T00:01:00'))).toBe(true);
        expect(expired({ ...opt, last_trading_date: undefined, expiry_date: '2026/12/24' }, at('2026-12-25T00:01:00'))).toBe(true);
        expect(expired({ ...opt, code: 'TXOR1', target_code: 'TXOL6' }, at('2026-12-25T00:01:00'))).toBe(false);
        expect(expired(stock, NOW)).toBe(false);
    });
    it('收盤時刻：股票 13:30、期貨日盤 13:45、夜盤 05:00；17:25 開夜盤的日盤到 16:15', () => {
        const fx = { ...txf, code: 'RHFA7', root: 'RHF', category: 'RHF', underlying_kind: 'E' } as ContractInfo;
        const edges = (c: ContractInfo, times: string[]) => times.map(t => inSession(c, at(t)));
        expect(edges(stock, ['2026-12-24T13:29:00', '2026-12-24T13:31:00'])).toEqual([true, false]);
        expect(edges(txf, ['2026-12-24T13:44:00', '2026-12-24T13:46:00', '2026-12-25T04:59:00', '2026-12-25T05:01:00'])).toEqual([true, false, true, false]);
        expect(edges({ ...txf, target_code: null, last_trading_date: '2026-12-24' } as ContractInfo, ['2026-12-23T16:00:00', '2026-12-24T13:00:00', '2026-12-24T16:00:00', '2026-12-25T01:00:00'])).toEqual([true, true, false, false]);
        expect(edges(fx, ['2026-12-24T16:14:00', '2026-12-24T16:16:00', '2026-12-24T17:30:00', '2026-12-25T05:01:00'])).toEqual([true, false, true, false]);
    });
    it('最後交易日的臺指選擇權、期貨：13:30 就結束；前一天照常到 13:45', () => {
        for (const over of [{ code: 'TXO23000L6', security_type: 'OPT' }, { code: 'TXFL6' }]) {
            const c = { ...txf, target_code: null, last_trading_date: '2026/12/24', ...over } as ContractInfo;
            expect(['2026-12-23T13:44:00', '2026-12-24T13:29:00', '2026-12-24T13:31:00', '2026-12-24T13:44:00'].map(t => inSession(c, at(t)))).toEqual([true, true, false, false]);
        }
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

describe('有夜盤的股票期貨（台積電、聯電、元大台灣50）', () => {
    const at = (s: string) => Date.parse(`${s}+08:00`);
    const cdf = { security_type: 'FUT', exchange: 'TAIFEX', region: 'TW', code: 'CDFA7', root: 'CDF', name: '台積電期貨 202701', underlying_kind: 'S', underlying_code: '2330', delivery_date: '2027-01-20', last_trading_date: '2027-01-20' } as unknown as ContractInfo;
    const other = { ...cdf, code: 'DHFA7', root: 'DHF', name: '鴻海期貨 202701', underlying_code: '2317' } as ContractInfo;
    it('夜盤的成交算現在的，過了午夜也是；日盤的成交到夜盤就不算', () => {
        const now = at('2026-12-25T01:55:00');
        expect(tradeIsToday(cdf, at('2026-12-25T01:53:42'), now)).toBe(true);
        expect(tradeIsToday(cdf, at('2026-12-24T23:40:53'), now)).toBe(true);
        expect(tradeIsToday(cdf, at('2026-12-24T13:40:00'), now)).toBe(false);
        expect(tradeIsToday(cdf, at('2026-12-25T01:53:42'), at('2026-12-25T08:46:00'))).toBe(false);
        expect(tradeIsToday(other, at('2026-12-24T13:40:00'), now)).toBe(false);
    });
    it('交易時間：日盤到 13:45、夜盤 17:25 到 05:00；其他股票期貨沒有夜盤', () => {
        const open = (c: ContractInfo, s: string) => inSession(c, at(`2026-12-24T${s}`));
        expect([open(cdf, '13:44:00'), open(cdf, '13:46:00'), open(cdf, '17:24:00'), open(cdf, '17:26:00'), inSession(cdf, at('2026-12-25T04:59:00')), inSession(cdf, at('2026-12-25T05:01:00'))])
            .toEqual([true, false, false, true, true, false]);
        expect(open(other, '17:26:00')).toBe(false);
    });
    it('日盤與夜盤各記一份高低點；夜盤開盤前的試撮不判', () => {
        const prices = (s: string) => ({ high: 2140, low: 2120, at: at(s) });
        expect(seenDay(cdf, prices('2026-12-24T13:00:00')).key).not.toBe(seenDay(cdf, prices('2026-12-24T18:00:00')).key);
        expect(seenDay(cdf, prices('2026-12-24T18:00:00')).key).toBe(seenDay(cdf, prices('2026-12-25T01:00:00')).key);
        expect(trialSnapshot(cdf, { datetime: '2026-12-24T17:20:00' })).toBe(true);
        expect(trialSnapshot(cdf, { datetime: '2026-12-24T18:20:00' })).toBe(false);
    });
});

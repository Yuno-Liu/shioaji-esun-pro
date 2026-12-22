// 美股自選列的顯示資料（lib/us-row-view.ts）：主價一律一般盤（不取 tick.close）、「昨收」「參考價」、延長時段晶片、
// 盤後結束轉灰、只有快照、全無、未滿 1 美元 4 位。時鐘直接給 UsClock（不依賴執行環境的時區與現在時間）。
import { describe, expect, it } from 'vitest';
import type { SseIndexQuote, SseTick } from '../../lib/types/market';
import type { UsSnapshot } from '../../lib/us/us-history';
import type { UsClock } from '../../lib/us/us-session-view';
import { usWatchRowView } from '../components/us-row-meta';
import { US_PREV_CLOSE_LABEL, US_REFERENCE_LABEL, usRowView } from './us-row-view';

const D = '2026-11-24';
const PREV = '2026-11-23';
const clock = (phase: UsClock['phase'], date = D, lastPost = PREV): UsClock => ({ phase, date, lastPost });
const contract = { us_reference: '190', reference_date: PREV };

const snapshot = (over: Partial<UsSnapshot>): UsSnapshot => ({
    code: 'AAPL', exchange: 'NASDAQ', ts: Date.UTC(2026, 10, 24, 13, 0, 0), tradeDate: D, open: 0, high: 0, low: 0, close: 190,
    reference: 190, changePrice: 0, changeRate: 0, totalVolume: 0, buyPrice: null, sellPrice: null, buyVolume: null, sellVolume: null,
    session: 'Regular', lastPrice: null, ...over,
});

const regularTick = (over: Partial<SseTick> = {}): SseTick => ({
    code: 'AAPL', date: D, time: '10:00:00', open: '189', high: '192', low: '188', close: '193.50', volume: 1, total_volume: 1000, tick_type: 1,
    us: { session: 'Regular', tradeDate: D, ts: Date.UTC(2026, 10, 24, 15, 0, 0), regular: '191.25', regularChg: '1.25', regularPct: '0.66', extClose: '', extHigh: '', extLow: '' },
    ...over,
});

describe('usRowView', () => {
    it('一般盤：主價取 us.regular（不取 tick.close）、漲跌與一般盤高低、總量取 tick', () => {
        const v = usRowView(contract, regularTick(), undefined, clock('regular'));
        expect(v.close).toBe(191.25);
        expect(v.chg).toBeCloseTo(1.25);
        expect(v.pct).toBeCloseTo(0.66, 1);
        expect(v).toMatchObject({ dir: 'up', simtrade: false, high: 192, low: 188, vol: 1000, limit: null, ext: null, prevClose: false, digits: 2, source: 'tick' });
        expect(v.changeNote).toBeUndefined();
        expect(v.fmt!(191.25)).toBe('191.25');
    });

    it('盤前：主價是昨收（漲跌欄「昨收」、不顯示日內區間），盤前晶片對參考價', () => {
        const snap = snapshot({ session: 'PreMarket', open: 0, close: 190, extClose: 191.5, extHigh: 191.8, extLow: 190.2 });
        const v = usRowView(contract, undefined, snap, clock('pre'));
        expect(v).toMatchObject({ close: 190, prevClose: true, changeNote: US_PREV_CLOSE_LABEL, source: 'snapshot', dir: 'flat' });
        expect(v.chg).toBeUndefined();
        expect(v.high).toBeUndefined();
        expect(v.ext).toMatchObject({ session: 'PreMarket', label: '盤前', price: 191.5, closed: false });
        expect(v.ext!.chg).toBeCloseTo(1.5);
    });

    it('盤後：主價是當天一般盤收盤（只有快照），盤後晶片對收盤價；總量取快照', () => {
        const snap = snapshot({ session: 'AfterHours', open: 189, high: 192, low: 188, close: 191.25, changePrice: 1.25, changeRate: 0.66, extClose: 192, totalVolume: 5000 });
        const v = usRowView(contract, undefined, snap, clock('post', D, D));
        expect(v).toMatchObject({ close: 191.25, chg: 1.25, pct: 0.66, dir: 'up', prevClose: false, source: 'snapshot', high: 192, low: 188, vol: 5000 });
        expect(v.changeNote).toBeUndefined();
        expect(v.ext).toMatchObject({ session: 'AfterHours', label: '盤後', price: 192, closed: false });
        expect(v.ext!.chg).toBeCloseTo(0.75);
    });

    it('夜盤時段還沒有夜盤成交：保留盤後價並轉灰（closed），無障礙名稱加「（已收盤）」', () => {
        const snap = snapshot({ session: 'AfterHours', open: 189, high: 192, low: 188, close: 191.25, changePrice: 1.25, changeRate: 0.66, extClose: 192 });
        const v = usRowView(contract, undefined, snap, clock('overnight', '2026-11-25', D));
        expect(v.ext).toMatchObject({ session: 'AfterHours', closed: true });
        const row = usWatchRowView(contract, undefined, snap, clock('overnight', '2026-11-25', D));
        expect(row.ariaNote).toBe('盤後 192.00 +0.39%（已收盤）');
        expect(row.meta).toBeTruthy();
    });

    it('只有合約參考價：價格欄顯示參考價、漲跌欄「參考價」', () => {
        const v = usRowView(contract, undefined, undefined, clock('regular'));
        expect(v).toMatchObject({ close: 190, changeNote: US_REFERENCE_LABEL, source: 'reference', dir: 'flat', prevClose: false });
        expect(v.chg).toBeUndefined();
        expect(v.vol).toBeUndefined();
    });

    it('全無：沒有價格、沒有標示（列顯示「—」）', () => {
        const v = usRowView({}, undefined, undefined, clock('regular'));
        expect(v).toMatchObject({ source: 'none', dir: 'flat', ext: null, prevClose: false });
        expect(v.close).toBeUndefined();
        expect(v.changeNote).toBeUndefined();
    });

    it('未滿 1 美元：價格與漲跌都 4 位', () => {
        const snap = snapshot({ session: 'Regular', open: 0.5, high: 0.52, low: 0.49, close: 0.5123, changePrice: 0.01, changeRate: 1.99 });
        const v = usRowView(contract, undefined, snap, clock('regular'));
        expect(v.digits).toBe(4);
        expect(v.fmt!(v.close!)).toBe('0.5123');
        expect(v.fmt!(v.chg!)).toBe('0.0100');
    });
});

describe('usWatchRowView：美股指數（US:IND:COMP）', () => {
    const comp = { security_type: 'IND', reference: 24_000, trading_suspended: true } as const;
    const index: SseIndexQuote = { code: 'US:IND:COMP', exchange: 'NASDAQ', date: D, time: '09:47:22', reference: '24000', open: '24010', high: '24100.5', low: '23990', close: '24063.4' };

    it('即時讀 quote.index：兩位小數、漲跌對參考價、日內區間；沒有晶片、徽章、漲跌停與總量', () => {
        const v = usWatchRowView(comp, { tick: undefined, index }, snapshot({ close: 23_900 }), clock('pre'));
        expect(v).toMatchObject({ close: 24_063.4, dir: 'up', high: 24_100.5, low: 23_990, limit: null, ext: null, ref: 24_000 });
        expect(v.fmt!(v.close!)).toBe('24,063.40');
        expect(v.fmt!(v.chg!)).toBe('63.40');
        expect(v.pct).toBeCloseTo(0.2642, 4);
        expect(v.meta).toBeUndefined();
        expect(v.vol).toBeUndefined();
        expect(v.changeNote).toBeUndefined();
    });

    it('報價沒有參考價時用 contract.reference；同代碼個股的 tick 不採用', () => {
        const v = usWatchRowView(comp, { tick: regularTick(), index: { ...index, reference: '', close: '23880' } }, undefined, clock('regular'));
        expect(v).toMatchObject({ close: 23_880, chg: -120, dir: 'down' });
        expect(usWatchRowView(comp, { tick: regularTick(), index: undefined }, undefined, clock('regular')).close).toBeUndefined();
    });

    it('只有快照：收盤與快照自己的漲跌；快照收盤 0 或什麼都沒有時沒有價格（列顯示「—」）', () => {
        const v = usWatchRowView(comp, undefined, snapshot({ close: 23_900, changePrice: -50 }), clock('closed' as UsClock['phase']));
        expect(v).toMatchObject({ close: 23_900, chg: -50, dir: 'down', source: 'snapshot' });
        for (const snap of [undefined, snapshot({ close: 0 })]) {
            const none = usWatchRowView(comp, undefined, snap, clock('regular'));
            expect(none).toMatchObject({ dir: 'flat', source: 'none' });
            expect([none.close, none.chg, none.pct, none.changeNote]).toEqual([undefined, undefined, undefined, undefined]);
        }
    });
});

describe('usWatchRowView：美股指數的舊報價與快照取較新的', () => {
    const comp = { security_type: 'IND', reference: 24_000, trading_suspended: false } as const;
    // quote_idx 的日期是斜線；14:00:00 美東＝19:00:00Z
    const index: SseIndexQuote = { code: 'US:IND:COMP', exchange: 'NASDAQ', date: '2026/11/24', time: '14:00:00.115000', reference: '24000', open: '24010', high: '24100', low: '23990', close: '24050' };
    const view = (over: Partial<UsSnapshot>, idx: Partial<SseIndexQuote> = {}) =>
        usWatchRowView(comp, { tick: undefined, index: { ...index, ...idx } }, snapshot({ close: 24_200, changePrice: 200, high: 24_250, low: 23_950, ...over }), clock('post'));

    it('同一天較新、或交易日較新的快照蓋過舊報價：價格、漲跌、高低一起換', () => {
        const official = { close: 24_200, chg: 200, high: 24_250, low: 23_950, source: 'snapshot' };
        expect(view({ ts: Date.UTC(2026, 10, 24, 21, 0, 5) })).toMatchObject(official);
        expect(view({ tradeDate: '2026-11-25', ts: null })).toMatchObject(official);
    });

    it('快照較舊、同一秒、前一天、沒有價格或沒有時間：照用即時報價', () => {
        const live = { close: 24_050, chg: 50, source: 'tick' };
        expect(view({ ts: Date.UTC(2026, 10, 24, 18, 59, 59) })).toMatchObject(live);
        expect(view({ ts: Date.UTC(2026, 10, 24, 19, 0, 0, 900) })).toMatchObject(live);
        expect(view({ tradeDate: PREV, ts: Date.UTC(2026, 10, 23, 21, 0, 5) })).toMatchObject(live);
        expect(view({ tradeDate: '2026-11-25', close: 0 })).toMatchObject(live);
        expect(view({ ts: null })).toMatchObject(live);
        expect(view({ ts: Date.UTC(2026, 10, 24, 21, 0, 5) }, { date: '' })).toMatchObject(live);
    });
});

describe('usWatchRowView：徽章', () => {
    it('暫停交易徽章進入 meta 與 ariaNote；一般商品不顯示', () => {
        const row = usWatchRowView({ ...contract, trading_suspended: true }, undefined, undefined, clock('regular'));
        expect(row.ariaNote).toBe('暫停交易');
        const plain = usWatchRowView(contract, undefined, undefined, clock('regular'));
        expect(plain.meta).toBeUndefined();
        expect(plain.ariaNote).toBeUndefined();
    });
});

describe('usRowView：迷你走勢的基準（ref）', () => {
    it('當天一般盤已開盤：收盤 − 漲跌（當天的前收）；盤前、只有合約參考價時沒有', () => {
        expect(usRowView(contract, regularTick(), undefined, clock('regular')).ref).toBeCloseTo(190);
        const post = snapshot({ session: 'AfterHours', open: 189, high: 192, low: 188, close: 191.25, changePrice: 1.25, changeRate: 0.66, extClose: 192 });
        expect(usRowView(contract, undefined, post, clock('post', D, D)).ref).toBeCloseTo(190);
        expect(usRowView(contract, undefined, snapshot({ session: 'PreMarket', open: 0, extClose: 191.5 }), clock('pre')).ref).toBeUndefined();
        expect(usRowView(contract, undefined, undefined, clock('regular')).ref).toBeUndefined();
    });
});

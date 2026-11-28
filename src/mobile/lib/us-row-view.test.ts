// 美股自選列的顯示資料（lib/us-row-view.ts）：主價一律一般盤（不取 tick.close）、「昨收」「參考價」、延長時段晶片、
// 盤後結束轉灰、只有快照、全無、未滿 1 美元 4 位。時鐘直接給 UsClock（不依賴執行環境的時區與現在時間）。
import { describe, expect, it } from 'vitest';
import type { SseTick } from '../../lib/types/market';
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
        const row = usWatchRowView(contract, undefined, snap, clock('overnight', '2026-11-25', D), null);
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

describe('usWatchRowView：徽章', () => {
    it('暫停交易與行情延遲／過時徽章進入 meta 與 ariaNote；Realtime 不顯示', () => {
        const row = usWatchRowView({ ...contract, trading_suspended: true }, undefined, undefined, clock('regular'), 'Delayed');
        expect(row.ariaNote).toBe('暫停交易，行情延遲');
        expect(usWatchRowView(contract, undefined, undefined, clock('regular'), 'Stale').ariaNote).toBe('行情過時');
        const plain = usWatchRowView(contract, undefined, undefined, clock('regular'), 'Realtime');
        expect(plain.meta).toBeUndefined();
        expect(plain.ariaNote).toBeUndefined();
    });
});

// 股期、權證清單的行情判斷（lib/deriv-prices.ts）：哪些快照算有成交、屬於哪一天；權證的篩選與排序
import { describe, expect, it } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import { FUTURES_2330, WARRANTS_2330 } from './__fixtures__/stock-derivs';
import { bidAskSpread, daysLeft, DEFAULT_WARRANT_FILTER, filterWarrants, moneyness, moneynessText, newestTradeDay, priceView, sortWarrants, tradeOf } from './deriv-prices';

const at = (t: string) => Date.parse(`${t}+08:00`);
const stock = { security_type: 'STK', code: '2330', exchange: 'TSE', target_code: null, name: '台積電' } as unknown as ContractInfo;
const fut = FUTURES_2330[0]!;
const snap = (datetime: string, over: Partial<Snapshot> = {}): Snapshot => ({ code: 'X', datetime, close: 2120, change_price: -5, total_volume: 10, buy_price: 0, sell_price: 0, ...over }) as Snapshot;

describe('快照算不算有成交', () => {
    const ask = at('2026-12-25T10:30:00');
    it('今天盤中的成交：價格、漲跌、量與時間', () => {
        const t = tradeOf(fut, snap('2026-12-25T10:29:58.123456'), ask)!;
        expect(t).toMatchObject({ day: '2026-12-25', time: '10:29', price: 2120, change: -5, volume: 10 });
        expect(t.pct).toBeCloseTo((-5 / 2125) * 100);
    });

    it.each([
        ['成交量是 0', snap('2026-12-25T10:29:00', { total_volume: 0 }), ask],
        ['價格是 0', snap('2026-12-25T10:29:00', { close: 0 }), ask],
        ['沒有時間', snap(''), ask],
        ['開盤前半小時，可能是試撮', snap('2026-12-25T08:40:00'), at('2026-12-25T08:41:00')],
        ['時間是當天 00:00:01，盤中查的', snap('2026-12-25T00:00:01'), ask],
        ['週末的時間', snap('2026-12-26T10:00:00'), at('2026-12-26T14:00:00')],
        ['時刻比查詢還晚（當天 14:30，10:30 查的）', snap('2026-12-25T14:30:00'), ask],
        ['比查詢還晚的日期', snap('2026-12-28T10:00:00'), ask],
    ])('不算：%s', (_name, s, asked) => {
        expect(tradeOf(fut, s, asked)).toBeNull();
    });

    it('收盤後才查、時間是當天 00:00:01 或還沒到的 14:30：算當天的，但不寫時間', () => {
        for (const t of ['00:00:01', '14:30:00']) {
            expect(tradeOf(stock, snap(`2026-12-25T${t}`), at('2026-12-25T14:00:00'))).toMatchObject({ day: '2026-12-25', time: null, price: 2120 });
        }
    });

    it('股票 08:50 還沒開盤、股期已經開盤：各看各的開盤時間', () => {
        const asked = at('2026-12-25T08:51:00');
        expect(tradeOf(fut, snap('2026-12-25T08:50:00'), asked)).not.toBeNull();
        expect(tradeOf(stock, snap('2026-12-25T08:50:00'), asked)).toBeNull();
    });
});

describe('一個畫面只用一個交易日', () => {
    const asked = at('2026-12-25T10:30:00');
    const today = { asked, snapshot: snap('2026-12-25T10:00:00') };
    const old = { asked, snapshot: snap('2026-12-24T13:44:00') };

    it('遠月今天沒有成交、快照是昨天的：不顯示價格', () => {
        const day = newestTradeDay([{ contract: stock, answer: today }, { contract: fut, answer: old }]);
        expect(day).toBe('2026-12-25');
        expect(priceView(fut, old, day)).toEqual({ kind: 'none' });
        expect(priceView(stock, today, day).kind).toBe('trade');
    });

    it('全部都是昨天的（開盤前、假日）：用昨天，由畫面說明', () => {
        expect(newestTradeDay([{ contract: stock, answer: old }, { contract: fut, answer: undefined }])).toBe('2026-12-24');
        expect(priceView(stock, old, '2026-12-24').kind).toBe('trade');
    });

    it('還沒查到、回覆裡沒有、時間不明分別說明', () => {
        expect(priceView(fut, undefined, null).kind).toBe('waiting');
        expect(priceView(fut, { asked, snapshot: null }, null).kind).toBe('missing');
        expect(priceView(fut, { asked, snapshot: snap('2026-12-25T00:00:01') }, '2026-12-25').kind).toBe('unsure');
        expect(newestTradeDay([])).toBeNull();
    });

    it('買賣價差只用同一天的五檔；少一邊時說是哪一邊', () => {
        const book = (over: Partial<Snapshot>, t = '2026-12-25T10:00:00') => bidAskSpread(fut, { asked, snapshot: snap(t, over) }, '2026-12-25');
        expect(book({ buy_price: 0.95, sell_price: 1 })).toBeCloseTo(5);
        expect(book({ buy_price: 0.95, sell_price: 1, total_volume: 0 })).toBeCloseTo(5);
        expect(book({ sell_price: 1 })).toBe('no-bid');
        expect(book({ buy_price: 1 })).toBe('no-ask');
        expect(book({})).toBeNull();
        expect(book({ buy_price: 1.1, sell_price: 1 })).toBeNull();
        expect(book({ buy_price: 0.95, sell_price: 1 }, '2026-12-24T13:00:00')).toBeNull();
        expect(bidAskSpread(fut, undefined, '2026-12-25')).toBeNull();
    });
});

describe('權證', () => {
    const rows = WARRANTS_2330.map(w => ({ code: w.code, put: w.call_put === 'P', strike: w.strike_price!, expiry: w.expiry_date!, lastDay: w.last_trading_date! }));
    const TODAY = '2026-12-25';
    const SPOT = 2120;
    const codes = (over: Partial<typeof DEFAULT_WARRANT_FILTER> = {}, spot: number | null = SPOT, today = TODAY) => filterWarrants(rows, { ...DEFAULT_WARRANT_FILTER, ...over }, spot, today).map(w => w.code);

    it('價內外除以股價：認購履約價低於股價是價內，認售相反', () => {
        expect(moneynessText(moneyness({ put: false, strike: 1908 }, SPOT))).toBe('價內 10.0%');
        expect(moneynessText(moneyness({ put: true, strike: 1908 }, SPOT))).toBe('價外 10.0%');
        expect(moneynessText(moneyness({ put: true, strike: 2120 }, SPOT))).toBe('價平');
        expect(daysLeft('2027-01-24', TODAY)).toBe(30);
    });

    it('預設：認購、30 天以上、股價 ±15% 內', () => {
        expect(codes()).toEqual(['044850', '054460', '054561', '034510', '035014', '035579', '035234', '035657']);
        expect(codes({ put: true })).toEqual(['03074T', '03163T']);
    });

    it('到期的三個範圍不重疊、不漏；全部含不到 30 天的；最後交易日過了就不列', () => {
        expect(codes({ expiry: '30-90' })).toEqual(['044850', '054460', '054561']);
        expect(codes({ expiry: '90-180' })).toEqual(['034510', '035014', '035579']);
        expect(codes({ expiry: '180+' })).toEqual(['035234', '035657']);
        expect(codes({ expiry: 'all' })).toContain('050508');
        // 還沒到期，但最後交易日（12/24）已經過了
        expect(codes({ expiry: 'all' })).not.toContain('038209');
        expect(codes({ expiry: 'all' }, SPOT, '2027-01-27')).not.toContain('054460');
    });

    it('價內外全部、或沒有股價時不篩', () => {
        expect(codes({ money: '5' })).toEqual(['044850']);
        expect(codes({ money: 'all' })).toContain('030157');
        expect(codes({}, null)).toContain('030157');
        expect(codes({ put: true, money: 'all' })).toContain('03726B');
    });

    it('排序：接近股價、到期、成交量；沒有量的當 0，同值依接近股價', () => {
        const list = filterWarrants(rows, DEFAULT_WARRANT_FILTER, SPOT, TODAY);
        const order = (sort: Parameters<typeof sortWarrants>[1], v = new Map<string, number>()) => sortWarrants(list, sort, SPOT, v).map(w => w.code);
        expect(order('money').slice(0, 2)).toEqual(['044850', '054561']);
        expect(order('expiry').slice(0, 2)).toEqual(['054460', '054561']);
        expect(order('volume', new Map([['035014', 500], ['034510', 900]])).slice(0, 3)).toEqual(['034510', '035014', '044850']);
    });
});

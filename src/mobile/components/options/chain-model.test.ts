// T 字報價的純計算：列、價平、即時範圍、一格的內容（沒成交、舊成交、只有一邊、0 元買價）、基準的取法、時段
import { describe, expect, it } from 'vitest';
import type { ChainContract, OptionExpiry } from '../../../lib/option-expiry';
import type { Snapshot, SseBidAsk } from '../../../lib/types/market';
import { janContracts } from './chain-test-data';
import {
    bookMatches, buildRows, chainSession, contractsFrom, expiryLabel, guessIndex, LIVE_CAP, liveWindow, nearestIndex, pickReference, quoteText, referenceText,
    sideAriaLabel, sideView, tradeText,
} from './chain-model';

const at = (s: string) => Date.parse(`${s}+08:00`);
const rows = buildRows(janContracts() as ChainContract[]);
const c = rows[30]!.call!;
const snap = (over: Partial<Snapshot> = {}) => ({ code: c.code, datetime: '2026-12-24 10:30:00', close: 1540, buy_price: 1535, sell_price: 1550, total_volume: 8, ...over }) as Snapshot;
const book = (bid: string, bv: number, ask: string, av: number) => ({ code: c.code, date: '2026-12-24', time: '10:31:00', bid_price: [bid], bid_volume: [bv], ask_price: [ask], ask_volume: [av] }) as unknown as SseBidAsk;
const NOW = at('2026-12-24T10:31:00');

describe('列與範圍', () => {
    it('每個履約價一列，由小到大；缺一邊的留空', () => {
        expect(rows).toHaveLength(61);
        expect(rows[30]).toMatchObject({ strike: 37400, call: { code: 'TXO37400A7' }, put: { code: 'TXO37400M7' } });
        const lone = buildRows([rows[3]!.put!, rows[1]!.call!]);
        expect(lone.map(r => [r.strike, !!r.call, !!r.put])).toEqual([[34500, true, false], [34700, false, true]]);
    });
    it('價平是最近的履約價；沒有基準時不猜，只用參考價決定起始位置', () => {
        expect(rows[nearestIndex(rows, 37449)]!.strike).toBe(37400);
        expect(nearestIndex(rows, null)).toBe(-1);
        expect(nearestIndex(rows, 0)).toBe(-1);
        expect(rows[guessIndex(rows)]!.strike).toBe(37400);
    });
    it('即時範圍最多 12 檔、不超出兩端；畫面還在範圍內就不換', () => {
        const a = liveWindow({ first: 26, last: 34 }, 61, null);
        expect(a.last - a.first + 1).toBe(LIVE_CAP);
        expect(liveWindow({ first: 26, last: 34 }, 61, a)).toBe(a);
        expect(liveWindow({ first: a.first, last: a.first + 8 }, 61, a)).toBe(a);
        const b = liveWindow({ first: 40, last: 48 }, 61, a);
        expect(b.first).toBeLessThanOrEqual(40);
        expect(b.last).toBeGreaterThanOrEqual(48);
        expect(liveWindow({ first: 55, last: 60 }, 61, null)).toEqual({ first: 49, last: 60 });
        expect(liveWindow({ first: 0, last: 3 }, 4, null)).toEqual({ first: 0, last: 3 });
        const tall = liveWindow({ first: 10, last: 30 }, 61, null);
        expect(tall.last - tall.first + 1).toBe(LIVE_CAP);
    });
    it('離中心近的合約在前', () => {
        expect(contractsFrom(rows, { first: 29, last: 31 }, 30).map(x => x.strike_price)).toEqual([37400, 37400, 37300, 37300, 37500, 37500]);
    });
});

describe('一格的內容', () => {
    it('即時：0 元買價與沒有量的都是沒有買價', () => {
        const v = sideView(c, book('0', 0, '0.1', 30), snap(), NOW, NOW);
        expect(v).toMatchObject({ quote: 'live', bid: null, ask: 0.1 });
        expect([quoteText(v, 'bid'), quoteText(v, 'ask')]).toEqual(['無', '0.1']);
    });
    it('快照：一邊沒有、兩邊都沒有、伺服器沒給、還沒讀', () => {
        expect(sideView(c, undefined, snap({ buy_price: 0 }), NOW, NOW)).toMatchObject({ quote: 'snapshot', bid: null, ask: 1550, at: NOW });
        const none = sideView(c, undefined, snap({ buy_price: 0, sell_price: 0 }), NOW, NOW);
        expect(none.quote).toBe('empty');
        expect(quoteText(none, 'bid')).toBe('—');
        expect(sideView(c, undefined, undefined, NOW, NOW).quote).toBe('missing');
        expect(sideView(c, undefined, undefined, null, NOW).quote).toBe('none');
    });
    it('成交：沒有量時 close 是參考價，不當成交；前一個時段的、時間在未來的都說是舊成交', () => {
        expect(tradeText(sideView(c, undefined, snap(), NOW, NOW))).toBe('成交 1,540');
        expect(tradeText(sideView(c, undefined, snap({ total_volume: 0 }), NOW, NOW))).toBe('尚無成交');
        expect(tradeText(sideView(c, undefined, snap({ datetime: '2026-12-23 13:44:00' }), NOW, NOW))).toBe('舊成交 1,540');
        expect(tradeText(sideView(c, undefined, snap({ datetime: '2026-12-24 14:30:00' }), NOW, NOW))).toBe('舊成交 1,540');
        expect(tradeText(sideView(c, undefined, snap({ datetime: '' }), NOW, NOW))).toBe('舊成交 1,540');
    });
    it('夜盤：日盤的成交是舊的，跨午夜還是同一個夜盤', () => {
        const night = at('2026-12-25T01:00:00');
        expect(sideView(c, undefined, snap({ datetime: '2026-12-24 13:40:00' }), night, night).trade).toBe('old');
        expect(sideView(c, undefined, snap({ datetime: '2026-12-24 22:00:00' }), night, night).trade).toBe('now');
    });
    it('無障礙名稱說出即時或快照時間、價內', () => {
        expect(sideAriaLabel('call', 37400, sideView(c, undefined, snap({ buy_price: 0 }), NOW, NOW), true, '10:31:00'))
            .toBe('買權 37,400，價內，沒有買價，賣價 1,550，10:31:00 的快照，成交 1540，開啟交易頁');
    });
    it('五檔與快照不同；快照兩邊都空時不判斷', () => {
        expect(bookMatches(c, book('1535', 1, '1550', 1), snap())).toBe(true);
        expect(bookMatches(c, book('1530', 1, '1550', 1), snap())).toBe(false);
        expect(bookMatches(c, book('1530', 1, '1550', 1), snap({ buy_price: 0, sell_price: 0 }))).toBeNull();
        expect(bookMatches(c, book('0', 0, '0', 0), snap({ buy_price: 0, sell_price: 0 }))).toBe(true);
    });
});

describe('價平的基準', () => {
    const index = (datetime: string) => ({ code: 'IX0001', close: 37412.5, datetime }) as Snapshot;
    const future = (datetime: string) => ({ code: 'TXFA7', close: 37430, datetime }) as Snapshot;
    it('開盤中用加權，附時間', () => {
        expect(referenceText(pickReference('IX0001', index('2026-12-24 10:30:55'), future('2026-12-24 10:30:58'), NOW)!)).toBe('加權 37,412.50（10:30:55）');
    });
    it('加權還是昨天的、夜盤、收盤後都用台指期近月', () => {
        expect(pickReference('IX0001', index('2026-12-23 13:33:00'), future('2026-12-24 09:00:02'), at('2026-12-24T09:00:03'))?.label).toBe('台指期近月');
        expect(pickReference('IX0001', index('2026-12-24 13:33:00'), future('2026-12-24 21:00:00'), at('2026-12-24T21:00:01'))).toMatchObject({ label: '台指期近月', time: '21:00:00' });
    });
    it('只有加權時，收盤後寫收盤；伺服器給的時間不合理就說時間不明', () => {
        expect(pickReference('IX0001', index('2026-12-24 14:30:00'), undefined, at('2026-12-24T21:00:00'))?.time).toBe('12/24 收盤');
        expect(pickReference('IX0001', index('2026-12-25 00:00:00'), undefined, at('2026-12-25T07:00:00'))?.time).toBe('12/25，時間不明');
    });
    it('沒有時間或沒有價格的不用', () => {
        expect(pickReference('IX0001', index(''), undefined, NOW)).toBeNull();
        expect(pickReference('IX0001', undefined, undefined, NOW)).toBeNull();
    });
});

describe('到期與時段', () => {
    it('選單文字', () => {
        const e = { key: 'TXO:2027-01-20', root: 'TXO', date: '2027-01-20', kind: 'monthly', weekday: 3, daysLeft: 27 } as unknown as OptionExpiry;
        expect(expiryLabel(e, '2026')).toMatch(/^2027\/01\/20 .*月選・/);
        expect(expiryLabel(e, '2027')).toMatch(/^01\/20 /);
    });
    it('日盤、夜盤、開盤前、休市、到期日收盤後', () => {
        expect(chainSession(c, true, NOW)).toBe('day');
        expect(chainSession(c, true, at('2026-12-25T02:00:00'))).toBe('night');
        expect(chainSession(c, false, at('2026-12-24T08:30:00'))).toBe('preopen');
        expect(chainSession(c, false, at('2026-12-26T12:00:00'))).toBe('closed');
        expect(chainSession(c, false, at('2027-01-20T13:31:00'))).toBe('ended');
    });
});

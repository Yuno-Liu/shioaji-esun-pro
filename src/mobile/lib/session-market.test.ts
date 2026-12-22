// 下單面板用哪些行情當現在的價（lib/session-market）：規則同上游 #674
import { describe, expect, it } from 'vitest';
import { lastOpen } from '../../lib/limit-state';
import type { Snapshot } from '../../lib/types/market';
import { sessionMarket } from './session-market';

/** 台北時間 → 毫秒 */
const tpe = (d: number, h: number, mi: number) => Date.UTC(2026, 11, d, h - 8, mi);
const STK = { security_type: 'STK' } as const;
const FUT = { security_type: 'FUT', root: 'TXF', category: 'TXF' } as Parameters<typeof lastOpen>[0];
const snap = (datetime: string, close: number) => ({ code: 'X', datetime, close }) as Snapshot;
const frame = (date: string, time: string, simtrade = false) => ({ date, time, simtrade });
const deal = (date: string, time: string, close: string) => ({ date, time, close });

// 2026-12-23（三）、12-24（四）、12-25（五，國定假日）、12-28（一）
const WED = deal('2026/12/23', '13:24:00', '100');

describe('sessionMarket', () => {
    it('這個時段有成交：只留這個時段的成交與快照', () => {
        const now = tpe(24, 9, 30);
        const today = deal('2026/12/24', '09:20:00', '101');
        expect(sessionMarket({ tick: today }, today, snap('2026-12-23 13:30:00', 100), lastOpen(STK, now)))
            .toEqual({ trade: today, snapshot: undefined, waiting: false, unproven: false });
        const s = snap('2026-12-24 09:25:00', 102);
        expect(sessionMarket({ tick: WED }, WED, s, lastOpen(STK, now)))
            .toEqual({ trade: undefined, snapshot: s, waiting: false, unproven: false });
    });

    it('已開盤、有五檔、還沒有成交：等待成交，不給上一個時段的價', () => {
        const q = { tick: WED, bidask: frame('2026/12/24', '09:00:05') };
        expect(sessionMarket(q, WED, snap('2026-12-23 13:30:00', 100), lastOpen(STK, tpe(24, 9, 1))))
            .toEqual({ trade: undefined, snapshot: undefined, waiting: true, unproven: false });
        // 09:00 以後還在試撮（延後開盤）也一樣
        const trial = { tick: frame('2026/12/24', '09:01:00', true) };
        expect(sessionMarket(trial, WED, undefined, lastOpen(STK, tpe(24, 9, 1))).waiting).toBe(true);
        // 沒成交過的商品：快照是 0
        expect(sessionMarket({}, undefined, snap('2026-12-24 09:00:05', 0), lastOpen(STK, tpe(24, 9, 1))).waiting).toBe(true);
    });

    it('期貨夜盤 15:00 開盤前後', () => {
        const day = deal('2026/12/23', '13:44:59', '22800');
        const q = { tick: day, bidask: frame('2026/12/23', '14:59:00', true) };
        expect(sessionMarket(q, day, undefined, lastOpen(FUT, tpe(23, 14, 59)))).toMatchObject({ trade: day, waiting: false, unproven: false });
        expect(sessionMarket(q, day, undefined, lastOpen(FUT, tpe(23, 15, 0)))).toMatchObject({ trade: undefined, waiting: true });
    });

    it('還沒開盤（含試撮）：最近一個時段的價仍是現在的', () => {
        const opened = lastOpen(STK, tpe(24, 8, 50));
        const s = snap('2026-12-23 13:30:00', 100);
        expect(sessionMarket({ tick: frame('2026/12/24', '08:50:00', true) }, WED, s, opened)).toEqual({ trade: WED, snapshot: s, waiting: false, unproven: false });
    });

    it('國定假日沒開盤：照舊用最近一個時段的，標 unproven；隔天早上的試撮不算那天有開', () => {
        const thu = deal('2026/12/24', '13:24:00', '103');
        const s = snap('2026-12-24 13:30:00', 103);
        expect(sessionMarket({ tick: thu }, thu, s, lastOpen(STK, tpe(25, 10, 0)))).toEqual({ trade: thu, snapshot: s, waiting: false, unproven: true });
        const monday = { tick: frame('2026/12/28', '08:40:00', true), bidask: frame('2026/12/28', '08:40:00', true) };
        expect(sessionMarket(monday, thu, s, lastOpen(STK, tpe(28, 8, 40)))).toMatchObject({ trade: thu, waiting: false, unproven: true });
    });

    it('沒有日期的行情當成目前的；什麼都沒有時不算等待成交', () => {
        const undated: { close: string; date?: string; time?: string } = { close: '100' };
        expect(sessionMarket({ tick: undated }, undated, undefined, lastOpen(STK, tpe(24, 9, 1))).trade).toBe(undated);
        expect(sessionMarket(undefined, undefined, undefined, lastOpen(STK, tpe(24, 9, 1)))).toEqual({ trade: undefined, snapshot: undefined, waiting: false, unproven: false });
    });
});

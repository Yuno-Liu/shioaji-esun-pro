// 大盤的純資料邏輯：交易日不混用、沒有資料不補 0、資料時間、只看有效的伺服器排行數量
import { describe, expect, it } from 'vitest';
import type { IcProjectionState, Snapshot, SseIndexQuote } from '../../../lib/types/market';
import { breadthView, contributionView, DRAG, figuresOf, fmtPoints, isBehind, isQuiet, isSettled, isUnclosed, LIFT, newestDay, onDay, quotaRenewed, taipeiNow } from './index-overview-model';

const quote = (over: Partial<SseIndexQuote> = {}): SseIndexQuote => ({
    code: 'IX0001', exchange: 'TSE', date: '2026/12/24', time: '10:31:05.000000', reference: '23000', open: '', high: '', low: '', close: '23115',
    amount_sum: '215000000000', raise_count: 625, flat_count: 80, fall_count: 295, limit_up_count: 12, limit_down_count: 0, estimate_amount_sum: '430000000000', ...over,
});
const snap = (over: Partial<Snapshot> = {}) => ({ code: 'IX0001', datetime: '2026-12-23T13:33:00', close: 22900, change_price: -50, total_amount: 3e11, ...over }) as Snapshot;
const state = (over: Partial<IcProjectionState> = {}): IcProjectionState => ({
    kind: 'ranking', date: '2026-12-24', calculatedAt: '2026-12-24T10:31:04.123456789+08:00', marketPhase: 'continuous_trading', simtrade: false,
    entries: [{ code: '2330', value: 45.2 }, { code: '2317', value: 0 }, { code: '2454', value: Number.NaN }] as IcProjectionState['entries'], ...over,
});
const at = (hms: string) => Date.parse(`2026-12-24T${hms}+08:00`);

describe('指數數值', () => {
    it('即時與快照取時間較新的一筆；漲跌用同一筆的參考價', () => {
        expect(figuresOf(quote(), snap())).toMatchObject({ day: '2026-12-24', time: '10:31:05', value: 23115, change: 115, amount: 215e9, estimate: 430e9 });
        // 早上看過就離開、收盤後再回來：快照比較新
        expect(figuresOf(quote(), snap({ datetime: '2026-12-24T13:33:00', close: 23200, change_price: 200 }))).toMatchObject({ time: '13:33:00', value: 23200, change: 200, amount: 3e11 });
    });

    it('開盤前的指數報價是昨收，不當作今天的；沒有值、沒有日期都不用', () => {
        expect(figuresOf(quote({ time: '08:45:00' }), undefined)).toBeNull();
        expect(figuresOf(quote({ time: '08:45:00' }), snap())).toMatchObject({ day: '2026-12-23', value: 22900 });
        expect(figuresOf(quote({ close: '0' }), undefined)).toBeNull();
        expect(figuresOf(undefined, snap({ datetime: '' }))).toBeNull();
    });

    it('成交金額是 0 或沒有就是沒有；不拿別的時間的快照補', () => {
        expect(figuresOf(quote({ amount_sum: '0' }), undefined)!.amount).toBeNull();
        expect(figuresOf(quote({ amount_sum: '' }), snap({ datetime: '2026-12-24T10:00:00' }))!.amount).toBeNull();
        expect(figuresOf(quote({ amount_sum: '', time: '13:33:00' }), snap({ datetime: '2026-12-24T13:33:00' }))!.amount).toBe(3e11);
        expect(figuresOf(quote({ reference: '' }), undefined)!.change).toBeNull();
    });
});

describe('漲跌家數', () => {
    it('取最新而且真的有家數的一筆；全 0 是還沒有資料', () => {
        const close = quote({ time: '13:33:00', raise_count: 160 });
        expect(breadthView([quote(), close])).toMatchObject({ time: '13:33:00', up: 160, limitUp: 12, limitDown: 0 });
        expect(breadthView([quote({ raise_count: 0, flat_count: 0, fall_count: 0 })])).toBeNull();
        expect(breadthView([undefined, quote({ raise_count: undefined, flat_count: undefined, fall_count: undefined })])).toBeNull();
        expect(breadthView([quote({ limit_up_count: undefined })])!.limitUp).toBeNull();
    });
});

describe('成分股貢獻', () => {
    it('收盤後查到的（伺服器寫 00:00:01、試撮）是收盤結果；早上查到留著的、還沒收盤的不算', () => {
        const late = state({ calculatedAt: '2026-12-24T00:00:01+08:00', marketPhase: 'closed', simtrade: true });
        expect(contributionView(late, at('14:40:00'))).toMatchObject({ time: '13:30:00', closed: true, simtrade: false });
        expect(contributionView(late, Date.parse('2026-12-25T00:57:00+08:00'))).toMatchObject({ day: '2026-12-24', closed: true });
        expect(contributionView(late, at('08:00:00'))).toMatchObject({ time: '00:00:01', closed: false, simtrade: true });
        expect(contributionView(late)).toMatchObject({ time: '00:00:01', closed: false });
        expect(contributionView({ ...late, marketPhase: 'continuous_trading' }, at('14:40:00'))).toMatchObject({ time: '00:00:01', closed: false, simtrade: true });
        expect(contributionView(state({ marketPhase: 'closed' }), at('14:40:00'))).toMatchObject({ time: '10:31:04', closed: false });
    });

    it('只要求伺服器有提供的排行（前 25 名）', () => {
        expect([LIFT, DRAG].map(p => (p.kind === 'ranking' ? [p.order, p.limit] : null))).toEqual([['positive_desc', 25], ['negative_asc', 25]]);
    });

    it('時間是台北時間；0 與不是數字的不列；開盤前全 0 不算今天的資料', () => {
        expect(contributionView(state({ calculatedAt: '2026-12-24T02:31:04Z' }))).toMatchObject({ day: '2026-12-24', time: '10:31:04' });
        expect(contributionView(state())!.rows.map(r => r.code)).toEqual(['2330']);
        expect(contributionView(state({ entries: [], calculatedAt: '2026-12-24T08:31:00+08:00' }))).toBeNull();
        expect(contributionView(state({ entries: [] }))!.rows).toEqual([]);
        expect(contributionView(undefined)).toBeNull();
        expect(contributionView(state({ calculatedAt: '' }))).toBeNull();
    });

    it('點數帶正負號，很小的不寫成 0.00', () => {
        expect([45.2, -3.456, 0.0123, -0.0004].map(fmtPoints)).toEqual(['+45.20', '−3.46', '+0.012', '−0.00040']);
    });
});

describe('日期與時間', () => {
    it('只用有資料的最新一天', () => {
        const figures = figuresOf(undefined, snap());
        const lift = contributionView(state());
        const day = newestDay([figures, null, lift]);
        expect(day).toBe('2026-12-24');
        expect(onDay(figures, day)).toBeNull();
        expect(onDay(lift, day)).toBe(lift);
        expect(newestDay([null, null])).toBeNull();
    });

    it('今天開盤中超過 1 分鐘沒更新才算；收盤後、其他天不算', () => {
        const part = { day: '2026-12-24', time: '10:31:05' };
        expect(isQuiet(part, at('10:32:00'))).toBe(false);
        expect(isQuiet(part, at('10:32:06'))).toBe(true);
        expect(isQuiet(part, at('14:00:00'))).toBe(false);
        expect(isQuiet({ ...part, day: '2026-12-23' }, at('10:40:00'))).toBe(false);
        expect(taipeiNow(Date.parse('2026-12-23T16:05:00Z'))).toEqual({ day: '2026-12-24', time: '00:05:00' });
    });

    it('收盤後還是盤中的資料：不是收盤結果；以前的日子也一樣', () => {
        const part = (time: string, day = '2026-12-24') => ({ day, time });
        expect(isUnclosed(part('09:05:00'), 'stocks', at('13:29:00'))).toBe(false);
        expect(isUnclosed(part('09:05:00'), 'stocks', at('14:30:00'))).toBe(true);
        expect(isUnclosed(part('09:05:00', '2026-12-23'), 'stocks', at('08:50:00'))).toBe(true);
        // 成分股的收盤結果是 13:30；指數與家數是 13:33，13:35 以前可能還沒到
        expect(isUnclosed(part('13:30:00'), 'stocks', at('14:30:00'))).toBe(false);
        expect(isUnclosed(part('13:30:05'), 'quote', at('13:34:00'))).toBe(false);
        expect(isUnclosed(part('13:30:05'), 'quote', at('13:35:00'))).toBe(true);
        expect(isUnclosed(part('13:33:00'), 'quote', at('14:30:00'))).toBe(false);
        expect([at('13:34:59'), at('13:35:00')].map(ms => isSettled('2026-12-24', ms))).toEqual([false, true]);
        expect(isSettled('2026-12-23', at('00:10:00'))).toBe(true);
    });

    it('同一天比指數舊超過 1 分鐘才算舊', () => {
        const figures = { day: '2026-12-24', time: '13:33:00' };
        expect(isBehind({ day: '2026-12-24', time: '13:30:00' }, 'quote', figures)).toBe(true);
        expect(isBehind({ day: '2026-12-24', time: '13:32:00' }, 'quote', figures)).toBe(false);
        expect(isBehind({ day: '2026-12-23', time: '13:30:00' }, 'quote', figures)).toBe(false);
        expect(isBehind({ day: '2026-12-24', time: '13:30:00' }, 'quote', null)).toBe(false);
        // 成分股 13:30 就是收盤結果
        expect(isBehind({ day: '2026-12-24', time: '13:29:59' }, 'stocks', figures)).toBe(true);
        expect(isBehind({ day: '2026-12-24', time: '13:30:00' }, 'stocks', figures)).toBe(false);
    });

    it('額度在台北 08:00 恢復', () => {
        const ms = (t: string) => Date.parse(`${t}+08:00`);
        expect(quotaRenewed(ms('2026-12-23T14:10:00'), ms('2026-12-24T07:59:59'))).toBe(false);
        expect(quotaRenewed(ms('2026-12-23T14:10:00'), ms('2026-12-24T08:00:00'))).toBe(true);
        expect(quotaRenewed(ms('2026-12-24T07:59:59'), ms('2026-12-24T08:00:00'))).toBe(true);
        expect(quotaRenewed(ms('2026-12-24T08:00:00'), ms('2026-12-24T23:59:59'))).toBe(false);
    });
});

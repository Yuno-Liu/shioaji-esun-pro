// 下單面板的持有與可賣量：用真的 manualExitCheck 與委託合計，只餵交易狀態（不連線）
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { holdManualExit, manualExitCheck, resetManualExitHolds } from '../../lib/conditional/exit-intent';
import type { TradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { Account } from '../../lib/types/portfolio';
import type { TicketFields } from '../hooks/use-mobile-ticket';
import { exitQuantity, isExitSide, MIXED_TEXT, ticketHolding } from './ticket-holding';

// 交易狀態由每個案例直接給：不載入真的（它會帶進行情與帳戶連線）
const env = vi.hoisted(() => ({ current: true, unconfirmed: false }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => undefined, positionRowsCurrent: () => env.current, positionRowsUnconfirmed: () => env.unconfirmed,
}));

const NOW = Date.UTC(2026, 11, 24, 2, 0); // 台北 10:00
const S = { account_type: 'S', broker_id: 'b', account_id: '1' } as Account;
const F = { account_type: 'F', broker_id: 'f', account_id: '2' } as Account;
const stock = { code: '2330', target_code: null, security_type: 'STK', day_trade: 'Yes' } as unknown as ContractInfo;
const near = { code: 'TXFR1', target_code: 'TXFA7', security_type: 'FUT' } as unknown as ContractInfo;

const row = (quantity: number, cond = 'Cash', direction = 'Buy', extra: object = {}) => ({ account: S, code: '2330', direction, quantity, cond, ...extra });
const fut = (quantity: number, direction = 'Buy', code = 'TXFA7') => ({ account: F, code, direction, quantity });
let serial = 0;
const order = (action: string, quantity: number, over: { lot?: string; cond?: string; filled?: number; account?: Account; code?: string; ts?: number; short?: boolean } = {}) => ({
    account: over.account ?? S, contract: { code: over.code ?? '2330' },
    order: { id: `o${++serial}`, action, price: 1, quantity, order_lot: over.lot ?? 'Common', order_cond: over.cond, ...(over.short ? { daytrade_short: true } : {}) },
    status: { status: over.filled === quantity ? 'Filled' : 'Submitted', order_ts: (over.ts ?? NOW) / 1000 - 60, deal_quantity: over.filled ?? 0, cancel_quantity: 0,
        deals: over.filled ? [{ seq: 'd', price: 1, quantity: over.filled, ts: NOW / 1000 - 30 }] : [] },
});
const good = { updatedAt: 1, needsReconcile: false, error: null, reasons: [] };
const state = (positions: unknown[], trades: unknown[] = [], over: object = {}) => ({
    positions, trades, positionIssues: [], loading: false, positionStatusByAccount: { 'S:b:1': 'ready', 'F:f:2': 'ready' },
    queries: { positions: good, orders: good, account: good }, ...over,
}) as unknown as TradingState;
const hold = (s: TradingState, cond: TicketFields['orderCond'] = 'Cash', lot: TicketFields['orderLot'] = 'Common', c = stock) =>
    ticketHolding(c, c === near ? F : S, { orderCond: cond, orderLot: lot }, s, NOW);

/** 沒有今天才成交的部分 */
const plain = { locked: 0, lockedWhy: '', unsure: 0, dayTrade: false };

beforeEach(() => { resetManualExitHolds(); Object.assign(env, { current: true, unconfirmed: false }); });

describe('持有與可賣', () => {
    it('現股：整股與零股賣單都扣，買單與別的帳戶不扣', () => {
        const s = state([row(3500), { ...row(9000), account: { ...S, account_id: '9' } }],
            [order('Sell', 1), order('Sell', 200, { lot: 'IntradayOdd' }), order('Buy', 5), order('Sell', 2, { account: { ...S, account_id: '9' } })]);
        expect(hold(s)).toMatchObject({ status: 'held', label: '現股', exit: 'Sell', held: 3500, working: 1200, locked: 0, unsure: 0, dayTrade: false, room: 2300 });
        expect(hold(s, 'Cash', 'IntradayOdd').room).toBe(2300);
    });

    it('同一檔有現股與融資：分開算，各扣各的掛單；條件不明的委託兩邊都扣', () => {
        const s = state([row(2000), row(3000, 'MarginTrading')], [order('Sell', 1, { cond: 'Cash' }), order('Sell', 2, { cond: 'MarginTrading' })]);
        expect(hold(s)).toMatchObject({ label: '現股', held: 2000, working: 1000, room: 1000 });
        expect(hold(s, 'MarginTrading')).toMatchObject({ label: '融資', exit: 'Sell', held: 3000, working: 2000, room: 1000 });
        const vague = state([row(2000), row(3000, 'MarginTrading')], [order('Sell', 1)]);
        expect([hold(vague).room, hold(vague, 'MarginTrading').room]).toEqual([1000, 2000]);
    });

    it('融券：買進是回補，扣掉融券買單', () => {
        const s = state([row(4000, 'ShortSelling', 'Sell')], [order('Buy', 1, { cond: 'ShortSelling' }), order('Buy', 1, { cond: 'Cash' })]);
        expect(hold(s, 'ShortSelling')).toMatchObject({ label: '融券', exit: 'Buy', held: 4000, working: 1000, room: 3000 });
        expect(hold(s).status).toBe('none');
    });

    it('現沖先賣：買進回補；回補量算不出來時待確認', () => {
        const sold = order('Sell', 2, { cond: 'Cash', short: true, filled: 2 });
        expect(hold(state([row(2000, 'Cash', 'Sell')], [sold]))).toMatchObject({ label: '現沖先賣', exit: 'Buy', held: 2000, room: 2000 });
        expect(hold(state([row(2000, 'Cash', 'Sell')])).status).toBe('unknown');
    });

    it('不能當沖的股票：今天買進的不算可賣；昨天的買單、可當沖的不受影響', () => {
        const bought = [order('Buy', 1, { cond: 'Cash', filled: 1 }), order('Buy', 300, { lot: 'IntradayOdd', filled: 300 }), order('Buy', 5, { filled: 5, ts: NOW - 86_400_000 })];
        const s = state([row(3300)], bought);
        expect(hold(s, 'Cash', 'Common', { ...stock, day_trade: 'No' })).toMatchObject({ held: 3300, locked: 1300, room: 2000 });
        // 可當沖只限整股：今天買進的零股照樣不算，並提醒帳戶要能當沖
        for (const day_trade of ['Yes', 'OnlyBuy'] as const) {
            expect(hold(s, 'Cash', 'Common', { ...stock, day_trade })).toMatchObject({ locked: 300, lockedWhy: '零股不能當沖', unsure: 0, dayTrade: true, room: 3000 });
        }
        expect(hold(state([row(3300)], [order('Buy', 5, { filled: 5, ts: NOW - 86_400_000 })]))).toMatchObject({ locked: 0, dayTrade: false, room: 3300 });
    });

    it('可當沖的股票改用零股賣：今天買進的整股與零股都不算可賣', () => {
        const s = state([row(1500)], [order('Buy', 1, { cond: 'Cash', filled: 1 }), order('Buy', 300, { lot: 'IntradayOdd', filled: 300 })]);
        expect(hold(s, 'Cash', 'IntradayOdd')).toMatchObject({ held: 1500, locked: 1300, unsure: 0, dayTrade: false, room: 200 });
    });

    it('今天已經當沖賣掉、手上可能是原有的零股：列為無法確認，不說不能賣', () => {
        const s = state([row(500)], [order('Buy', 1, { cond: 'Cash', filled: 1 }), order('Sell', 1, { cond: 'Cash', filled: 1 })]);
        expect(hold(s, 'Cash', 'IntradayOdd')).toMatchObject({ locked: 0, unsure: 500, room: 0 });
        expect(exitQuantity(hold(s, 'Cash', 'IntradayOdd'), 'all', false, 'IntradayOdd', 999)).toContain('無法確認');
    });

    it('融資今天買進的不能融資賣出、融券今天賣出的不能融券買進；有相反的信用成交時無法確認', () => {
        const buy = order('Buy', 1, { cond: 'MarginTrading', filled: 1 });
        const short = order('Sell', 1, { cond: 'ShortSelling', filled: 1 });
        const long = [row(3000, 'MarginTrading')];
        const shorts = [row(3000, 'ShortSelling', 'Sell')];
        expect(hold(state(long, [buy]), 'MarginTrading')).toMatchObject({ locked: 1000, lockedWhy: '當天不能融資賣出', unsure: 0, room: 2000 });
        expect(hold(state(shorts, [short]), 'ShortSelling')).toMatchObject({ exit: 'Buy', locked: 1000, lockedWhy: '當天不能融券買進', unsure: 0, room: 2000 });
        expect(hold(state(long, [buy, short]), 'MarginTrading')).toMatchObject({ locked: 0, unsure: 1000, room: 2000 });
        expect(hold(state(shorts, [buy, short]), 'ShortSelling')).toMatchObject({ locked: 0, unsure: 1000, room: 2000 });
        // 沒寫信用條件的成交：不知道是哪一種
        expect(hold(state(long, [order('Buy', 1, { filled: 1 })]), 'MarginTrading')).toMatchObject({ locked: 0, unsure: 1000, room: 2000 });
    });

    it('權證今天買進的可以賣；股票沒有給當沖標示時無法確認', () => {
        const bought = order('Buy', 5, { cond: 'Cash', filled: 5, code: '030392' });
        const s = state([row(5000, 'Cash', 'Buy', { code: '030392' })], [bought]);
        for (const security_type of ['WRT', 'STK'] as const) {
            expect(hold(s, 'Cash', 'Common', { ...stock, code: '030392', security_type, day_trade: '' })).toMatchObject({ ...plain, held: 5000, room: 5000 });
        }
        const other = state([row(3300)], [order('Buy', 1, { cond: 'Cash', filled: 1 }), order('Buy', 300, { lot: 'IntradayOdd', filled: 300 })]);
        expect(hold(other, 'Cash', 'Common', { ...stock, day_trade: '' })).toMatchObject({ locked: 300, unsure: 1000, room: 2000 });
    });

    it('期權多空並存：寫出兩邊，不用淨額、不說沒有部位；合計為 0 也一樣', () => {
        for (const [long, short] of [[2, 2], [3, 1], [1, 3]] as const) {
            const both = hold(state([fut(long), fut(short, 'Sell')]), 'Cash', 'Common', near);
            expect(both).toMatchObject({ status: 'mixed', exit: null, room: 0, sides: { long, short } });
            expect(exitQuantity(both, 'all', true, 'Common', 499)).toBe(MIXED_TEXT);
        }
        expect(hold(state([fut(2), fut(0, 'Sell')]), 'Cash', 'Common', near)).toMatchObject({ status: 'held', label: '多單', room: 2 });
    });

    it('期貨近月代碼看實際月份：多單賣出、空單買進，扣掛單', () => {
        expect(hold(state([fut(3), fut(9, 'Buy', 'TXFB7')], [order('Sell', 1, { account: F, code: 'TXFA7' })]), 'Cash', 'Common', near))
            .toEqual({ ...plain, status: 'held', label: '多單', exit: 'Sell', held: 3, working: 1, room: 2 });
        expect(hold(state([fut(2, 'Sell')]), 'Cash', 'Common', near)).toMatchObject({ label: '空單', exit: 'Buy', room: 2 });
        expect(hold(state([]), 'Cash', 'Common', near).status).toBe('none');
    });

    it('剛送出、還沒進委託清單的平倉也扣，而且查詢不會放掉它', () => {
        const s = state([row(3000), row(5000, 'MarginTrading')]);
        const shape = { account: S, orderCode: '2330', action: 'Sell' as const, quantity: 2 };
        holdManualExit(shape, s, NOW)('new-order');
        expect(hold(s).room).toBe(1000);
        hold(s, 'MarginTrading');
        // 上限到達時送單用的檢查仍看得到那 2 張
        expect(manualExitCheck({ ...shape, quantity: 1 }, state([row(3000)]), NOW).room).toBe(1);
    });
});

describe('不確定就是待確認', () => {
    const bad = { ...good, needsReconcile: true };
    const unread = { ...good, updatedAt: null };
    it.each([
        ['持倉待對帳', { queries: { positions: bad, orders: good } }],
        ['持倉沒讀過', { queries: { positions: unread, orders: good } }],
        ['委託待對帳', { queries: { positions: good, orders: bad } }],
        ['委託沒讀過', { queries: { positions: good, orders: unread } }],
        ['這個帳戶讀取失敗', { positionStatusByAccount: { 'S:b:1': 'error', 'F:f:2': 'error' } }],
        ['這個帳戶不在這次讀取裡', { positionStatusByAccount: { 'S:b:9': 'ready' } }],
        ['別的帳戶讀過，這個帳戶第一次讀取中', { positionStatusByAccount: { 'S:b:9': 'ready', 'S:b:1': 'loading', 'F:f:2': 'loading' } }],
        ['剛開始更新，還沒列出帳戶', { positionStatusByAccount: {}, loading: true }],
        ['更新被取消，沒有任何帳戶的結果', { positionStatusByAccount: {} }],
        ['從來沒有讀過', { positionStatusByAccount: undefined }],
        ['持倉讀好了，委託還在讀', { loading: true }],
    ])('%s', (_name, over) => {
        const cases = [hold(state([row(3000)], [], over)), hold(state([row(3000, 'MarginTrading')], [], over), 'MarginTrading'), hold(state([], [], over)),
            hold(state([fut(2)], [], over), 'Cash', 'Common', near)];
        expect(cases.map(c => c.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    });
    it('持倉是別的環境留下的，或讀的時候還不知道環境', () => {
        env.current = false;
        expect(hold(state([row(3000)])).status).toBe('unknown');
        Object.assign(env, { current: true, unconfirmed: true });
        expect(hold(state([row(3000)])).status).toBe('unknown');
    });
    it('這檔待對帳、股數可能已賣掉、多空並存、融資不是整張', () => {
        expect(hold(state([row(3000)], [], { positionIssues: [{ code: '2330', account: S }] })).status).toBe('unknown');
        expect(hold(state([row(3000, 'Cash', 'Buy', { reconcileReason: 'x' })])).status).toBe('unknown');
        expect(hold(state([row(3000, 'Cash', 'Buy', { doubtful: 1000 })])).status).toBe('unknown');
        expect(hold(state([row(3000), row(1000, 'Cash', 'Sell')])).status).toBe('unknown');
        expect(hold(state([row(1500, 'MarginTrading')]), 'MarginTrading').status).toBe('unknown');
    });
});

describe('全部／一半', () => {
    const held = (room: number) => ({ ...plain, status: 'held' as const, label: '現股', exit: 'Sell' as const, held: room, working: 0, room });
    const q = (room: number, part: 'all' | 'half', lot: TicketFields['orderLot'] = 'Common', max = 499) => exitQuantity(held(room), part, false, lot, max);
    it('向下取整到合法單位，一半最少 1', () => {
        expect([q(3500, 'all'), q(3500, 'half'), q(1000, 'half')]).toEqual([3, 1, 1]);
        expect([q(501, 'all', 'IntradayOdd', 999), q(501, 'half', 'IntradayOdd', 999), q(1, 'half', 'IntradayOdd', 999)]).toEqual([501, 250, 1]);
        expect(exitQuantity(held(5), 'half', true, 'Common', Number.MAX_SAFE_INTEGER)).toBe(2);
    });
    it('不足 1 張、沒有可賣、超過單筆上限、待確認：不帶數量，回原因', () => {
        expect(q(500, 'all')).toBe('不足 1 張，請改用零股');
        expect(q(0, 'half')).toBe('目前沒有可了結的數量');
        expect(q(1500, 'all', 'IntradayOdd', 999)).toContain('999');
        expect(q(1500, 'half', 'IntradayOdd', 999)).toBe(750);
        expect(q(600_000, 'all')).toBe('超過單筆上限');
        expect(exitQuantity({ ...held(3000), status: 'unknown' }, 'all', false, 'Common', 499)).toBe('持倉待確認');
    });
    it('只有了結方向才算；新倉、當沖倉別與現股當沖先賣都不是', () => {
        const f = { action: 'Sell' as const, octype: 'Auto' as TicketFields['octype'], daytradeShort: false };
        expect(isExitSide(held(1), f, false)).toBe(true);
        expect(isExitSide(held(1), { ...f, action: 'Buy' }, false)).toBe(false);
        expect(isExitSide(held(1), { ...f, daytradeShort: true }, false)).toBe(false);
        expect((['Auto', 'Cover', 'New', 'DayTrade'] as const).map(octype => isExitSide(held(1), { ...f, octype }, true))).toEqual([true, true, false, false]);
    });
});

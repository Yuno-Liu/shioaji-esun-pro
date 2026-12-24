// Fork additions to close-guard: closes per condition (現股／融資／融券), and a split
// close whose odd shares were not sent or have an unknown result. How the desktop
// uses it today is in src/components/close-once.test.tsx.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    notify: vi.fn(),
    exits: [] as unknown[],
    listeners: new Set<() => void>(),
    state: { positions: [] as unknown[], trades: [] as unknown[] },
}));
vi.mock('./trade', () => ({ notify: m.notify }));
vi.mock('./runtime', () => ({ getApiBase: () => 'local' }));
vi.mock('./trading-state', () => ({ getTradingState: () => m.state, subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => m.listeners.delete(l); } }));
vi.mock('./trigger-engine', () => ({ getExits: () => m.exits, holdsLots: () => true }));
vi.mock('./protection-env', () => ({ currentProtectionEnv: () => null }));

import { closeIsOut, lockClose, resetClosesOut, reverseBlock, stockLegs, trackClose } from './close-guard';
import { plainText } from './privacy';

const S = { account_type: 'S', broker_id: 'BR', account_id: 'S1' } as const;
const F = { account_type: 'F', broker_id: 'BR', account_id: 'F1' } as const;
const M = 'MarginTrading';
const SHORT = 'ShortSelling';
const pos = (quantity: number, cond?: string, direction = 'Buy', account: object = S, code = '2330') => ({ account, code, direction, quantity, ...(cond ? { cond } : {}) });
const row = (id: string, quantity: number, status: object = {}) => ({ order: { id, quantity }, status: { status: 'Submitted', status_code: '', msg: '', deal_quantity: 0, cancel_quantity: 0, ...status } });
const REFUSED = { status: 'Failed', status_code: '88', msg: '庫存不足' };
const publish = (patch: Partial<typeof m.state> = {}) => { m.state = { ...m.state, ...patch }; m.listeners.forEach(l => l()); };
const said = () => m.notify.mock.calls.map(c => { const n = c[0] as { title: string; body: string }; return [n.title, plainText(n.body).replace(/\s/g, '')] as const; });
const T0 = Date.UTC(2026, 11, 24, 2);

// running already in the App
beforeAll(async () => { await Promise.all([import('./trading-state'), import('./trigger-engine'), import('./protection-env')]); });
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(T0);
    m.notify.mockReset();
    m.exits = [];
    m.listeners.clear();
    m.state = { positions: [], trades: [] };
    resetClosesOut();
});
afterEach(() => { vi.useRealTimers(); });
/** `trackClose`, once the modules it reads have come */
async function track(...args: Parameters<typeof trackClose>) {
    const t = trackClose(...args);
    await vi.dynamicImportSettled();
    return t;
}
/** One order of `lots` that is out. */
async function closing(id: string, lots: number, action: 'Buy' | 'Sell', cond?: string) {
    const t = await track(S, '2330', action, lots * 1000, '平倉', cond);
    t.sending();
    t.sent(stockLegs(lots * 1000, [{ order: { id } }]));
    return t;
}

describe('per condition', () => {
    it('a close counts for its own condition; without one it is cash', async () => {
        m.state.positions = [pos(1000), pos(1000, M)];
        await closing('m', 1, 'Sell', M);
        expect([closeIsOut(S, '2330'), closeIsOut(S, '2330', 'Cash'), closeIsOut(S, '2330', M), closeIsOut(S, '2330', SHORT)]).toEqual([false, false, true, false]);
        await closing('c', 1, 'Sell');
        expect([closeIsOut(S, '2330'), closeIsOut(S, '2330', SHORT)]).toEqual([true, false]);
    });
    it.each([
        ['融資', M, 'Sell', 'Buy'],
        ['融券', SHORT, 'Buy', 'Sell'],
    ] as const)('%s refused: its own position is still there', async (name, cond, action, direction) => {
        m.state = { positions: [pos(2000, cond, direction)], trades: [row('1', 2)] };
        await closing('1', 2, action, cond);
        publish({ trades: [row('1', 2, REFUSED)] });
        expect(said()).toEqual([[`${name}平倉失敗，部位還在 2330`, expect.stringContaining('庫存不足')]]);
        expect(closeIsOut(S, '2330', cond)).toBe(false);
    });
    it.each([
        ['融資, only cash is held', M, 'Sell', pos(5000)],
        ['cash, only 融資 is held', undefined, 'Sell', pos(5000, M)],
        ['融券, only a cash short is held', SHORT, 'Buy', pos(5000, 'Cash', 'Sell')],
    ] as const)('%s: does not say that the position is still there', async (what, cond, action, held) => {
        m.state = { positions: [held], trades: [row('1', 2)] };
        await closing('1', 2, action, cond);
        publish({ trades: [row('1', 2, REFUSED)] });
        expect(said().map(s => s[0])).toEqual([`${what.startsWith('cash') ? '' : what.slice(0, 2)}平倉沒有成立 2330`]);
    });
    it.each([
        ['cash 待對帳', undefined, { reconcileReason: '有成交待確認' }],
        ['融資 with shares that may be gone', M, { doubtful: 1000 }],
    ] as const)('%s: does not say that the position is still there, and gives the reason', async (_n, cond, flag) => {
        m.state = { positions: [{ ...pos(2000, cond), ...flag }], trades: [row('1', 2)] };
        await closing('1', 2, 'Sell', cond);
        publish({ trades: [row('1', 2, REFUSED)] });
        const [[title, body]] = said() as [readonly [string, string]];
        expect(title).toBe(`${cond ? '融資' : ''}平倉沒有成立 2330`);
        expect(body).toContain('持倉資料還在核對，請核對持倉');
        expect(body).not.toMatch(/部位還在|前一筆/);
    });
    it('a flag on the row of another condition changes nothing', async () => {
        m.state = { positions: [pos(2000, M), { ...pos(1000), reconcileReason: '有成交待確認' }], trades: [row('1', 2)] };
        await closing('1', 2, 'Sell', M);
        publish({ trades: [row('1', 2, REFUSED)] });
        expect(said().map(s => s[0])).toEqual(['融資平倉失敗，部位還在 2330']);
    });
    it.each([['融資', M, '融資平倉失敗，部位還在 2330'], ['cash', undefined, '平倉沒有成立 2330']] as const)('a stop exit that is out sells cash: %s', async (_n, cond, title) => {
        m.exits = [{ id: 'e', at: T0, account: S, orderCode: '2330', action: 'Sell', status: 'working', quantity: 1, filled: 0 }];
        m.state = { positions: [pos(2000), pos(2000, M)], trades: [row('1', 2)] };
        await closing('1', 2, 'Sell', cond);
        publish({ trades: [row('1', 2, REFUSED)] });
        expect(said().map(s => s[0])).toEqual([title]);
    });
    it('cash and 融資 of one stock at once: the fill of one does not hide or end the other', async () => {
        m.state = { positions: [pos(1000), pos(2000, M)], trades: [row('c', 1), row('m', 2)] };
        await closing('c', 1, 'Sell');
        await closing('m', 2, 'Sell', M);
        // the cash close fills and leaves the positions
        publish({ positions: [pos(2000, M)], trades: [row('c', 1, { status: 'Filled', deal_quantity: 1 }), row('m', 2)] });
        expect([closeIsOut(S, '2330'), closeIsOut(S, '2330', M)]).toEqual([false, true]);
        publish({ trades: [row('c', 1, { status: 'Filled', deal_quantity: 1 }), row('m', 2, REFUSED)] });
        expect(said().map(s => s[0])).toEqual(['融資平倉失敗，部位還在 2330']);
    });
    it('records of a window without conditions are cash; a cash record is sent as before', async () => {
        vi.useRealTimers();
        const other = new BroadcastChannel('sj-closes-out');
        const seen: { close?: Record<string, unknown> | null }[] = [];
        other.addEventListener('message', e => seen.push(e.data));
        const wait = () => new Promise(res => setTimeout(res, 50));
        try {
            other.postMessage({ id: 'old', close: { key: 'S:BR:S1:2330', until: Date.now() + 60_000 } });
            await wait();
            expect([closeIsOut(S, '2330'), closeIsOut(S, '2330', M)]).toEqual([true, false]);
            const cash = await closing('c', 1, 'Sell');
            const margin = await closing('m', 1, 'Sell', M);
            await wait();
            expect(seen.filter(d => d.close).map(d => [Object.keys(d.close!).sort(), d.close!.cond])).toEqual([[['env', 'key', 'until'], undefined], [['cond', 'env', 'key', 'until'], M]]);
            cash.sent(null);
            margin.sent(null);
        } finally { other.close(); }
    });
    it('反手 waits for a close of any condition; the lock is per product', async () => {
        const check = await reverseBlock(S, '2330', 'Sell');
        expect(check()).toBeNull();
        const margin = await closing('m', 1, 'Sell', M);
        expect(check()).toContain('前一筆平倉或反手還沒有結果');
        margin.sent(null);
        expect(check()).toBeNull();
        const futures = await track(F, 'TMFA7', 'Sell', 1, '平倉', M);
        futures.sending();
        // futures have no condition
        expect([closeIsOut(F, 'TMFA7'), closeIsOut(F, 'TMFA7', M)]).toEqual([true, true]);
        expect((await reverseBlock(F, 'TMFA7', 'Sell'))()).toContain('前一筆');
        const unlock = await lockClose(S, '2330');
        expect(await lockClose(S, '2330')).toBeNull();
        unlock!();
    });
});

describe('1,500 shares, the odd shares have no order', () => {
    const TRACK = 120_000;
    async function lotOnly(how: 'none' | 'unknown', positions = [pos(1500)]) {
        m.state = { positions, trades: [row('1', 1)] };
        const t = await track(S, '2330', 'Sell', 1500, '平倉');
        t.sending();
        t.sent(stockLegs(1500, [{ order: { id: '1' } }]), { units: 500, how });
    }
    it('not sent or refused at once: the whole position is still there, and the broker\'s reason is for the lot only', async () => {
        await lotOnly('none');
        expect(m.notify).not.toHaveBeenCalled();
        publish({ trades: [row('1', 1, REFUSED)] });
        publish();
        expect(said()).toEqual([['平倉失敗，部位還在 2330', '1張沒有成立：庫存不足。另外500股沒有送成。完全沒有成交，部位還在；請核對持倉後再處理']]);
        // nothing of it can fill any more
        expect(closeIsOut(S, '2330')).toBe(false);
    });
    it('not sent, and the lot fills: over once the positions show it', async () => {
        await lotOnly('none');
        publish({ trades: [row('1', 1, { status: 'Filled', deal_quantity: 1 })] });
        expect(closeIsOut(S, '2330')).toBe(true);
        publish({ positions: [pos(500)] });
        expect(closeIsOut(S, '2330')).toBe(false);
        expect(m.notify).not.toHaveBeenCalled();
    });
    it('unknown: only a part failed, and the close counts as out for the whole time', async () => {
        await lotOnly('unknown');
        publish({ trades: [row('1', 1, REFUSED)] });
        publish({ positions: [pos(1000)] });
        expect(said()).toEqual([['平倉有一部分失敗 2330', '1張沒有成立：庫存不足。這部分還沒平掉。另外500股結果不明，請看委託與成交回報。請核對持倉後再處理']]);
        const check = await reverseBlock(S, '2330', 'Sell');
        await vi.advanceTimersByTimeAsync(TRACK - 1);
        expect([closeIsOut(S, '2330'), check() === null]).toEqual([true, false]);
        await vi.advanceTimersByTimeAsync(1);
        expect([closeIsOut(S, '2330'), check()]).toEqual([false, null]);
    });
    it('unknown, and the lot fills and shows: still out', async () => {
        await lotOnly('unknown');
        publish({ positions: [pos(500)], trades: [row('1', 1, { status: 'Filled', deal_quantity: 1 })] });
        await vi.advanceTimersByTimeAsync(TRACK - 1);
        expect(closeIsOut(S, '2330')).toBe(true);
        expect(m.notify).not.toHaveBeenCalled();
    });
    it('unknown, and less than the lot is held: does not say that it is still there', async () => {
        await lotOnly('unknown', [pos(500)]);
        publish({ trades: [row('1', 1, REFUSED)] });
        expect(said()).toEqual([['平倉有一部分失敗 2330', expect.stringContaining('可能已由前一筆平倉處理，另外500股結果不明')]]);
    });
});

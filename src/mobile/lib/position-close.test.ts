// 平倉的檢查、可平倉數量與送出內容（不呼叫真的下單：lib/trade 是替身）
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { AccountedTrade } from '../../lib/types/order';
import type { AccountedPosition } from '../../lib/types/portfolio';

const m = vi.hoisted(() => ({
    quick: vi.fn(),
    exit: vi.fn(),
    ensureMode: vi.fn(),
    trading: {} as Record<string, unknown>,
    watched: [] as unknown[],
    watch: [] as unknown[],
}));
vi.mock('../../lib/trade', () => ({ placeQuickOrder: m.quick, placeStockExitByShares: m.exit }));
vi.mock('../../lib/trading-state', () => ({ getTradingState: () => m.trading, subscribeTradingState: () => () => undefined }));
vi.mock('./close-refusal', () => ({ watchClose: (plan: unknown) => { m.watched.push(plan); return { sending: () => m.watch.push('sending'), sent: (t: unknown) => m.watch.push(t), done: (e?: unknown) => m.watch.push(e === undefined ? 'done' : ['done', (e as Error).message]) }; } }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/server-mode-ready', () => ({ ensureServerMode: m.ensureMode }));
vi.mock('./resume-gate-runtime', () => ({ getResumeGate: () => ({ staleAcknowledged: false }), assertResumeReady: () => undefined }));

import { isNotStarted } from './errors';
import { assertStillClosable, closableOf, CLOSE_TEXT, closePlanFor, closeUnitsOf, executeClose, heldOf, type ClosePlan } from './position-close';

const acc = { account_type: 'S', broker_id: '9A95', account_id: '1234567', person_id: 'A', signed: true, username: '' };
const fut = { ...acc, account_type: 'F', broker_id: 'F002000' };
const c2330 = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', limit_up: 1175, limit_down: 963, reference: 1070, day_trade: 'Yes', update_date: '' } as unknown as ContractInfo;
const txf = { ...c2330, exchange: 'TAIFEX', code: 'TXFL6', security_type: 'FUT' } as ContractInfo;
const stock = (over: object = {}) => ({ id: 1, code: '2330', direction: 'Buy', quantity: 3500, price: 1000, last_price: 1085, pnl: 0, yd_quantity: 3500, cond: 'Cash', account: acc, ...over }) as unknown as AccountedPosition;
const future = (over: object = {}) => ({ id: 2, code: 'TXFL6', direction: 'Buy', quantity: 2, price: 22800, last_price: 22900, pnl: 0, account: fut, ...over }) as unknown as AccountedPosition;
const working = (order: object, over: object = {}) => ({
    account: acc,
    contract: { code: '2330' },
    order: { id: 'a', seqno: '1', ordno: 'x1', action: 'Sell', price: 1080, quantity: 1, order_lot: 'Common', order_cond: 'Cash', ...order },
    status: { id: 'a', status: 'Submitted', status_code: '0', order_quantity: 1, deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [] },
    ...over,
}) as unknown as AccountedTrade;
const READ = { updatedAt: 1 };

function state(positions: AccountedPosition[], trades: AccountedTrade[] = [], orders: object = READ) {
    m.trading = { positions, trades, queries: { positions: { updatedAt: 1 }, orders } };
}
/** lib 的替身：每一腳送出前都呼叫 beforeSend（同 lib/trade） */
const sendLegs = (n: number) => async (...args: unknown[]) => {
    const opts = args.at(-1) as { beforeSend: () => void };
    for (let i = 0; i < n; i++) opts.beforeSend();
};

beforeEach(() => {
    m.quick.mockReset().mockImplementation(sendLegs(1));
    m.exit.mockReset().mockImplementation(sendLegs(1));
    m.ensureMode.mockReset().mockResolvedValue(undefined);
    state([stock(), future()]);
});

describe('選數量與限價（closePlanFor）', () => {
    it('沒有指定＝全部、市價；指定時只平那個數量', () => {
        expect(closePlanFor(stock(), c2330)).toEqual({ kind: 'stock', account: acc, contract: c2330, action: 'Sell', shares: 3500 });
        expect(closePlanFor(stock(), c2330, { quantity: 1000, limit: 1085 })).toMatchObject({ shares: 1000, limit: 1085 });
        expect(closePlanFor(future(), txf, { quantity: 1 })).toEqual({ kind: 'futures', account: fut, contract: txf, action: 'Sell', lots: 1 });
    });
    it('數量不是正整數、超過持倉：不送', () => {
        for (const quantity of [0, -1, 1.5, NaN]) {
            expect(closePlanFor(stock(), c2330, { quantity })).toBe(CLOSE_TEXT.pickQuantity);
            expect(closePlanFor(future(), txf, { quantity })).toBe(CLOSE_TEXT.pickQuantity);
        }
        expect(closePlanFor(stock(), c2330, { quantity: 3501 })).toBe(CLOSE_TEXT.pickOver);
        expect(closePlanFor(future(), txf, { quantity: 3 })).toBe(CLOSE_TEXT.pickOver);
    });
    it('融資只能整張；限價不混送整張與零股；市價照舊可以混', () => {
        expect(closePlanFor(stock({ cond: 'MarginTrading', quantity: 2000 }), c2330, { quantity: 1500 })).toBe(CLOSE_TEXT.pickWholeLots);
        expect(closePlanFor(stock(), c2330, { quantity: 1500, limit: 1085 })).toBe(CLOSE_TEXT.limitMixed);
        expect(closePlanFor(stock(), c2330, { quantity: 500, limit: 1085 })).toMatchObject({ shares: 500, limit: 1085 });
        expect(closePlanFor(stock(), c2330, { quantity: 1500 })).toMatchObject({ shares: 1500 });
    });
    it('漲跌停價未知：市價零股不能送，限價可以', () => {
        const unknown = { ...c2330, limit_up: 0, limit_down: 0 };
        expect(closePlanFor(stock(), unknown, { quantity: 500 })).toBe(CLOSE_TEXT.noLimits);
        expect(closePlanFor(stock(), unknown, { quantity: 500, limit: 1085 })).toMatchObject({ shares: 500 });
    });
    it('指定數量不會繞過持倉本身的檢查（待對帳）', () => {
        expect(closePlanFor(stock({ reconcileReason: 'x' }), c2330, { quantity: 1000 })).toBe(CLOSE_TEXT.reconciling);
    });
});

describe('可平倉數量（closableOf）', () => {
    const room = (p: AccountedPosition, trades: AccountedTrade[], orders: object | undefined = READ, rows = [p]) => closableOf(p, heldOf(p, rows), trades, orders as never);
    it('扣掉場上同方向的委託：整張 ×1000、零股照股數', () => {
        expect(room(stock(), [working({ quantity: 2 }), working({ quantity: 300, order_lot: 'IntradayOdd' })])).toMatchObject({ working: 2300, room: 1200 });
    });
    it('不扣：反方向、別的帳戶、別的商品、別的信用條件、當沖先賣、已成交、期權新倉', () => {
        const done = working({}, { status: { status: 'Filled', deal_quantity: 1, cancel_quantity: 0, order_quantity: 1, deals: [] } });
        const others = [working({ action: 'Buy' }), working({}, { account: { ...acc, account_id: '9' } }), working({}, { contract: { code: '2317' } }), working({ order_cond: 'MarginTrading' }), working({ daytrade_short: true }), done];
        expect(room(stock(), others).room).toBe(3500);
        expect(room(future(), [working({ octype: 'New' }, { account: fut, contract: { code: 'TXFL6' } })]).room).toBe(2);
        expect(room(future(), [working({ octype: 'Cover' }, { account: fut, contract: { code: 'TXFR1', target_code: 'TXFL6' } })]).room).toBe(1);
    });
    it('委託沒寫信用條件：現股、融資都算占用，不會多平一次', () => {
        for (const cond of ['Cash', 'MarginTrading']) expect(room(stock({ cond }), [working({ order_cond: undefined })]), cond).toMatchObject({ working: 1000, room: 2500 });
    });
    it('同一筆分成多列：委託先扣總數，每列最多平自己的數量', () => {
        const rows = [future({ id: 1, quantity: 2 }), future({ id: 2, quantity: 1 })];
        const order = working({ octype: 'Auto' }, { account: fut, contract: { code: 'TXFL6' } });
        expect(room(rows[0]!, [order], READ, rows).room).toBe(2);
        expect(room(rows[1]!, [order], READ, rows).room).toBe(1);
    });
    it('委託還沒確認：看得到的照樣扣，並標示可能不完整', () => {
        for (const orders of [undefined, { updatedAt: null }, { updatedAt: 1, needsReconcile: true }, { updatedAt: 1, error: 'x' }]) {
            expect(closableOf(stock(), 3500, [working({})], orders)).toMatchObject({ working: 1000, room: 2500, ordersKnown: false });
        }
    });
    it('單位：整張預設張、含零股預設股、不足一張只有股；信用與權證只有張；期權是口', () => {
        expect(closeUnitsOf(stock(), c2330, 2000)).toEqual(['張', '股']);
        expect(closeUnitsOf(stock(), c2330, 3500)).toEqual(['股', '張']);
        expect(closeUnitsOf(stock(), c2330, 500)).toEqual(['股']);
        expect(closeUnitsOf(stock({ direction: 'Sell' }), c2330, 2000)).toEqual(['張']);
        expect(closeUnitsOf(stock({ cond: 'MarginTrading' }), c2330, 2000)).toEqual(['張']);
        expect(closeUnitsOf(stock(), { ...c2330, security_type: 'WRT' } as ContractInfo, 2000)).toEqual(['張']);
        expect(closeUnitsOf(future(), txf, 2)).toEqual(['口']);
    });
});

describe('送出（executeClose）', () => {
    const plan = (p: AccountedPosition, c: ContractInfo, pick?: { quantity: number; limit?: number }) => closePlanFor(p, c, pick) as ClosePlan;
    it('限價：一筆 ROD，手動來源（要經過確認）；零股標示盤中零股，融資帶信用條件，期權是平倉', async () => {
        await executeClose(plan(stock(), c2330, { quantity: 2000, limit: 1085 }));
        await executeClose(plan(stock(), c2330, { quantity: 500, limit: 1085 }));
        await executeClose(plan(stock({ cond: 'MarginTrading', quantity: 2000 }), c2330, { quantity: 1000, limit: 1085 }));
        await executeClose(plan(future(), txf, { quantity: 1, limit: 22900 }));
        const options = { source: 'manual', orderType: 'ROD', beforeSend: expect.any(Function) };
        expect(m.quick.mock.calls).toEqual([
            [c2330, 'Sell', 1085, 2, { ...options, account: acc, confirmNote: '共 2,000 股' }],
            [c2330, 'Sell', 1085, 500, { ...options, account: acc, orderLot: 'IntradayOdd' }],
            [c2330, 'Sell', 1085, 1, { ...options, account: acc, orderCond: 'MarginTrading', confirmNote: '共 1,000 股' }],
            [txf, 'Sell', 22900, 1, { ...options, account: fut, ocType: 'Cover' }],
        ]);
        expect(m.exit).not.toHaveBeenCalled();
    });
    it('市價：同以往，股票走 placeStockExitByShares、期權 price 為 null', async () => {
        await executeClose(plan(stock(), c2330, { quantity: 1500 }));
        expect(m.exit).toHaveBeenCalledWith(c2330, 'Sell', 1500, acc, { orderCond: undefined, beforeSend: expect.any(Function), onAnswered: expect.any(Function) });
        await executeClose(plan(future(), txf, { quantity: 1 }));
        expect(m.quick).toHaveBeenCalledWith(txf, 'Sell', null, 1, { account: fut, ocType: 'Cover', source: 'manual', beforeSend: expect.any(Function) });
    });

    it('每一種平倉都交給 close-refusal 追蹤：真正要送時才開始等回報，送出成功交出委託，失敗也要結束', async () => {
        const answer = (value: unknown) => async (...args: unknown[]) => { await sendLegs(1)(...args); return value; };
        const cases = [
            [m.quick, plan(stock(), c2330, { quantity: 2000, limit: 1085 }), 'A', ['A']],
            [m.quick, plan(future(), txf, { quantity: 1 }), 'B', ['B']],
            [m.quick, plan(stock({ cond: 'MarginTrading', quantity: 2000 }), c2330, { quantity: 1000, limit: 1085 }), 'E', ['E']],
        ] as const;
        for (const [send, p, value, trades] of cases) {
            m.watch.length = 0;
            send.mockImplementationOnce(answer(value));
            await executeClose(p);
            expect(m.watched.at(-1)).toBe(p);
            expect(m.watch).toEqual(['sending', trades, 'done']);
            m.watch.length = 0;
            send.mockImplementationOnce(async () => { throw new Error('使用者取消'); });
            await expect(executeClose(p)).rejects.toThrow();
            expect(m.watch).toEqual([['done', '使用者取消']]);
        }
    });
    it('市價股票：每筆一有回應就交出，零股那筆失敗時也交出整張那筆與錯誤，錯誤照原樣丟出', async () => {
        const legs = (second: () => string) => async (...args: unknown[]) => {
            const { beforeSend, onAnswered } = args.at(-1) as { beforeSend: () => void; onAnswered: (t: unknown) => void };
            beforeSend();
            onAnswered('整張');
            beforeSend();
            const t = second();
            onAnswered(t);
            return ['整張', t];
        };
        for (const p of [plan(stock(), c2330, { quantity: 1500 }), plan(stock({ cond: 'ShortSelling', direction: 'Sell', quantity: 2000 }), c2330)]) {
            m.watch.length = 0;
            m.exit.mockImplementationOnce(legs(() => '零股'));
            await executeClose(p);
            expect(m.watched.at(-1)).toBe(p);
            expect(m.watch).toEqual(['sending', ['整張'], 'sending', ['零股'], 'done']);
        }
        m.watch.length = 0;
        const error = new Error('零股失敗');
        m.exit.mockImplementationOnce(legs(() => { throw error; }));
        await expect(executeClose(plan(stock(), c2330, { quantity: 1500 }))).rejects.toBe(error);
        expect(m.watch).toEqual(['sending', ['整張'], 'sending', ['done', '零股失敗']]);
    });

    it('帶 stillOpen：先確認環境，再看面板還在不在；還在就交同一份環境記錄給 lib，不在就不送', async () => {
        const plans = [
            plan(stock(), c2330, { quantity: 1500 }),
            plan(stock(), c2330, { quantity: 2000, limit: 1085 }),
            plan(future(), txf, { quantity: 1 }),
        ];
        for (const p of plans) {
            let here = true;
            await executeClose(p, undefined, () => here);
            const sent = [...m.exit.mock.calls, ...m.quick.mock.calls];
            expect(sent).toHaveLength(1);
            expect((sent[0]!.at(-1) as { serverMode: unknown }).serverMode).toBe(m.ensureMode.mock.calls[0]![0]);
            for (const f of [m.exit, m.quick, m.ensureMode]) f.mockClear();
            m.ensureMode.mockImplementationOnce(async () => { here = false; });
            const err = await executeClose(p, undefined, () => here).then(() => null, (e: unknown) => e as Error);
            expect(err?.message).toBe(CLOSE_TEXT.left);
            expect(isNotStarted(err)).toBe(true);
            expect(m.exit).not.toHaveBeenCalled();
            expect(m.quick).not.toHaveBeenCalled();
            m.ensureMode.mockClear();
        }
    });

    const attempt = async (p: AccountedPosition, pick: { quantity: number; limit?: number }, change: () => void) => {
        const chosen = plan(p, c2330, pick);
        const verify = assertStillClosable(chosen, p);
        change();
        return executeClose(chosen, verify).then(() => null, (e: unknown) => e as Error);
    };
    it('確認期間可平的數量變少（賣掉一部分、多了一筆委託、持倉不見）：不送，而且是「未送出」', async () => {
        const cases: [() => void, string][] = [
            [() => state([stock({ quantity: 1000 })]), CLOSE_TEXT.changed],
            [() => state([stock()], [working({ quantity: 2 })]), CLOSE_TEXT.changed],
            [() => state([]), CLOSE_TEXT.gone],
        ];
        for (const [change, text] of cases) {
            state([stock()]);
            for (const pick of [{ quantity: 2000 }, { quantity: 2000, limit: 1085 }]) {
                const err = await attempt(stock(), pick, change);
                expect(err?.message).toBe(text);
                expect(isNotStarted(err)).toBe(true);
            }
        }
        state([stock()]);
        expect(await attempt(stock(), { quantity: 2000 }, () => state([stock({ quantity: 2000 })]))).toBeNull();
    });
    it('委託待對帳時（例如剛改價）：場上的委託照樣佔用，送出前也擋', async () => {
        const pending = { updatedAt: 1, needsReconcile: true };
        state([stock({ quantity: 3000 })], [], pending);
        const err = await attempt(stock({ quantity: 3000 }), { quantity: 3000 }, () => state([stock({ quantity: 3000 })], [working({ quantity: 3 })], pending));
        expect(err?.message).toBe(CLOSE_TEXT.changed);
        expect(isNotStarted(err)).toBe(true);
    });
    it('市價兩腳：第二腳也扣掉場上全部的委託（含整張那腳與別的委託）', async () => {
        const whole = working({ quantity: 1 });
        const other = working({ id: 'b', quantity: 800, order_lot: 'IntradayOdd' });
        const legs = (between: () => void) => m.exit.mockImplementation(async (...a: unknown[]) => {
            const { beforeSend } = a.at(-1) as { beforeSend: () => void };
            beforeSend();
            between();
            beforeSend();
        });
        const p = stock({ quantity: 2300 });
        // 原本就有的 800 股一直在；整張那腳在場上或已成交，剩下的 500 股都還夠
        for (const after of [() => state([p], [other, whole]), () => state([stock({ quantity: 1300 })], [other])]) {
            state([p], [other]);
            legs(after);
            expect(await attempt(p, { quantity: 1500 }, () => undefined)).toBeNull();
        }
        // 兩腳之間別的委託變多：2,000 股裡 1,000 股是整張那腳、800 股被佔用，剩下的不夠 500 股
        const p2 = stock({ quantity: 2000 });
        state([p2], [working({ id: 'b', quantity: 100, order_lot: 'IntradayOdd' })]);
        legs(() => state([p2], [whole, other]));
        expect((await attempt(p2, { quantity: 1500 }, () => undefined))?.message).toBe(CLOSE_TEXT.changed);
    });
    it('市價兩腳：整張那腳已在場上時，零股那腳照送；持倉連零股都沒有才擋', async () => {
        const legs = (between: () => void) => m.exit.mockImplementation(async (...a: unknown[]) => {
            const { beforeSend } = a.at(-1) as { beforeSend: () => void };
            beforeSend();
            between();
            beforeSend();
        });
        legs(() => state([stock()], [working({ quantity: 3 })]));
        expect(await attempt(stock(), { quantity: 3500 }, () => undefined)).toBeNull();
        state([stock()]);
        legs(() => state([stock({ quantity: 500 })]));
        expect(await attempt(stock(), { quantity: 3500 }, () => undefined)).toBeNull();
        state([stock()]);
        legs(() => state([stock({ quantity: 400 })]));
        expect((await attempt(stock(), { quantity: 3500 }, () => undefined))?.message).toBe(CLOSE_TEXT.changed);
    });
});

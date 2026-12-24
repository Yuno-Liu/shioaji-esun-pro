// 今日損益（估）：公式、今天買賣、資料不夠時不猜。時刻一律用 Date.UTC（台北＝UTC+8），不看執行環境的時區
import { describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { AccountedTrade } from '../../lib/types/order';
import type { AccountedPosition } from '../../lib/types/portfolio';
vi.mock('../../lib/trade', () => ({ notify: () => undefined }));

import { markOldFrame } from '../../lib/book-continuity';
import type { SseTick } from '../../lib/types/market';
import { DAY_PNL_TEXT, dayFills, dayPnlItems, dayPnlTotal, futuresDayStart, rowDayPnl, type DayPnlContext } from './day-pnl';

/** 2026-12-24（週四）台北時刻 */
const at = (h: number, mi = 0, day = 24) => Date.UTC(2026, 11, day, h - 8, mi);
const acc = { account_type: 'S', broker_id: '9A95', account_id: '1', person_id: '', signed: true, username: '' };
const fut = { ...acc, account_type: 'F', broker_id: 'F002000' };
const contract = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, reference: 1070, update_date: '2026/12/24' } as unknown as ContractInfo;
const txf = { ...contract, exchange: 'TAIFEX', code: 'TXFA7', security_type: 'FUT', category: 'TXF', underlying_kind: 'I', multiplier: 200, reference: 22800 } as unknown as ContractInfo;
const pos = (over: object = {}) => ({ id: 1, code: '2330', direction: 'Buy', quantity: 3000, price: 1000, last_price: 1085, pnl: 0, yd_quantity: 3000, cond: 'Cash', account: acc, ...over }) as unknown as AccountedPosition;
const future = (over: object = {}) => ({ id: 2, code: 'TXFA7', direction: 'Buy', quantity: 2, price: 22000, last_price: 22900, pnl: 0, account: fut, ...over }) as unknown as AccountedPosition;
const deal = (action: 'Buy' | 'Sell', quantity: number, price: number, ts: number, over: { order?: object; status?: object; account?: object; code?: string } = {}) => ({
    account: over.account ?? acc,
    contract: { code: over.code ?? '2330', target_code: null },
    order: { action, quantity, price, order_lot: 'Common', order_cond: 'Cash', ...over.order },
    status: { status: 'Filled', deal_quantity: quantity, deals: [{ seq: '1', price, quantity, ts: ts / 1000 }], ...over.status },
}) as unknown as AccountedTrade;
const tick = (close: number, chg: number, date = '2026/12/24', time = '10:00:00.000000') => ({ close: String(close), price_chg: String(chg), date, time });

function items(positions: AccountedPosition[], trades: AccountedTrade[] | null = [], over: Partial<DayPnlContext> & { c?: ContractInfo; tick?: ReturnType<typeof tick> } = {}) {
    const now = over.now ?? at(10, 30);
    return dayPnlItems(positions, {
        now,
        fills: trades && dayFills(trades, now),
        ydUncertain: () => false,
        contractOf: code => (over.c ?? (code === 'TXFA7' ? txf : contract)),
        tickOf: () => ('tick' in over ? over.tick : tick(1085, 15)),
        ...over,
    });
}
const one = (...args: Parameters<typeof items>) => { const [i, ...rest] = items(...args); expect(rest).toHaveLength(0); return { value: i!.value, note: i!.note }; };

describe('股票', () => {
    it('昨天就有的：漲跌 × 股數，和成本無關', () => {
        expect(one([pos()])).toEqual({ value: 45_000, note: null });
        expect(one([pos({ price: 5 })]).value).toBe(45_000);
    });
    it('今天買的從買價算、今天賣的算到賣價（2 張留倉、買 1 張 1080、賣 1 張 1090）', () => {
        const trades = [deal('Buy', 1, 1080, at(9, 30)), deal('Sell', 1, 1090, at(10))];
        // 留 2 張 ×15 ＋（昨日的 1 張賣在 1090：+20）＋（今天買的 1 張：+5）：昨日 3 張、現在 3 張
        expect(one([pos()], trades)).toEqual({ value: 2 * 15_000 + 20_000 + 5_000, note: null });
    });
    it('零股以股計；今天才買的不需要參考價', () => {
        const odd = deal('Buy', 200, 1080, at(9, 30), { order: { order_lot: 'IntradayOdd' } });
        expect(one([pos({ quantity: 200, yd_quantity: 0 })], [odd], { c: { ...contract, reference: 0 } as ContractInfo })).toEqual({ value: 1_000, note: null });
    });
    it('融券：跌了是賺', () => {
        expect(one([pos({ direction: 'Sell', cond: 'ShortSelling', last_price: 1060 })], [], { tick: tick(1060, -10) }).value).toBe(30_000);
    });
    it('參考價以成交自己帶的為準（除權息日）；昨天的成交不算今天的', () => {
        expect(one([pos()], [], { c: { ...contract, reference: 1085 } as ContractInfo }).value).toBe(45_000);
        expect(one([pos()], [], { tick: tick(1085, 15, '2026/12/23') })).toEqual({ value: null, note: DAY_PNL_TEXT.noTrade });
    });
    it('沒收到過成交：用券商現價並註明；現價其實是均價時不算', () => {
        expect(one([pos()], [], { tick: undefined })).toEqual({ value: 45_000, note: DAY_PNL_TEXT.priceTime });
        expect(one([pos({ last_price: 1000 })], [], { tick: undefined })).toEqual({ value: null, note: DAY_PNL_TEXT.noPrice });
    });
    it('手上的成交是中斷前的：參考價照用，現價用持倉列較新的那個', () => {
        const old = tick(1085, 15, '2026/12/24', '12:50:00');
        markOldFrame(old as unknown as SseTick);
        // 12:50 之後離開，收盤 1070 才回來：今天不漲不跌
        expect(one([pos({ last_price: 1070 })], [], { now: at(14, 45), tick: old })).toEqual({ value: 0, note: null });
    });
    it('今天才買的：沒有市價（填了均價）不當成損益 0；有別的現價但沒收到成交時註明', () => {
        const bought = [deal('Buy', 1, 1080, at(9, 30))];
        const p = (last_price: number) => [pos({ quantity: 1000, yd_quantity: 0, price: 1080, last_price })];
        expect(one(p(1080), bought, { tick: undefined })).toEqual({ value: null, note: DAY_PNL_TEXT.noPrice });
        expect(one(p(1085), bought, { tick: undefined })).toEqual({ value: 5_000, note: DAY_PNL_TEXT.priceTime });
        // 今天有成交：真的和成本同價就是 0，持倉列還是均價時用成交價
        expect(one(p(1080), bought, { tick: tick(1080, 10) })).toEqual({ value: 0, note: null });
        expect(one(p(1080), bought, { tick: tick(1085, 15) })).toEqual({ value: 5_000, note: null });
        const old = tick(1085, 15);
        markOldFrame(old as unknown as SseTick);
        expect(one(p(1080), bought, { tick: old })).toEqual({ value: null, note: DAY_PNL_TEXT.noPrice });
    });
    it('資料不夠：回原因，不給數字', () => {
        const partial = deal('Buy', 2, 1080, at(9, 30), { status: { deal_quantity: 2, deals: [{ seq: '1', price: 1080, quantity: 1, ts: at(9, 30) / 1000 }] } });
        const cases: [Parameters<typeof items>, string][] = [
            [[[pos()], null], DAY_PNL_TEXT.orders],
            [[[pos({ doubtful: true })]], DAY_PNL_TEXT.reconcile],
            [[[pos({ reconcileReason: 'x' })]], DAY_PNL_TEXT.reconcile],
            [[[pos()], [partial]], DAY_PNL_TEXT.deals],
            [[[pos({ yd_quantity: 1000 })]], DAY_PNL_TEXT.mismatch],
            [[[pos({ quantity: 1000, yd_quantity: 0 })], [deal('Buy', 2, 1080, at(9, 30))]], DAY_PNL_TEXT.mismatch],
            [[[pos()], [], { now: at(8, 30) }], DAY_PNL_TEXT.notOpen],
            [[[pos()], [], { tick: undefined, c: { ...contract, update_date: '2026/12/23' } as ContractInfo }], DAY_PNL_TEXT.reference],
            [[[pos()], [], { tick: undefined, c: { ...contract, update_date: '' } as ContractInfo }], DAY_PNL_TEXT.reference],
            [[[pos()], [], { contractOf: () => undefined }], DAY_PNL_TEXT.contract],
        ];
        for (const [args, note] of cases) expect(one(...args), note).toEqual({ value: null, note });
    });
    it('昨餘：賣出後變少的寫法也接受；模擬環境的昨餘不拿來核對，但註明', () => {
        const sold = [deal('Sell', 1, 1090, at(10))];
        for (const yd of [3000, 2000]) expect(one([pos({ quantity: 2000, yd_quantity: yd })], sold).value).toBe(50_000);
        expect(one([pos({ yd_quantity: 3 })], [], { ydUncertain: () => true })).toEqual({ value: 45_000, note: DAY_PNL_TEXT.yesterday });
    });
    it('今天全部賣掉的也算；先買後賣的當沖不需要參考價', () => {
        const [gone] = items([], [deal('Sell', 1, 1090, at(10))]);
        expect(gone).toMatchObject({ rows: [], code: '2330', value: 20_000 });
        const [round] = items([], [deal('Buy', 1, 1080, at(9, 30)), deal('Sell', 1, 1090, at(10))], { contractOf: () => undefined });
        expect(round!.value).toBe(10_000);
    });
    it('昨天的成交不算今天的；帳戶與信用條件分開', () => {
        expect(one([pos()], [deal('Buy', 1, 900, at(10, 0, 23))]).value).toBe(45_000);
        const others = items([pos()], [deal('Buy', 1, 1080, at(10), { account: { ...acc, account_id: '2' } })]);
        expect(others.map(i => i.value)).toEqual([45_000, null]);
    });
});

describe('期貨、選擇權', () => {
    const day = tick(22900, 100);
    it('交易日從前一個平日 15:00 起算（週末往前找）', () => {
        expect(futuresDayStart(at(10))).toBe(at(15, 0, 23));
        expect(futuresDayStart(at(16))).toBe(at(15));
        expect(futuresDayStart(at(10, 0, 27))).toBe(at(15, 0, 25)); // 週日 → 週五
        expect(futuresDayStart(at(10, 0, 28))).toBe(at(15, 0, 25)); // 週一日盤 → 週五夜盤
    });
    it('漲跌 × 乘數 × 口數；昨日口數是推算的，一定註明', () => {
        expect(one([future()], [], { tick: day })).toEqual({ value: 40_000, note: DAY_PNL_TEXT.night });
        expect(one([future({ direction: 'Sell' })], [], { tick: day }).value).toBe(-40_000);
        const bought = deal('Buy', 1, 22850, at(20, 0, 23), { account: fut, code: 'TXFA7' }); // 昨晚夜盤屬於今天
        expect(one([future()], [bought], { tick: day }).value).toBe((100 + 50) * 200);
        const earlier = deal('Buy', 1, 22850, at(11, 0, 23), { account: fut, code: 'TXFA7' }); // 昨天日盤不算
        expect(one([future()], [earlier], { tick: day }).value).toBe(40_000);
    });
    it('換時段後還沒有成交：不拿前一個時段的價', () => {
        expect(one([future()], [], { now: at(15, 1), tick: day })).toEqual({ value: null, note: DAY_PNL_TEXT.noTrade });
        expect(one([future()], [], { now: at(14, 50), tick: undefined })).toEqual({ value: null, note: DAY_PNL_TEXT.reference });
    });
    it('選擇權夜盤、日盤到 16:15 的商品：不算', () => {
        const opt = { ...txf, security_type: 'OPT' } as ContractInfo;
        expect(one([future()], [], { c: opt, now: at(20), tick: tick(120, 10, '2026/12/24', '19:59:00') })).toEqual({ value: null, note: DAY_PNL_TEXT.optionNight });
        expect(one([future({ last_price: 120 })], [], { c: opt, tick: tick(120, 10) }).value).toBe(4_000);
        expect(one([future()], [], { c: { ...txf, underlying_kind: 'E' } as ContractInfo, tick: day })).toEqual({ value: null, note: DAY_PNL_TEXT.session });
    });
    it('同一商品分成多列：列上不拆，合計算一次', () => {
        const [item, ...rest] = items([future({ id: 1, quantity: 1 }), future({ id: 2, quantity: 1 })], [], { tick: day });
        expect(rest).toHaveLength(0);
        expect(rowDayPnl(item)).toEqual({ value: null, note: DAY_PNL_TEXT.merged });
        expect(dayPnlTotal([item!])).toEqual({ value: 40_000, unknown: 0, soldOut: false, noted: 1, notes: [DAY_PNL_TEXT.night] });
    });
});

it('合計：算不出來的不計入並數出筆數；全部算不出來是 null，不是 0', () => {
    const list = items([pos(), pos({ id: 2, code: '2317', doubtful: true })]);
    expect(dayPnlTotal(list)).toEqual({ value: 45_000, unknown: 1, soldOut: false, noted: 0, notes: [] });
    expect(dayPnlTotal(list.slice(1)).value).toBeNull();
    expect(dayPnlTotal([]).value).toBeNull();
});

it('合計：有數字但不確定的，數出筆數並列出不重複的附註', () => {
    const list = items([pos(), future(), future({ id: 3, account: { ...fut, account_id: '2' } })], [], {
        tickOf: code => (code === 'TXFA7' ? tick(22900, 100) : tick(1085, 15)),
    });
    expect(dayPnlTotal(list)).toMatchObject({ value: 45_000 + 80_000, unknown: 0, noted: 2, notes: [DAY_PNL_TEXT.night] });
    const [unsure] = items([pos()], [], { tick: undefined, ydUncertain: () => true });
    expect(dayPnlTotal([unsure!]).notes).toEqual([DAY_PNL_TEXT.yesterday, DAY_PNL_TEXT.priceTime]);
});

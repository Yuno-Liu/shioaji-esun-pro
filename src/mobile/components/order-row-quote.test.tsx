// 委託列的現價：看得見才訂閱、哪些委託有這一行、沒有現在的價時不顯示檔數
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ last: null as number | null, calls: [] as unknown[] }));
vi.mock('../hooks/use-live-prices', () => ({
    useLivePrices: (c: { code: string }, o: object) => { h.calls.push([c.code, o]); return { last: h.last, bid1: null, ask1: null }; },
}));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: (code: string) => ({ code, name: '台積電', security_type: 'STK', exchange: 'TSE' }),
    ensureContract: () => Promise.resolve(undefined),
}));
vi.mock('./order-action-sheet', () => ({ currentOrderPrice: (t: { order: { price: number }; status: { modified_price: number } }) => t.status.modified_price || t.order.price }));
vi.mock('../../lib/shioaji', () => ({}));

import type { Trade } from '../../lib/types/order';
import { hasRowQuote, OrderRowQuote } from './order-row-quote';
import type { VisibilityTracker } from './quote-row';

const trade = (order: object = {}, contract: object = {}, modified_price = 0) => ({
    contract: { code: '2330', security_type: 'STK', exchange: 'TSE', ...contract },
    order: { id: 'o1', action: 'Buy', price: 575, price_type: 'LMT', order_lot: 'Common', ...order },
    status: { modified_price },
}) as unknown as Trade;

let see: ((visible: boolean) => void) | undefined;
const tracker: VisibilityTracker = { supported: true, observe: (_el, onChange) => { see = onChange; return () => { see = undefined; }; }, disconnect: () => undefined };
let view: ReactTestRenderer | undefined;
const shown = () => (view!.root.findByProps({ 'data-testid': 'order-live' }).children as (string | { children: unknown[] })[]).map(function text(c): string { return typeof c === 'string' ? c : (c.children as never[]).map(text).join(''); }).join('');
async function render(t: Trade, props: Partial<Parameters<typeof OrderRowQuote>[0]> = {}) {
    await act(async () => { view = create(createElement(OrderRowQuote, { trade: t, tracker, fallbackVisible: false, ...props }), { createNodeMock: () => ({}) }); });
}
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); h.last = 582; h.calls = []; });
afterEach(async () => { await act(async () => view?.unmount()); view = undefined; vi.unstubAllGlobals(); });

describe('OrderRowQuote', () => {
    it('看得見才訂閱，只要成交；離開畫面就不再訂閱', async () => {
        await render(trade({}, {}, 578));
        expect(h.calls).toEqual([]);
        expect(shown()).toBe('現價 —');
        await act(async () => { see!(true); });
        expect(h.calls).toEqual([['2330', { oddLot: false, tickOnly: true }]]);
        expect(shown()).toBe('現價 582・差 4 檔'); // 改過價的用新的委託價
        h.calls = [];
        await act(async () => { see!(false); });
        expect([h.calls, shown()]).toEqual([[], '現價 —']);
    });

    it('沒有現在的價：不顯示檔數', async () => {
        h.last = null;
        await render(trade());
        await act(async () => { see!(true); });
        expect(shown()).toBe('現價 —');
    });

    it('市價單只有現價；盤中零股看零股行情', async () => {
        await render(trade({ price_type: 'MKT', price: 0 }));
        await act(async () => { see!(true); });
        expect(shown()).toBe('現價 582');
        await act(async () => view!.unmount());
        h.calls = [];
        await render(trade({ order_lot: 'IntradayOdd' }));
        await act(async () => { see!(true); });
        expect(h.calls).toEqual([['2330', { oddLot: true, tickOnly: true }]]);
    });

    it('瀏覽器不能判斷看不看得見：只有前幾列訂閱', async () => {
        const unsupported = { ...tracker, supported: false };
        await render(trade(), { tracker: unsupported });
        expect(h.calls).toEqual([]);
        await act(async () => view!.unmount());
        await render(trade(), { tracker: unsupported, fallbackVisible: true });
        expect(h.calls).toHaveLength(1);
    });
});

it('沒有可以比較的即時成交：不顯示這一行', () => {
    expect(hasRowQuote(trade())).toBe(true);
    expect(hasRowQuote(trade({ order_lot: undefined }))).toBe(true);
    expect(hasRowQuote(trade({}, { security_type: 'OPT', exchange: 'TAIFEX' }))).toBe(true);
    for (const lot of ['Odd', 'Fixing', 'BlockTrade']) expect(hasRowQuote(trade({ order_lot: lot }))).toBe(false);
    expect(hasRowQuote(trade({ order_lot: 'IntradayOdd' }, { exchange: 'OES' }))).toBe(false);
    expect(hasRowQuote(trade({}, { region: 'US' }))).toBe(false);
});

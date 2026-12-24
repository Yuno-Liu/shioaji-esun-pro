// 再下一筆：帶入哪些欄位、哪些委託不提供（結果未確認的重下可能變兩筆）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/order-action-sheet', () => ({
    avgFillText: (t: { avg?: string }) => t.avg ?? null,
    orderPriceText: (t: { status: { modified_price: number }; order: { price: number } }) => String(t.status.modified_price || t.order.price || '市價'),
    orderUnitOf: () => '張',
    tradeAccountOf: (t: { order: { account: object } }) => t.order.account,
}));

import { esunQuantityConflictOf, esunUnresolvedFailureOf, fromEsunOrderResult } from '../../lib/esun/order-mapping';
import { noteStockOrderConditions, resetStockOrderConditionsForTest } from '../../lib/stock-order-conditions';
import type { Trade } from '../../lib/types/order';
import type { Account } from '../../lib/types/portfolio';
import { isNamedInReconcile, reorderRequest } from './reorder';
import { opensInOddLot, rememberTicketLot } from './ticket-lot-memory';

beforeEach(() => { vi.stubGlobal('localStorage', undefined); resetStockOrderConditionsForTest(); });
afterEach(() => { vi.unstubAllGlobals(); resetStockOrderConditionsForTest(); });

const account = { account_type: 'S', broker_id: '9A95', account_id: '0123456' };
const trade = (over: { order?: object; status?: object; contract?: object; avg?: string } = {}) => ({
    contract: { code: '2330', security_type: 'STK', exchange: 'TSE', ...over.contract },
    order: { id: 'o1', seqno: 'S1', ordno: 'A1', action: 'Buy', price: 580, quantity: 10, price_type: 'LMT', order_type: 'ROD', order_lot: 'Common', order_cond: 'Cash', account, ...over.order },
    status: { id: 'o1', status: 'Filled', status_code: '00', deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [], ...over.status },
    avg: over.avg,
}) as unknown as Trade;

describe('reorderRequest', () => {
    it('帶入商品、方向、原委託數量、單位、條件；價格不帶，只當說明', () => {
        const req = reorderRequest(trade({
            order: { action: 'Sell', order_cond: 'MarginTrading', order_type: 'IOC' },
            status: { status: 'Cancelled', deal_quantity: 7, cancel_quantity: 3, modified_price: 582 },
            avg: '581.5',
        }))!;
        expect(req).toEqual({
            code: '2330', action: 'Sell', source: 'other', quantity: 10, priceType: 'LMT', orderType: 'IOC', cond: 'MarginTrading',
            previous: { price: '委託價 582、成交均價 581.5', quantity: 10, original: 10, filled: 7, cancelled: 3, unit: '張', account },
        });
        expect(req).not.toHaveProperty('price');
    });

    it('這檔上次用零股：再下一筆整股買單仍是整股，5 張不會變成 5 股', () => {
        const store = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
        const contract = { code: '2330', security_type: 'STK' as const };
        rememberTicketLot(contract, true);
        const opened = { price: null, seq: 1 } as const;
        expect(opensInOddLot({ code: '2330', action: 'Buy', source: 'button', ...opened }, contract)).toBe(true);
        expect(opensInOddLot({ action: null, source: 'other', ...reorderRequest(trade({ order: { quantity: 5 } }))!, ...opened }, contract)).toBe(false);
    });

    it('零股、期貨的倉別與範圍市價照原本的', () => {
        expect(reorderRequest(trade({ order: { order_lot: 'IntradayOdd', quantity: 300 } }))).toMatchObject({ lot: 'IntradayOdd', quantity: 300 });
        const futures = reorderRequest(trade({ contract: { code: 'TXFL6', security_type: 'FUT', exchange: 'TAIFEX' }, order: { octype: 'Cover', price_type: 'MKP', order_type: 'IOC' } }))!;
        expect(futures).toMatchObject({ code: 'TXFL6', octype: 'Cover', priceType: 'MKP', orderType: 'IOC' });
        expect(futures).not.toHaveProperty('lot');
    });

    it('減量過、還在場上：帶入減量後的數量；已結束的分不出減量與刪單，帶原委託量', () => {
        const quantities = (status: object) => reorderRequest(trade({ status }))!;
        expect(quantities({ status: 'Submitted', cancel_quantity: 7 })).toMatchObject({ quantity: 3, previous: { quantity: 3, original: 10, cancelled: 7 } });
        expect(quantities({ status: 'PartFilled', deal_quantity: 2, cancel_quantity: 3 })).toMatchObject({ quantity: 7, previous: { original: 10, filled: 2, cancelled: 3 } });
        expect(quantities({ status: 'Cancelled', cancel_quantity: 10 })).toMatchObject({ quantity: 10, previous: { quantity: 10, original: 10, cancelled: 10 } });
        // 券商狀態還是委託中，但取消量已涵蓋全部：其實是刪單
        expect(quantities({ status: 'Submitted', deal_quantity: 2, cancel_quantity: 8 })).toMatchObject({ quantity: 10 });
    });

    it('有確定結果的都可以：預約、委託中、部分成交、成交、取消、被拒', () => {
        for (const status of ['PreSubmitted', 'Submitted', 'PartFilled', 'Filled', 'Cancelled']) expect(reorderRequest(trade({ status: { status } })), status).not.toBeNull();
        expect(reorderRequest(trade({ status: { status: 'Failed', status_code: '88', msg: '餘額不足' } }))).not.toBeNull();
        expect(reorderRequest(trade({ order: { ordno: '00000' }, status: { status: 'PendingSubmit', status_code: '0', msg: '委託處理中,請於交易時間確認委託狀態!' } }))).not.toBeNull();
    });

    it('結果未確認的不提供', () => {
        expect(reorderRequest(trade({ status: { status: 'Inactive' } }))).toBeNull();
        expect(reorderRequest(trade({ status: { status: 'PendingSubmit' } }))).toBeNull();
        expect(reorderRequest(trade({ order: { ordno: '00000' }, status: { status: 'PendingSubmit', status_code: '0', msg: '看不懂的回應' } }))).toBeNull();
        // 沒有訊息、沒有書號的失敗：不知道委託在不在
        expect(reorderRequest(trade({ order: { ordno: '' }, status: { status: 'Failed', status_code: 'X9' } }))).toBeNull();
        expect(reorderRequest(trade({ status: { status: 'SomethingNew' } }))).toBeNull();
    });

    it('手機不能下的、認不得的條件不提供，不換成別的', () => {
        expect(reorderRequest(trade({ contract: { region: 'US' } }))).toBeNull();
        expect(reorderRequest(trade({ contract: { exchange: 'OES' }, order: { order_lot: 'IntradayOdd' } }))).toBeNull();
        expect(reorderRequest(trade({ contract: { security_type: 'IND' } }))).toBeNull();
        for (const order of [{ order_lot: 'Fixing' }, { order_lot: 'BlockTrade' }, { order_cond: 'SBLShort' }, { price_type: 'XXX' }, { order_type: 'GTC' }, { quantity: 0 },
            { order_lot: undefined }, { order_lot: '' }, { order_cond: undefined }, { price_type: undefined }, { order_type: undefined }]) {
            expect(reorderRequest(trade({ order })), JSON.stringify(order)).toBeNull();
        }
    });
});

it('期貨委託沒有倉別：不當成自動', () => {
    const futures = (octype?: string) => reorderRequest(trade({ contract: { code: 'TXFL6', security_type: 'FUT', exchange: 'TAIFEX' }, order: { octype, order_lot: undefined, order_cond: undefined } }));
    expect(futures('Auto')).toMatchObject({ octype: 'Auto' });
    for (const octype of [undefined, '', 'Other']) expect(futures(octype), String(octype)).toBeNull();
});

describe('永豐的股票委託（回報與查詢都不帶 daytrade_short）', () => {
    const note = (order: object, ordno = 'A1') => noteStockOrderConditions(account as unknown as Account, { id: 'o1', seqno: 'S1', ordno }, order);
    const sell = (order: object = {}) => reorderRequest(trade({ order: { action: 'Sell', ...order } }));

    it('整股現股賣出：有送單紀錄才知道是不是當沖先賣，照原本的帶入', () => {
        expect(sell()).toBeNull();
        expect(sell({ daytrade_short: null })).toBeNull();
        note({ daytrade_short: true });
        expect(sell()).toMatchObject({ action: 'Sell', daytradeShort: true });
        expect(sell()).not.toHaveProperty('cond');
        note({});
        expect(sell()).not.toBeNull();
        expect(sell()).not.toHaveProperty('daytradeShort');
    });

    it('紀錄是別筆委託的、或和委託列不同：不提供', () => {
        note({ daytrade_short: true }, 'B2');
        expect(sell()).toBeNull();
        note({ order_cond: 'MarginTrading' });
        expect(sell()).toBeNull();
        note({ daytrade_short: true });
        expect(sell({ daytrade_short: false })).toBeNull();
    });

    it('委託列沒有信用條件：用紀錄的，沒有紀錄就不提供', () => {
        expect(reorderRequest(trade({ order: { order_cond: '' } }))).toBeNull();
        note({ order_cond: 'MarginTrading' });
        expect(reorderRequest(trade({ order: { order_cond: '' } }))).toMatchObject({ cond: 'MarginTrading' });
    });

    it('買進、零股賣出、信用賣出沒有當沖先賣：不需要紀錄', () => {
        expect(reorderRequest(trade())).not.toBeNull();
        expect(sell({ order_lot: 'IntradayOdd' })).toMatchObject({ lot: 'IntradayOdd' });
        expect(sell({ order_cond: 'ShortSelling' })).toMatchObject({ cond: 'ShortSelling' });
    });
});

describe('玉山的委託（fromEsunOrderResult）', () => {
    const esun = { account_type: 'S', broker_id: '8840', account_id: '0099887', signed: true, person_id: '', username: '' } as Account;
    const row = (over: object = {}) => fromEsunOrderResult({
        ord_no: 'A0001', stock_no: '2330', buy_sell: 'S', ap_code: '1', price_flag: '0', bs_flag: 'R', trade: '0',
        od_price: 580, org_qty: 5, mat_qty: 0, cel_qty: 0, ord_date: '20261224', ord_time: '100000000', ...over,
    } as never, esun)!;
    const note = (order: object) => noteStockOrderConditions(esun, { id: 'A0001', seqno: 'A0001', ordno: 'A0001' }, order);

    it('當沖先賣、融資、融券：委託列寫明的照原本帶入', () => {
        expect(reorderRequest(row({ trade: 'A' }))).toMatchObject({ code: '2330', action: 'Sell', quantity: 5, daytradeShort: true });
        expect(reorderRequest(row({ trade: '3' }))).toMatchObject({ cond: 'MarginTrading' });
        expect(reorderRequest(row({ trade: '4' }))).toMatchObject({ cond: 'ShortSelling' });
    });

    it('寫成現股的分不出是現股還是認不得的類別：有送單紀錄才提供，買賣都一樣', () => {
        for (const type of ['0', '9', '', undefined]) for (const buy_sell of ['B', 'S']) {
            expect(row({ trade: type, buy_sell }).order).toMatchObject({ order_cond: 'Cash', daytrade_short: false });
            expect(reorderRequest(row({ trade: type, buy_sell })), `${type} ${buy_sell}`).toBeNull();
        }
        note({});
        expect(reorderRequest(row())).toMatchObject({ action: 'Sell', quantity: 5 });
        expect(reorderRequest(row())).not.toHaveProperty('daytradeShort');
        expect(reorderRequest(row({ buy_sell: 'B' }))).toMatchObject({ action: 'Buy' });
        note({ daytrade_short: true }); // 送的是當沖先賣，委託列卻是現股：互相矛盾
        expect(reorderRequest(row())).toBeNull();
    });

    it('失敗回報無法判定、數量矛盾：結果未確認，不提供', () => {
        note({});
        const failed = row({ esun_unresolved_failure: { op_code: '88', op_msg: 'x' }, esun_snapshot_missing: true });
        expect(failed.status.status).toBe('Submitted');
        expect(esunUnresolvedFailureOf(failed)).toBeDefined();
        expect(reorderRequest(failed)).toBeNull();
        const conflict = row({ mat_qty: 2, esun_quantity_conflict: { mat: { reason: 'later_snapshot' } } });
        expect(conflict.status.status).toBe('PartFilled');
        expect(esunQuantityConflictOf(conflict)).toBe(true);
        expect(reorderRequest(conflict)).toBeNull();
    });

    it('待對帳訊息點名這一筆', () => {
        expect(isNamedInReconcile(row(), '玉山委託 A0001 收到失敗回報')).toBe(true);
        for (const error of [null, '玉山委託 A00012 收到失敗回報', '玉山回報串流中斷']) expect(isNamedInReconcile(row(), error)).toBe(false);
        expect(isNamedInReconcile(trade({ order: { id: 'A0001' } }), '玉山委託 A0001 收到失敗回報')).toBe(false);
    });
});

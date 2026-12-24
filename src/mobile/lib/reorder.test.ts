// 再下一筆：帶入哪些欄位、哪些委託不提供（結果未確認的重下可能變兩筆）
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/order-action-sheet', () => ({
    avgFillText: (t: { avg?: string }) => t.avg ?? null,
    orderPriceText: (t: { status: { modified_price: number }; order: { price: number } }) => String(t.status.modified_price || t.order.price || '市價'),
    orderUnitOf: () => '張',
    tradeAccountOf: (t: { order: { account: object } }) => t.order.account,
}));

import type { Trade } from '../../lib/types/order';
import { reorderRequest } from './reorder';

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
            previous: { price: '委託價 582、成交均價 581.5', quantity: 10, filled: 7, unit: '張', account },
        });
        expect(req).not.toHaveProperty('price');
    });

    it('當沖先賣、零股、期貨的倉別與範圍市價照原本的', () => {
        expect(reorderRequest(trade({ order: { action: 'Sell', daytrade_short: true } }))).toMatchObject({ daytradeShort: true });
        expect(reorderRequest(trade({ order: { order_lot: 'IntradayOdd', quantity: 300 } }))).toMatchObject({ lot: 'IntradayOdd', quantity: 300 });
        const futures = reorderRequest(trade({ contract: { code: 'TXFL6', security_type: 'FUT', exchange: 'TAIFEX' }, order: { octype: 'Cover', price_type: 'MKP', order_type: 'IOC' } }))!;
        expect(futures).toMatchObject({ code: 'TXFL6', octype: 'Cover', priceType: 'MKP', orderType: 'IOC' });
        expect(futures).not.toHaveProperty('lot');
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
        for (const order of [{ order_lot: 'Fixing' }, { order_lot: 'BlockTrade' }, { order_cond: 'SBLShort' }, { price_type: 'XXX' }, { order_type: 'GTC' }, { quantity: 0 }]) {
            expect(reorderRequest(trade({ order })), JSON.stringify(order)).toBeNull();
        }
    });
});

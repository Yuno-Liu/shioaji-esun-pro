// 玉山先賣成交沒有自己的時間時（舊 bridge、bridge 重啟後只剩彙總成交），可回補量仍要算得到，
// 否則日虧上限後的回補買進會被當成新倉擋下；但只能少算，不能多算
import { expect, it } from 'vitest';
import { accountCoverRoom } from '../flash-order-totals';
import { ESUN_BROKER_CODE } from './types';

type AccountedTrade = Parameters<typeof accountCoverRoom>[0][number];

const NOW = Date.UTC(2026, 11, 14, 3, 0); // 台北 11:00
const at = (h: number, m: number) => Date.UTC(2026, 11, 14, h - 8, m) / 1000;
const S = { account_type: 'S', broker_id: ESUN_BROKER_CODE, account_id: '0000001' };
let n = 0;
/** dealAt 省略＝成交時間只有委託時間（沒有真正的時間） */
const row = (action: 'Buy' | 'Sell', quantity: number, orderAt: number, dealAt?: number, status = 'Filled') => {
    const id = `T${++n}`;
    const deal = status === 'Filled' ? quantity : 0;
    return {
        account: S, contract: { code: '2330', security_type: 'STK', exchange: 'TSE' },
        order: { id, seqno: id, ordno: id, action, quantity, price: 100, order_lot: 'Common', order_cond: 'Cash', daytrade_short: action === 'Sell', account: S },
        status: { status, order_ts: orderAt, deal_quantity: deal, cancel_quantity: 0, deals: deal ? [{ seq: `D${n}`, price: 100, quantity, ts: dealAt ?? orderAt }] : [] },
    } as unknown as AccountedTrade;
};
const room = (...trades: AccountedTrade[]) => accountCoverRoom(trades, S, '2330', false, NOW);

it('先賣成交沒有時間：仍有可回補量', () => {
    expect(room(row('Sell', 2, at(9, 10)))).toBe(2);
});

it('今天所有現股買進都先扣掉，不論先後與有沒有時間', () => {
    expect(room(row('Sell', 2, at(9, 10)), row('Buy', 1, at(9, 5), at(9, 6)))).toBe(1);
    expect(room(row('Sell', 2, at(9, 10)), row('Buy', 1, at(10, 0)))).toBe(1);
    expect(room(row('Sell', 2, at(9, 10)), row('Buy', 2, at(10, 0)))).toBe(0);
    expect(room(row('Sell', 2, at(9, 10)), row('Buy', 5, at(10, 0)))).toBe(0);
});

it('在途買單也扣掉', () => {
    expect(room(row('Sell', 2, at(9, 10)), row('Buy', 1, at(10, 0), undefined, 'Submitted'))).toBe(1);
});

it('有時間與沒有時間的先賣混在一起：取兩個下界較大的，不相加', () => {
    expect(room(row('Sell', 1, at(9, 10), at(9, 11)), row('Sell', 2, at(9, 20)))).toBe(3);
    // 先買 1 再先賣：有時間的那筆單獨看可回補 1；全部買進扣掉後是 2
    expect(room(row('Buy', 1, at(9, 1), at(9, 2)), row('Sell', 1, at(9, 10), at(9, 11)), row('Sell', 2, at(9, 20)))).toBe(2);
});

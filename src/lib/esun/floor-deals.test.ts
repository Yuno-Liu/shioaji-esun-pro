// 停放的成交重播到「由讀取建立」的玉山委託列（projectTradeDeal 的 floor 規則）：不可重複計入彙總成交
import { describe, expect, it } from 'vitest';
import type { OrderEventReport } from '../order-report';
import { projectTradeDeal } from '../order-projection';
import type { AccountedTrade } from '../types/order';
import { esunAggregateDealSeq, esunFloorDeals } from './order-mapping';

const account = { account_type: 'S', broker_id: '8840', account_id: '0000001', signed: true, username: '', person_id: '' } as const;
const row = (deals: { seq: string; quantity: number }[], quantity = 5) => ({
    account,
    contract: { code: '2884', security_type: 'STK', exchange: 'TSE', target_code: null },
    order: { id: 'C0001', seqno: 'C0001', ordno: 'C0001', action: 'Buy', price: 25.5, quantity, account },
    status: {
        id: 'C0001', status: 'PartFilled', cancel_quantity: 0,
        deal_quantity: deals.reduce((n, d) => n + d.quantity, 0),
        deals: deals.map(d => ({ ...d, price: 25.5, ts: 1 })),
    },
}) as unknown as AccountedTrade;
const deal = (quantity: number, seq = '000417') => ({
    kind: 'deal', market: 'stock', tradeId: 'C0001', code: '2884', action: 'Buy', quantity, price: 25.5, ts: 2,
    raw: { exchange_seq: seq, broker_id: '8840', account_id: '0000001', code: '2884' },
}) as unknown as OrderEventReport;
const AGG = esunAggregateDealSeq('C0001');

describe('玉山委託列的 floor 規則', () => {
    it('彙總成交已含這筆：成交量不變，明細由彙總拆出', () => {
        const [next] = projectTradeDeal([row([{ seq: AGG, quantity: 3 }])], deal(2), true)!;
        expect(next!.status.deal_quantity).toBe(3);
        expect(next!.status.deals!.map(d => [d.seq, d.quantity])).toEqual([[AGG, 1], ['000417', 2]]);
    });

    it('彙總剛好等於這筆：彙總移除，不會變成全部成交', () => {
        const [next] = projectTradeDeal([row([{ seq: AGG, quantity: 3 }], 6)], deal(3), true)!;
        expect(next!.status).toMatchObject({ deal_quantity: 3, status: 'PartFilled' });
        expect(next!.status.deals!.map(d => d.seq)).toEqual(['000417']);
    });

    it('讀取沒算到這筆（彙總不夠扣）：成交量補上差額', () => {
        const [next] = projectTradeDeal([row([{ seq: AGG, quantity: 1 }])], deal(2), true)!;
        expect(next!.status.deal_quantity).toBe(2);
    });

    it('一般即時成交照加；沒有彙總成交的列不變', () => {
        expect(projectTradeDeal([row([{ seq: AGG, quantity: 2 }])], deal(2))![0]!.status.deal_quantity).toBe(4);
        expect(esunFloorDeals([{ seq: 'a', quantity: 2 }], 'C0001', 1)).toEqual([{ seq: 'a', quantity: 2 }]);
    });
});

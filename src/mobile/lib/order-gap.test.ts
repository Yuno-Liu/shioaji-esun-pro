// 委託價離現價幾檔：跨級距、期權級距表、數不出來時不顯示
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/shioaji', () => ({ fetchTickBands: () => Promise.reject(new Error('不連線')) }));

import { clearTickBands, setTickBands } from '../../lib/tick-bands';
import type { ContractInfo } from '../../lib/types/contract';
import { orderGapText, ticksBetween } from './order-gap';

const stock = (code = '2330') => ({ code, security_type: 'STK', exchange: 'TSE' }) as unknown as ContractInfo;
const txf = { code: 'TXFL6', security_type: 'FUT', exchange: 'TAIFEX', tick: 1 } as unknown as ContractInfo;
const txo = { code: 'TXO23000L6', security_type: 'OPT', exchange: 'TAIFEX', tick: 1, tick_rule: 'txo' } as unknown as ContractInfo;
afterEach(() => { clearTickBands(); });

describe('ticksBetween', () => {
    it('股票跨級距一檔一檔數，往上往下都對', () => {
        expect(ticksBetween(stock(), 578, 582)).toBe(4);
        expect(ticksBetween(stock(), 582, 578)).toBe(-4);
        expect(ticksBetween(stock(), 998, 1010)).toBe(4); // 999、1000、1005、1010
        expect(ticksBetween(stock(), 1010, 998)).toBe(-4);
        expect(ticksBetween(stock('0050'), 49.99, 50.05)).toBe(2);
        expect(ticksBetween(stock(), 100, 100)).toBe(0);
    });

    it('期貨固定跳動點；選擇權等級距表讀到才算', () => {
        expect(ticksBetween(txf, 22_800, 23_010)).toBe(210);
        expect(ticksBetween(txo, 9.9, 12)).toBeNull();
        setTickBands('txo', [{ min: 0, max: 10, tick: 0.1 }, { min: 10, max: null, tick: 1 }] as never);
        expect(ticksBetween(txo, 9.9, 12)).toBe(3);
    });

    it('不在檔位上、差太遠、沒有價格：不猜', () => {
        expect(ticksBetween(stock(), 578.3, 582)).toBeNull();
        expect(ticksBetween(txf, 22_800, 22_800.5)).toBeNull();
        expect(ticksBetween(stock(), 0.01, 5000)).toBeNull();
        expect(ticksBetween(stock(), 0, 100)).toBeNull();
    });
});

it('買賣方向：買單等價格跌下來、賣單等價格漲上去', () => {
    expect(orderGapText(stock(), 'Buy', 578, 582)).toBe('差 4 檔');
    expect(orderGapText(stock(), 'Buy', 582, 582)).toBe('已到委託價');
    expect(orderGapText(stock(), 'Buy', 582, 580)).toBe('已超過 2 檔');
    expect(orderGapText(stock(), 'Sell', 582, 578)).toBe('差 4 檔');
    expect(orderGapText(stock(), 'Sell', 578, 580)).toBe('已超過 2 檔');
    expect(orderGapText(stock(), 'Buy', 578.3, 582)).toBeNull();
});

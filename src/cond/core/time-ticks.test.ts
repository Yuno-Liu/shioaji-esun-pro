import { describe, expect, it } from 'vitest';
import * as session from '../../lib/conditional/session';
import { roundToTick, stepPrice, tickSizeFor } from '../../lib/utils/ticksize';
import type { ContractBase } from '../../lib/types/contract';
import { ceilTick, floorTick, onTick, stepTicks, stockTickSize } from './ticks';
import { inStockSession, instantOf, isRealDate, minuteOfDay, nextStockClose, stockDayEnd, taipeiDate } from './time';

describe('時間與上游一致', () => {
    it('兩週內每 7 分鐘：當日收盤、是否盤中、台北日期', () => {
        const start = Date.UTC(2026, 11, 20);
        for (let t = start; t < start + 14 * 86_400_000; t += 7 * 60_000) {
            const p = session.taipeiParts(t);
            expect(stockDayEnd(t)).toBe(session.dayEnd(t, 'stock'));
            expect(inStockSession(t)).toBe(session.inSession(t, 'stock'));
            expect(minuteOfDay(t)).toBe(p.h * 60 + p.mi);
            expect(taipeiDate(t)).toBe(`${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`);
        }
    });

    it('下一個交易日收盤跳過週末', () => {
        expect(nextStockClose(instantOf('2026-12-25', 13 * 60 + 30))).toBe(instantOf('2026-12-28', 13 * 60 + 30));
        expect(nextStockClose(instantOf('2026-12-23', 0))).toBe(instantOf('2026-12-24', 13 * 60 + 30));
    });

    it('不存在的日期不接受', () => {
        expect(isRealDate('2026-02-29')).toBe(false);
        expect(isRealDate('2028-02-29')).toBe(true);
        expect(isRealDate('2026-1-1')).toBe(false);
    });
});

describe('升降單位與上游一致', () => {
    const codes = ['2330', '0050', '00679B', '030001', '08999F', '700001', '6488'];
    const contract = (code: string) => ({ security_type: 'STK', exchange: 'TSE', code }) as ContractBase;
    const prices = [0.5, 4.99, 5, 9.99, 10, 23.45, 49.95, 50, 99.9, 100, 163.5, 499.5, 500, 999, 1000, 1085, 2500];

    it.each(codes)('%s', code => {
        for (const p of prices) {
            expect(stockTickSize(code, p)).toBe(tickSizeFor(contract(code), p));
            for (const n of [-7, -1, 1, 7]) expect(stepTicks(code, p, n)).toBe(stepPrice(contract(code), p, n));
            const grid = roundToTick(contract(code), p);
            expect(onTick(code, grid)).toBe(true);
            expect(floorTick(code, grid)).toBe(grid);
            expect(ceilTick(code, grid)).toBe(grid);
        }
    });

    it('買進往下、賣出往上取檔，不會比要求的更差', () => {
        expect(floorTick('2330', 600.5)).toBe(600);
        expect(ceilTick('2330', 590.5)).toBe(591);
        expect(ceilTick('0050', 150.03)).toBe(150.05);
        expect(ceilTick('2330', 499.9)).toBe(500);
    });
});

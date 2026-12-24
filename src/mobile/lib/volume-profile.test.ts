// 分價量表的純計算（lib/volume-profile.ts）：合併價位、標示位置、和當日總量核對
import { describe, expect, it } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';
import { addProfileTick, newVolumeProfile } from './line-flow';
import { averagePrice, checkTotal, MAX_PROFILE_ROWS, profileRows, rowOfPrice, topPrice } from './volume-profile';

const stock = { exchange: 'TSE', code: '2330', security_type: 'STK' } as ContractBase;
const etf = { exchange: 'TSE', code: '00878', security_type: 'STK' } as ContractBase;

function profileOf(prices: Array<[number, number, number?]>) {
    const p = newVolumeProfile();
    prices.forEach(([price, volume, side], i) => addProfileTick(p, 9 * 3600 + 60 + i, price, volume, side ?? 1));
    return p;
}

describe('profileRows', () => {
    it('價位不多：一個價位一列，由高到低，不補沒有成交的價位', () => {
        const { rows, ticksPerRow } = profileRows(profileOf([[100, 1], [102, 2, 2], [100.5, 3, 0]]), stock);
        expect(ticksPerRow).toBe(1);
        expect(rows.map(r => [r.low, r.high, r.total, r.outer, r.inner])).toEqual([[102, 102, 2, 0, 2], [100.5, 100.5, 3, 0, 0], [100, 100, 1, 1, 0]]);
    });

    it('超過 40 個價位：合併相鄰的檔位到 40 列以內，總量、內外盤不變', () => {
        const p = profileOf(Array.from({ length: 121 }, (_, i) => [Number((20 + i * 0.01).toFixed(2)), i + 1, 1 + (i % 2)]));
        const { rows, ticksPerRow } = profileRows(p, etf);
        expect(ticksPerRow).toBe(4);
        expect(rows.length).toBe(31);
        expect(rows.at(-1)).toMatchObject({ low: 20, high: 20.03, total: 1 + 2 + 3 + 4 });
        expect(rows[0]).toMatchObject({ low: 21.2, high: 21.2 });
        expect(rows.reduce((a, r) => a + r.total, 0)).toBe(p.total);
        expect(rows.reduce((a, r) => a + r.outer, 0)).toBe(p.outer);
        expect(rows.reduce((a, r) => a + r.inner, 0)).toBe(p.inner);
    });

    it('跨過級距（10 元上下 0.01／0.05）：以檔數合併，列不重疊', () => {
        const prices: Array<[number, number]> = [];
        for (let i = 0; i < 60; i++) prices.push([Number((9.4 + i * 0.01).toFixed(2)), 1]);
        for (let i = 0; i < 12; i++) prices.push([Number((10 + i * 0.05).toFixed(2)), 1]);
        const { rows, ticksPerRow } = profileRows(profileOf(prices), stock);
        expect(ticksPerRow).toBe(2);
        expect(rows.length).toBe(36);
        expect(rows[0]).toMatchObject({ low: 10.5, high: 10.55, total: 2 });
        for (let i = 1; i < rows.length; i++) expect(rows[i]!.high).toBeLessThan(rows[i - 1]!.low);
    });

    it('有成交的價位離得很遠：只要不超過 40 列就不合併；超過時空的檔位不佔列', () => {
        const few = profileRows(profileOf(Array.from({ length: MAX_PROFILE_ROWS }, (_, i) => [100 + i * 5, 1])), stock);
        expect([few.ticksPerRow, few.rows.length]).toEqual([1, 40]);
        const more = profileRows(profileOf(Array.from({ length: 80 }, (_, i) => [100 + i * 2, 1])), stock);
        expect(more.rows.length).toBeLessThanOrEqual(MAX_PROFILE_ROWS);
        expect(more.rows.every(r => r.total > 0)).toBe(true);
    });

    it('沒有成交：沒有列', () => {
        expect(profileRows(newVolumeProfile(), stock).rows).toEqual([]);
        expect(topPrice(newVolumeProfile())).toBeNull();
        expect(averagePrice(newVolumeProfile())).toBeNull();
    });
});

describe('標示', () => {
    it('價格在哪一列；均價落在兩列之間時取最近的；資料裡沒有的現價不標', () => {
        const { rows } = profileRows(profileOf([[100, 1], [101, 1], [103, 1]]), stock);
        expect(rowOfPrice(rows, 101)).toBe(1);
        expect(rowOfPrice(rows, 102.6)).toBe(-1);
        expect(rowOfPrice(rows, 102.6, true)).toBe(0);
        expect(rowOfPrice(rows, null, true)).toBe(-1);
        expect(rowOfPrice([], 100, true)).toBe(-1);
    });

    it('量最大的價位（一樣多取價格高的）與均價', () => {
        const p = profileOf([[100, 3], [101, 3], [102, 1]]);
        expect(topPrice(p)!.price).toBe(101);
        expect(averagePrice(p)).toBeCloseTo((300 + 303 + 102) / 7, 6);
    });
});

describe('checkTotal', () => {
    const base = { sum: 100, lastSod: 36_000, liveTotal: null, liveSod: -Infinity, liveSure: true, snapshot: null, snapshotSure: true };
    it('相符、少了幾張（取較大的總量）', () => {
        expect(checkTotal({ ...base, liveTotal: 100, liveSod: 36_000 })).toEqual({ kind: 'match' });
        expect(checkTotal({ ...base, snapshot: { total: 130, sod: 36_100 } })).toEqual({ kind: 'short', diff: 30, total: 130 });
        expect(checkTotal({ ...base, liveTotal: 120, liveSod: 36_050, snapshot: { total: 90, sod: 35_000 } })).toEqual({ kind: 'short', diff: 20, total: 120 });
    });
    it('沒有總量、總量比較舊：不能說完整', () => {
        expect(checkTotal(base).kind).toBe('unknown');
        expect(checkTotal({ ...base, snapshot: { total: 0, sod: 36_100 } }).kind).toBe('unknown');
        expect(checkTotal({ ...base, snapshot: { total: 80, sod: 35_000 } }).kind).toBe('unknown');
        expect(checkTotal({ ...base, liveTotal: 80, liveSod: 35_000 }).kind).toBe('unknown');
    });
    it('訂閱中斷過：中斷前的總量相等不算相符，比較多仍然是少了；接回來之後的另一個來源可以證實', () => {
        const old = { ...base, liveTotal: 100, liveSod: 36_000, liveSure: false, snapshotSure: false };
        expect(checkTotal(old).kind).toBe('unknown');
        expect(checkTotal({ ...old, snapshot: { total: 100, sod: 36_000 } }).kind).toBe('unknown');
        expect(checkTotal({ ...old, snapshot: { total: 100, sod: 36_000 }, snapshotSure: true }).kind).toBe('match');
        expect(checkTotal({ ...old, liveSure: true }).kind).toBe('match');
        expect(checkTotal({ ...old, liveTotal: 130 })).toEqual({ kind: 'short', diff: 30, total: 130 });
        expect(checkTotal({ ...old, liveTotal: 90 }).kind).toBe('unknown');
    });
    it('累計量不比最後一筆舊、加總卻比較多：多算了', () => {
        expect(checkTotal({ ...base, liveTotal: 90, liveSod: 36_000 })).toEqual({ kind: 'over', diff: 10, total: 90 });
    });
    it('快照時間在 09:00 以前（可能是昨天的，也可能是收盤後標的凌晨）：剛好相符才採用', () => {
        expect(checkTotal({ ...base, snapshot: { total: 130, sod: 1 } }).kind).toBe('unknown');
        expect(checkTotal({ ...base, snapshot: { total: 100, sod: 1 } }).kind).toBe('match');
        expect(checkTotal({ ...base, snapshot: { total: 130, sod: NaN } }).kind).toBe('unknown');
    });
});

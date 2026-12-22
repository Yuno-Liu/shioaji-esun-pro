// 商品鍵（台股裸代碼、美股 US:CODE）：白名單、正規化、顯示代碼
import { describe, expect, it } from 'vitest';
import { displayCode, isUsKey, isValidProductCode, isValidProductKey, normalizeProductKey, rowKeyOf } from './product-key';

describe('product-key', () => {
    it('rowKeyOf：台股裸代碼、美股 US:CODE', () => {
        expect(rowKeyOf({ code: '2330', region: undefined })).toBe('2330');
        expect(rowKeyOf({ code: 'aapl', region: 'US' })).toBe('US:AAPL');
        expect(rowKeyOf({ code: 'COMP', region: 'US', security_type: 'IND' })).toBe('US:IND:COMP');
    });

    it('isValidProductKey：台股白名單與美股鍵', () => {
        for (const ok of ['2330', 'TXFR1', 'TXO22000L6', 'US:AAPL', 'US:BRK.B', 'US:BF-B', 'US:IND:COMP', `US:IND:A${'B'.repeat(15)}`, `US:A${'B'.repeat(15)}`]) expect(isValidProductKey(ok)).toBe(true);
        for (const bad of ['', 'US:', 'US:aapl', 'US:1ABC', 'US:../x', 'US:AMPX+', 'US:IND:', 'US:IND:comp', 'US:IND:1X', 'US:ETF:SPY', 'US:IND:IND:X', `US:IND:A${'B'.repeat(16)}`, `US:A${'B'.repeat(16)}`, '23 30', '1'.repeat(33)]) expect(isValidProductKey(bad)).toBe(false);
    });

    it('isValidProductCode 只認裸代碼', () => {
        expect(isValidProductCode('2330')).toBe(true);
        expect(isValidProductCode('US:AAPL')).toBe(false);
    });

    it('normalizeProductKey：美股轉大寫、台股原樣、不合法 null', () => {
        expect(normalizeProductKey('US:AAPL')).toBe('US:AAPL');
        expect(normalizeProductKey('us:aapl')).toBe('US:AAPL');
        expect(normalizeProductKey('US:brk.b')).toBe('US:BRK.B');
        expect(normalizeProductKey('2330')).toBe('2330');
        expect(normalizeProductKey('txfr1')).toBe('txfr1');
        // 指數和同代碼個股是兩個鍵
        expect(normalizeProductKey('us:ind:comp')).toBe('US:IND:COMP');
        expect(normalizeProductKey('us:comp')).toBe('US:COMP');
        expect(normalizeProductKey('US:')).toBeNull();
        expect(normalizeProductKey('US:../x')).toBeNull();
        expect(normalizeProductKey(`US:${'A'.repeat(17)}`)).toBeNull();
        expect(normalizeProductKey('<script>')).toBeNull();
    });

    it('displayCode 與 isUsKey', () => {
        expect(displayCode('US:AAPL')).toBe('AAPL');
        expect(displayCode('US:IND:COMP')).toBe('COMP');
        expect(displayCode('2330')).toBe('2330');
        expect(isUsKey('US:AAPL')).toBe(true);
        expect(isUsKey('2330')).toBe(false);
    });
});

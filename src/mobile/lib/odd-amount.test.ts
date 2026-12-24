// 盤中零股用金額算股數：向下取整、含估計手續費、1～999 股
import { expect, it } from 'vitest';
import { DEFAULT_TRADING_COST_SETTINGS } from '../../lib/trading-cost-settings';
import { sharesForAmount } from './odd-amount';

const s = DEFAULT_TRADING_COST_SETTINGS;

it('價金加手續費不超過輸入的金額，再多 1 股就會超過', () => {
    expect(sharesForAmount(10_000, 100, s)).toEqual({ shares: 99, cost: 9900, fee: 14, capped: false });
    expect(sharesForAmount(10_014, 100, s)?.shares).toBe(100);
    for (const [amount, price] of [[5000, 33.35], [12_345, 1085], [777, 9.99], [250_000, 612]] as const) {
        const r = sharesForAmount(amount, price, s)!;
        const fee = (n: number) => Math.max(1, Math.round(Math.round(price * 100) * n * 0.001425 / 100));
        expect(r.cost + r.fee).toBeLessThanOrEqual(amount);
        expect((Math.round(price * 100) * (r.shares + 1)) / 100 + fee(r.shares + 1)).toBeGreaterThan(amount);
    }
});

it('手續費折數照設定（成交即折）', () => {
    expect(sharesForAmount(10_006, 100, { ...s, rebateMode: 'instant', feeDiscount: 0.4 })).toMatchObject({ shares: 100, fee: 6 });
});

it('不夠 1 股是 0；上限 999 股並標示', () => {
    expect(sharesForAmount(100, 100, s)).toMatchObject({ shares: 0, fee: 0 });
    expect(sharesForAmount(1_000_000, 100, s)).toMatchObject({ shares: 999, capped: true });
    expect(sharesForAmount(100_050, 100, s)).toMatchObject({ shares: 999, capped: true });
    expect(sharesForAmount(99_950, 100, s)).toMatchObject({ shares: 998, capped: false });
});

it('沒有金額或價格：不算', () => {
    for (const [amount, price] of [[0, 100], [NaN, 100], [1000, NaN], [1000, 0], [Infinity, 100]] as const) expect(sharesForAmount(amount, price, s)).toBeNull();
});

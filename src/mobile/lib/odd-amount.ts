// src/mobile/lib/odd-amount.ts — 盤中零股「用金額算股數」（純計算，不送單）
//
// 以限價計，向下取整到 1～999 股，價金加上估計的手續費不超過輸入的金額。
// 手續費用交割時收的金額（stockFeeBreakdown 的 charged，月退的折扣是事後才退）。

import { ODD_LOT_MAX_SHARES } from '../../lib/odd-lot';
import { stockFeeBreakdown, type TradingCostSettings } from '../../lib/trading-cost-settings';
import { priceCents } from '../../lib/utils/contract-cost';

export interface OddAmountShares {
    /** 0＝不夠買 1 股 */
    shares: number;
    /** 價金（元） */
    cost: number;
    /** 估計手續費（元） */
    fee: number;
    /** 金額超過 999 股 */
    capped: boolean;
}

export function sharesForAmount(amount: number, price: number, settings: TradingCostSettings): OddAmountShares | null {
    const unit = priceCents(price);
    if (!(amount > 0) || !Number.isFinite(amount) || !(unit > 0)) return null;
    const budget = Math.floor(amount * 100);
    const feeOf = (shares: number) => stockFeeBreakdown(unit * shares, { odd: true }, settings).charged;
    const most = Math.floor(budget / unit);
    let shares = Math.min(ODD_LOT_MAX_SHARES, most);
    while (shares > 0 && unit * shares + feeOf(shares) * 100 > budget) shares--;
    return { shares, cost: (unit * shares) / 100, fee: feeOf(shares), capped: most > ODD_LOT_MAX_SHARES && shares === ODD_LOT_MAX_SHARES };
}

// src/cond/core/pricing.ts — fork：出價與價格護欄（純函式）。

import type { Action, ContractRef, PriceGuard, ReasonCode, ResolvedOrder, SessionInfo } from './model';
import { ceilTick, floorTick, gte, lte, stepTicks } from './ticks';
import { LOT_SHARES } from './quantity';

export interface PriceFacts {
    last: number | null;
    bid1: number | null;
    ask1: number | null;
    trigger: number | null;
    session: SessionInfo;
    /** 13:25 之後：只收限價 ROD */
    auction: boolean;
}

export type Resolved = { ok: true; order: ResolvedOrder } | { ok: false; reason: ReasonCode };

export function resolveOrder(contract: ContractRef, a: Action, quantity: number, f: PriceFacts): Resolved {
    const { limitUp, limitDown } = f.session;
    const { code } = contract;
    const buy = a.side === 'Buy';
    const no = (reason: ReasonCode): Resolved => ({ ok: false, reason });
    const make = (priceType: 'LMT' | 'MKT', price: number, tif: Action['tif']): Resolved => ({
        ok: true,
        order: { contract, side: a.side, lot: a.lot, quantity, cond: a.cond, daytradeShort: a.daytradeShort, priceType, price, tif, ocType: null },
    });

    // 收盤集合競價：進場不改價送出，出場改成限價 ROD
    if (f.auction && a.intent === 'entry' && (a.price.kind === 'market' || a.tif !== 'ROD')) return no('marketClosed');
    const tif = f.auction ? 'ROD' : a.tif;
    const aggressive = buy ? limitUp : limitDown;

    switch (a.price.kind) {
        case 'market':
            if (!f.auction) return make('MKT', 0, tif);
            return aggressive === null ? no('guardExceeded') : make('LMT', aggressive, tif);
        case 'limitUp':
            return limitUp === null ? no('guardExceeded') : make('LMT', limitUp, tif);
        case 'limitDown':
            return limitDown === null ? no('guardExceeded') : make('LMT', limitDown, tif);
        case 'fixed': {
            const p = a.price.price;
            // 比漲跌停更積極時等同停板價；更消極時交易所不收，不替使用者改價
            if (buy ? limitUp !== null && p > limitUp : limitDown !== null && p < limitDown) return make('LMT', aggressive!, tif);
            if (buy ? limitDown !== null && p < limitDown : limitUp !== null && p > limitUp) return no('guardExceeded');
            return make('LMT', p, tif);
        }
        case 'limitOffset': {
            const base = { trigger: f.trigger ?? f.last, last: f.last, bid1: f.bid1, ask1: f.ask1 }[a.price.base];
            if (base === null || base <= 0) return no('guardExceeded');
            const grid = buy ? floorTick(code, base) : ceilTick(code, base);
            let p = stepTicks(code, grid, a.price.ticks);
            if (limitUp !== null) p = Math.min(p, limitUp);
            if (limitDown !== null) p = Math.max(p, limitDown);
            return p > 0 ? make('LMT', p, tif) : no('guardExceeded');
        }
    }
}

/** 進場：使用者設定的範圍與觸發價 ±pct% 取較窄者；出場只看使用者設定 */
export function guardRange(a: Action, trigger: number | null, entryGuardPct: number): PriceGuard {
    if (a.intent !== 'entry' || trigger === null) return a.guard;
    const lo = trigger * (1 - entryGuardPct / 100);
    const hi = trigger * (1 + entryGuardPct / 100);
    return { min: a.guard.min === null ? lo : Math.max(lo, a.guard.min), max: a.guard.max === null ? hi : Math.min(hi, a.guard.max) };
}

const inside = (p: number, g: PriceGuard): boolean => (g.min === null || gte(p, g.min)) && (g.max === null || lte(p, g.max));

/** 目前價一定要在範圍內；相對價位算出來的委託價也要在範圍內 */
export function withinGuard(a: Action, order: ResolvedOrder, last: number | null, guard: PriceGuard): boolean {
    if (guard.min === null && guard.max === null) return true;
    if (last === null || !inside(last, guard)) return false;
    return a.price.kind !== 'limitOffset' || inside(order.price, guard);
}

/** 金額上限用：買進以委託價（市價以漲停）計，賣出以委託價與現價較高者計 */
export function amountOf(order: ResolvedOrder, last: number | null, limitUp: number | null): number | null {
    const unit = order.lot === 'Common' ? LOT_SHARES : 1;
    const ref = order.side === 'Buy'
        ? (order.priceType === 'LMT' ? order.price : limitUp ?? last)
        : Math.max(order.priceType === 'LMT' ? order.price : 0, last ?? 0) || null;
    return ref === null ? null : ref * order.quantity * unit;
}

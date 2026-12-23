// src/cond/client/pin-quotes.ts — fork：引擎監看的商品以 pinQuote() 釘住，頁面關閉或換商品時不退訂。
//
// 訂閱是整個 sidecar 共用的，任何頁面退訂都會讓引擎斷行情；這是三層保護的最後一層（conditional-orders.md §6.2）。
// - 以 leases 回應的 watched 為準。讀不到清單時不會有新的回應，所以已釘住的維持不變。
// - 只有「明確讀到、而且比保留期限新」的清單裡沒有這個商品，才放開。
//
// 建立條件的畫面：按下啟用之前呼叫 pinPlanQuotes(contract)，離開頁面也不會退訂；之後由清單接手。

import { pinQuote } from '../../lib/quote-ownership';
import type { ContractBase } from '../../lib/types/contract';
import type { ContractRef } from '../core/model';
import { getEngineList, subscribeEngineLink } from './engine-link';

/** 剛建立的條件可能還沒出現在引擎的清單 */
export const NEW_PIN_HOLD_MS = 60_000;

const pins = new Map<string, { release: () => void; holdUntil: number }>();
const keyOf = (c: ContractRef) => JSON.stringify([c.securityType, c.exchange, c.targetCode || c.code]);

function pin(c: ContractRef, holdUntil: number): void {
    const old = pins.get(keyOf(c));
    if (old) {
        old.holdUntil = Math.max(old.holdUntil, holdUntil);
        return;
    }
    const contract: ContractBase = { security_type: c.securityType, exchange: c.exchange as ContractBase['exchange'], code: c.code, target_code: c.targetCode };
    const releases = (c.securityType === 'IND' ? ['Quote'] as const : ['Tick', 'BidAsk'] as const).map(type => pinQuote(contract, type));
    pins.set(keyOf(c), { release: () => releases.forEach(r => r()), holdUntil });
}

/** 建立條件前先釘住 */
export function pinPlanQuotes(contract: ContractRef, now = Date.now()): void {
    pin(contract, now + NEW_PIN_HOLD_MS);
}

function sync(): void {
    const list = getEngineList();
    if (!list) return;
    for (const c of list.watched) pin(c, 0);
    const wanted = new Set(list.watched.map(keyOf));
    for (const [key, p] of pins) {
        if (wanted.has(key) || list.requestedAt <= p.holdUntil) continue;
        p.release();
        pins.delete(key);
    }
}

let stop: (() => void) | null = null;
export function startPinQuotes(): void {
    if (stop) return;
    stop = subscribeEngineLink(sync);
    sync();
}

/** 只給測試用 */
export function resetPinQuotesForTest(): void {
    stop?.();
    stop = null;
    pins.clear();
}

// src/cond/core/progress.ts — fork：委託累計狀態的合併（純函式）。
//
// 早到的回報、送單回應、委託清單都以 max／or／聯集合併，任何順序結果相同。

import type { OrderProgress } from './model';

export const emptyProgress = (): OrderProgress => ({
    filled: 0, cancelled: 0, fills: {}, terminal: false, terminalKind: null, reserved: false,
});

const RANK: Readonly<Record<NonNullable<OrderProgress['terminalKind']>, number>> = { filled: 4, cancelled: 3, refusedLater: 2, expired: 1 };

type Fill = OrderProgress['fills'][string];
const fillBefore = (a: Fill, b: Fill): boolean =>
    a.quantity !== b.quantity ? a.quantity > b.quantity : a.at !== b.at ? a.at < b.at : a.price <= b.price;

/** quantity：原委託量；成交加刪單達到全量就視為終結（券商可能還顯示為有效） */
export function mergeProgress(a: OrderProgress, b: Partial<OrderProgress>, quantity: number): OrderProgress {
    const fills = { ...a.fills };
    for (const [k, f] of Object.entries(b.fills ?? {})) {
        const cur = Object.hasOwn(fills, k) ? fills[k] : undefined;
        fills[k] = cur && fillBefore(cur, f) ? cur : f;
    }
    const detailed = Object.values(fills).reduce((s, f) => s + f.quantity, 0);
    const filled = Math.max(a.filled, b.filled ?? 0, detailed);
    const cancelled = Math.max(a.cancelled, b.cancelled ?? 0);
    const kinds = [a.terminalKind, b.terminalKind ?? null, filled >= quantity ? 'filled' as const : null,
        cancelled > 0 && filled + cancelled >= quantity ? 'cancelled' as const : null]
        .filter(k => k !== null).sort((x, y) => RANK[y] - RANK[x]);
    return {
        filled,
        cancelled,
        fills,
        terminal: a.terminal || !!b.terminal || kinds.length > 0,
        terminalKind: kinds[0] ?? null,
        reserved: a.reserved || !!b.reserved,
    };
}

export const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// src/cond/core/quantity.ts — fork：保留帳與可賣量（純函式）。規則見 docs/fork/conditional-orders.md §7.5。
//
// 一律以股計。可送量 = 庫存快照 − 引擎保留 − 其他來源的在途同方向委託（含快照可能還沒反映的成交）。

import type { ClosableQuote, EngineState, Lot, OrderRow, PositionKey, PositionSnapshot, ReservationEntry, SendIntent } from './model';
import { FILL_REFLECT_MS } from './model';
import { own } from './reducer';
import { positionId, type Runtime } from './runtime';
import { instantOf, ORDERS_OVER, taipeiDate } from './time';

export const LOT_SHARES = 1000;
export const unitOf = (lot: Lot): number => (lot === 'Common' ? LOT_SHARES : 1);

/** 快照的開始查詢時間晚於成交到達時間加 1 秒，才算已反映 */
export const reflects = (snap: PositionSnapshot | undefined, arrivedAt: number): boolean =>
    !!snap && snap.queryStartedAt > arrivedAt + FILL_REFLECT_MS;

/** 由 intent 目前的狀態算出保留帳的一列；進場單沒有保留 */
export function reservationOf(intent: SendIntent, prev: ReservationEntry | undefined, now: number): ReservationEntry | null {
    if (intent.intent !== 'exit') return null;
    const unit = unitOf(intent.order.lot);
    const base: ReservationEntry = prev ?? {
        intentKey: intent.key, position: intent.position, requested: intent.order.quantity * unit,
        matched: false, listRemaining: null, fills: [], released: false,
    };
    if (['refused', 'notSent', 'closedNotSent', 'shadow'].includes(intent.dispatch)) return { ...base, released: true };
    if (intent.dispatch !== 'accepted') return base;
    const { filled, cancelled, terminal } = intent.progress;
    // 終結時沒有交代的數量可能是晚到的成交：先當成剛成交，等之後的庫存快照來證明
    const gone = (terminal ? Math.max(filled, intent.order.quantity - cancelled) : filled) * unit;
    const known = base.fills.reduce((s, f) => s + f.quantity, 0);
    const fills = gone > known ? [...base.fills, { key: `${intent.key}@${gone}`, quantity: gone - known, arrivedAt: now }] : base.fills;
    return {
        ...base,
        matched: true,
        listRemaining: terminal ? 0 : Math.max(0, base.requested - gone - cancelled * unit),
        fills,
        // 先前判定沒有送出而釋放的，找到委託後重新佔用
        released: !!prev?.matched && prev.released && gone <= known,
    };
}

/** 這一列目前佔用的股數 */
export function occupied(entry: ReservationEntry, intent: SendIntent | undefined, snap: PositionSnapshot | undefined): number {
    if (entry.released) return 0;
    // 整股委託當天 14:30 後不可能還在場上；之後查的庫存已包含它的全部結果
    if (intent && snap && snap.queryStartedAt > instantOf(taipeiDate(intent.preparedAt), ORDERS_OVER)) return 0;
    const unreflected = entry.fills.filter(f => !reflects(snap, f.arrivedAt)).reduce((s, f) => s + f.quantity, 0);
    return (entry.listRemaining ?? entry.requested) + unreflected;
}

/** 已終結且全部成交都已反映，可以永久釋放 */
export const canRelease = (entry: ReservationEntry, intent: SendIntent | undefined, snap: PositionSnapshot | undefined): boolean =>
    !entry.released && intent?.dispatch === 'accepted' && intent.progress.terminal && occupied(entry, intent, snap) === 0;

export const rowRemaining = (r: OrderRow): number => (r.terminal ? 0 : Math.max(0, r.quantity - r.filled - r.cancelled));

export const rowIds = (r: OrderRow): string[] => [
    ...(r.ref.tradeId ? [`t:${r.ref.tradeId}`] : []),
    ...(r.ref.seqno ? [`s:${r.ref.orderDate}:${r.ref.seqno}`] : []),
    ...(r.ref.ordno ? [`o:${r.ref.orderDate}:${r.ref.ordno}`] : []),
];

/** 這一列是不是引擎自己已對上的委託 */
export function ownRow(engine: EngineState, r: OrderRow): boolean {
    return Object.values(engine.intents).some(i => {
        if (i.dispatch !== 'accepted' || !i.ref || i.position.accountKey !== r.accountKey || i.order.contract.code !== r.code) return false;
        if (i.tag !== null && r.tag !== null) return i.tag === r.tag;
        return sameRef(i.ref, r.ref);
    });
}

type Ref = OrderRow['ref'];
export function sameRef(a: Ref, b: Ref): boolean {
    if (a.tradeId && b.tradeId && a.instanceId && a.instanceId === b.instanceId) return a.tradeId === b.tradeId;
    if (a.orderDate !== b.orderDate) return false;
    if (a.ordno && b.ordno) return a.ordno === b.ordno;
    return !!a.seqno && a.seqno === b.seqno;
}

/** 啟動後第一次讀到清單時已有其他來源的成交，而庫存快照可能更舊：可賣量不可信 */
export const snapshotUnsure = (rt: Runtime, p: PositionKey): boolean => rt.otherFills.some(f =>
    f.unsure && f.accountKey === p.accountKey && f.code === p.code && f.side === p.exitSide && !reflects(own(rt.positions, positionId(p)), f.arrivedAt));

export function closableOf(engine: EngineState, rt: Runtime, position: PositionKey): ClosableQuote {
    const id = positionId(position);
    const snap = own(rt.positions, id);
    const engineReserved = Object.values(engine.reservations)
        .filter(r => positionId(r.position) === id)
        .reduce((s, r) => s + occupied(r, own(engine.intents, r.intentKey), snap), 0);
    const same = (x: { accountKey: string; code: string; side: string }) =>
        x.accountKey === position.accountKey && x.code === position.code && x.side === position.exitSide;
    const working = (rt.orders?.rows ?? []).filter(r => same(r) && !ownRow(engine, r)).reduce((s, r) => s + rowRemaining(r) * unitOf(r.lot), 0);
    const pending = rt.otherFills.filter(f => same(f) && !reflects(snap, f.arrivedAt)).reduce((s, f) => s + f.quantity, 0);
    const otherWorking = working + pending;
    const held = snap ? snap.quantity : null;
    const available = held === null ? null : Math.max(0, held - engineReserved - otherWorking);
    return { position, held, otherWorking, engineReserved, available, oddShares: held === null ? 0 : held % LOT_SHARES };
}

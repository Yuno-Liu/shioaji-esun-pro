// src/cond/server/order-map.ts — fork：永豐委託、回報與下單回應轉成核心的型別。
//
// 結果分類一律呼叫 order-outcome.ts、order-refusal.ts、order-status-label.ts，不在這裡另寫規則。

import { classifyHttpOrderError } from '../../lib/order-outcome';
import { isOrderRefused, isRefusalReport, isResultUnknown } from '../../lib/order-refusal';
import { normalizeOrderEvent } from '../../lib/order-report';
import { hasOrderNo, unbookedKind } from '../../lib/order-status-label';
import type { Trade } from '../../lib/types/order';
import type { StockPosition } from '../../lib/types/portfolio';
import type {
    CreditCond, DispatchOutcome, Env, Lot, OrderRef, OrderReport, OrderRow, PositionKey, PositionSnapshot, SendIntent,
} from '../core/model';
import { condAccountKey } from '../client/account-key';
import { taipei } from './clock';
import { contractBody } from './sidecar-client';
import type { HttpReply } from './http-request';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? v as Rec : {});
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** order.account 是永豐要的完整帳戶，只在送出當下從記憶體取得 */
export function placeBody(intent: SendIntent, account: unknown): { contract: unknown; stock_order: unknown } {
    const o = intent.order;
    return {
        contract: contractBody(o.contract),
        stock_order: {
            action: o.side,
            price: o.priceType === 'MKT' ? 0 : o.price,
            quantity: o.quantity,
            price_type: o.priceType,
            order_type: o.tif,
            order_lot: o.lot,
            order_cond: o.cond,
            ...(o.daytradeShort ? { daytrade_short: true } : {}),
            ...(intent.tag ? { custom_field: intent.tag } : {}),
            account,
        },
    };
}

function orderRef(order: { id?: string; seqno?: string; ordno?: string } | undefined, instanceId: string | null, date: string): OrderRef {
    return {
        broker: 'sinopac',
        tradeId: text(order?.id),
        instanceId,
        seqno: text(order?.seqno),
        ordno: hasOrderNo(order?.ordno, order?.id) ? text(order?.ordno) : null,
        orderDate: date,
    };
}

/** HTTP 錯誤的訊息與代碼，與 src/lib/api.ts 的 throwApiError 取法相同 */
function errorParts(reply: HttpReply): { code: string | undefined; reason: string; classified: string } {
    let data: Rec = {};
    try { data = rec(JSON.parse(reply.body)); } catch { /* 沒有 JSON 就沒有原因 */ }
    const reason = (text(data.message) ?? text(data.details) ?? '');
    const code = text(rec(data.details).error_code) ?? undefined;
    const details = data.details && typeof data.details !== 'string' ? ` ${JSON.stringify(data.details)}` : '';
    return { code, reason, classified: reason ? `${reason}${details}`.trim() : '' };
}

export function httpFailure(reply: HttpReply): { status: 'refused' | 'notSent' | 'unknown'; code: string; message: string } {
    const { code, reason, classified } = errorParts(reply);
    const kind = classifyHttpOrderError(reply.status, code, classified);
    return {
        status: kind === 'unknown' ? 'unknown' : kind === 'not-sent' ? 'notSent' : 'refused',
        code: code ?? `HTTP${reply.status}`,
        message: reason,
    };
}

export function placeOutcome(reply: HttpReply, instanceId: string, now: number): DispatchOutcome {
    if (reply.status < 200 || reply.status > 299) return { ...httpFailure(reply), ref: null };
    let trade: Trade;
    try { trade = JSON.parse(reply.body) as Trade; } catch { return { status: 'unknown', code: 'UNREADABLE', message: '', ref: null }; }
    const ref = orderRef(trade?.order, instanceId, taipei(now).date);
    const code = String(trade?.status?.status_code ?? '') || (trade?.status?.status ?? 'NO_STATUS');
    const message = trade?.status?.msg ?? '';
    const known = ref.tradeId ? ref : null;
    if (!trade?.status?.status || isResultUnknown(trade, true)) return { status: 'unknown', code, message, ref: known };
    if (isOrderRefused(trade)) return { status: 'refused', code, message, ref: known };
    const unbooked = unbookedKind(trade);
    // 沒有委託編號就無法追蹤；不是預約單的 PendingSubmit 可能已被風控擋下
    if (!ref.tradeId || unbooked === 'unconfirmed') return { status: 'unknown', code, message, ref: known };
    return { status: 'accepted', ref, reserved: unbooked === 'reserved', instanceId };
}

const LOTS: Record<string, Lot> = { Common: 'Common', IntradayOdd: 'IntradayOdd' };

export interface MappedRows { rows: OrderRow[]; refused: OrderReport[] }

/**
 * 委託清單。OrderRow 沒有「被拒」的欄位，所以被拒的列另外產生 refused 回報，
 * 讓核心知道這筆是被拒，而不是到期或刪除。
 */
export function mapTrades(trades: Trade[], ownerKey: string, instanceId: string, now: number): MappedRows {
    const rows: OrderRow[] = [];
    const refused: OrderReport[] = [];
    for (const t of trades) {
        if (!t?.order || !t.status || !t.contract?.code) continue;
        const o = t.order;
        const s = t.status;
        const placedAt = typeof s.order_ts === 'number' && s.order_ts > 0 ? Math.round(s.order_ts * 1000) : null;
        const ref = orderRef(o, instanceId, taipei(placedAt ?? now).date);
        if (!ref.tradeId) continue;
        const tag = text(o.custom_field);
        const lot = LOTS[o.order_lot || 'Common'];
        // 定盤、鉅額、盤後零股不是引擎會送的類型，但仍會佔用庫存：以整股列出，數量單位相同
        const quantity = Number(o.quantity) || 0;
        const isRefused = isOrderRefused(t);
        rows.push({
            ref, accountKey: ownerKey, tag, code: t.contract.code, side: o.action, lot: lot ?? 'Common',
            price: s.modified_price > 0 ? s.modified_price : Number(o.price) || 0,
            quantity: lot || o.order_lot !== 'Odd' ? quantity : Math.ceil(quantity / 1000),
            filled: Number(s.deal_quantity) || 0,
            cancelled: Number(s.cancel_quantity) || 0,
            terminal: s.status === 'Filled' || s.status === 'Cancelled' || isRefused,
            placedAt,
        });
        if (isRefused && tag) {
            refused.push({ eventId: `list:${instanceId}:${ref.tradeId}`, instanceId, accountKey: ownerKey, kind: 'refused', tag, ref, fill: null });
        }
    }
    return { rows, refused };
}

/** 即時回報；與引擎無關或看不懂的回 null */
export function mapOrderEvent(raw: string, instanceId: string, now: number): OrderReport | null {
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return null; }
    const report = normalizeOrderEvent(payload);
    if (!report || report.market !== 'stock') return null;
    const data = rec(rec(payload).data);
    const body = rec(report.kind === 'order' ? data.StockOrder : data.StockDeal);
    const order = rec(body.order);
    const account = report.kind === 'order' ? rec(order.account) : body;
    const brokerId = text(account.broker_id);
    const accountId = text(account.account_id);
    if (!brokerId || !accountId) return null;
    const ordno = hasOrderNo(report.ordno) ? report.ordno : '';
    const at = report.ts ? Math.round(report.ts * 1000) : now;
    const base = {
        eventId: report.eventId || null,
        instanceId,
        accountKey: condAccountKey({ account_type: 'S', broker_id: brokerId, account_id: accountId }),
        tag: text(report.kind === 'order' ? order.custom_field : body.custom_field),
        ref: orderRef({ id: report.kind === 'order' ? report.id : report.tradeId, seqno: report.seqno, ordno }, instanceId, taipei(at).date),
    };
    if (report.kind === 'deal') {
        const seq = body.exchange_seq;
        const exchangeSeq = typeof seq === 'number' ? String(seq) : text(seq);
        if (!exchangeSeq || !(report.quantity > 0)) return null;
        return { ...base, kind: 'deal', fill: { exchangeSeq, quantity: report.quantity, price: report.price, at } };
    }
    if (isRefusalReport(report)) return { ...base, kind: 'refused', fill: null };
    if (report.failed) return null;
    if (report.opType === 'New') return { ...base, kind: 'order', fill: null };
    return report.opType === 'Cancel' ? { ...base, kind: 'cancel', fill: null } : null;
}

/** 成交回報的商品與買賣；OrderReport 沒有這兩個欄位 */
export function dealOf(raw: string): { code: string; side: string } | null {
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return null; }
    const deal = rec(rec(rec(payload).data).StockDeal);
    const code = text(deal.code);
    const side = text(deal.action);
    return code && side ? { code, side } : null;
}

const CONDS: Record<string, CreditCond> = { Cash: 'Cash', MarginTrading: 'MarginTrading', ShortSelling: 'ShortSelling' };

/**
 * 庫存快照。清單裡沒有的部位代表 0 股，但核心只看得到有列出的，
 * 所以對 interested（條件單與保留帳用到的部位）補上數量 0 的列。
 * 有任何一列看不懂的商品整檔不列出，視為讀不到：補 0 會讓停損當成沒有庫存而結束。
 */
export function mapPositions(
    rows: StockPosition[], ownerKey: string, env: Env, interested: PositionKey[], queryStartedAt: number, receivedAt: number,
): { snapshots: PositionSnapshot[]; unreadable: string[] } {
    const unreadable = new Set<string>();
    let nameless = false;
    const out = new Map<string, PositionSnapshot>();
    const add = (position: PositionKey, quantity: number, cost: number | null) => {
        const key = `${position.code}|${position.cond}|${position.exitSide}`;
        const before = out.get(key);
        out.set(key, { position, quantity: (before?.quantity ?? 0) + quantity, cost: before ? before.cost : cost, queryStartedAt, receivedAt });
    };
    for (const row of rows) {
        const cond = CONDS[row.cond || 'Cash'];
        if (!row.code) { nameless = true; continue; }
        // 不認得的信用條件不猜
        if (!cond || (row.direction !== 'Buy' && row.direction !== 'Sell') || !Number.isInteger(row.quantity) || row.quantity < 0) { unreadable.add(row.code); continue; }
        add({ env, accountKey: ownerKey, code: row.code, cond, exitSide: row.direction === 'Buy' ? 'Sell' : 'Buy' },
            row.quantity, Number.isFinite(row.price) ? row.price : null);
    }
    // 連商品代碼都沒有的列可能是任何一檔，全部不補 0
    if (!nameless) for (const position of interested) if (position.accountKey === ownerKey && position.env === env) add(position, 0, null);
    return { snapshots: [...out.values()].filter(s => !unreadable.has(s.position.code)), unreadable: [...unreadable, ...(nameless ? ['?'] : [])] };
}

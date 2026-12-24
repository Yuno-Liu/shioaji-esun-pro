// src/lib/close-guard.ts — a position is reversed once (#722). A 反手 is an
// Auto order: sent on top of a close that is still out, it opens the other
// side. Shared by 持倉 平／反, 批次平倉 and (tracking only) 閃電 平倉:
// - `lockClose`: from the confirmation until its order is answered (10 s at
//   most), another one of the same account + product is not sent, in any window;
// - `trackClose`: a close sent is remembered until the positions show it, at
//   most 2 minutes. Only 反手 waits for it (`reverseBlock`). A 平倉 is never
//   refused or made smaller here: the broker refuses closing more than is open.
// Nothing is stored; windows tell each other over a BroadcastChannel.

import type { Account } from './types/portfolio';
import type { Action } from './types/order';
import { SHARES_PER_LOT } from './odd-lot';
import { isOrderRefused } from './order-refusal';
import { secretMoney } from './privacy';
import { creditExitLabel, type CreditExitCond } from './stock-exit-cond';
import { fmtStockLots } from './utils/format';
import { notify } from './trade';
import { getApiBase } from './runtime';
import { knownServerInfo } from './server-info-store';

type AccountRef = Pick<Account, 'account_type' | 'broker_id' | 'account_id'>;

const keyOf = (a: AccountRef, code: string) => `${a.account_type}:${a.broker_id}:${a.account_id}:${code}`;

export const CLOSE_BUSY = '這個商品前一次平倉或反手還在送出（可能在其他視窗）；等它有回應後再按，最多約 10 秒';
/** A desktop send without an answer has no time limit of its own: the lock has. */
const LOCK_MS = 10_000;

// ---- the press ----

const localHeld = new Map<string, object>();
/** Takes the product's lock right before sending; the result gives it back.
 * `null`: another 平／反／批次平倉 of it is being sent, here or in another
 * window. A window that closes gives its locks back. */
export async function lockClose(a: AccountRef, code: string): Promise<(() => void) | null> {
    const key = keyOf(a, code);
    if (localHeld.has(key)) return null;
    const mine = {};
    localHeld.set(key, mine);
    const drop = () => { if (localHeld.get(key) === mine) localHeld.delete(key); };
    const held = (free?: () => void) => {
        const release = () => { clearTimeout(timer); drop(); free?.(); };
        const timer = setTimeout(release, LOCK_MS);
        return release;
    };
    const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    if (!locks?.request) return held();
    return new Promise(resolve => {
        locks.request(`sj-position-close:${key}`, { ifAvailable: true }, lock => {
            if (!lock) { drop(); resolve(null); return undefined; }
            return new Promise<void>(free => resolve(held(free)));
        // no lock service answer: this window's own lock still holds, a close is not stopped
        }).catch(() => resolve(held()));
    });
}

// ---- closes that are out ----

const TRACK_MS = 120_000;
interface OutClose { key: string; until: number; env?: string | null; /** 融資／融券; absent: cash */ cond?: string; /** when the positions had its fills */ done?: number }
/** id → a close and until when it counts at most */
const out = new Map<string, OutClose>();
/** Server and mode; a close of the other mode does not count in this one. */
const envNow = () => {
    const simulation = knownServerInfo()?.simulation;
    return typeof simulation === 'boolean' ? `${getApiBase()}|${simulation}` : null;
};
const sameEnv = (c: OutClose) => { const now = envNow(); return !c.env || !now || c.env === now; };
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('sj-closes-out') : null;
channel?.addEventListener('message', ({ data }: MessageEvent<{ ask?: true; id?: string; close?: OutClose | null }>) => {
    // a window just opened: tell it what is out
    if (data?.ask) { for (const [id, close] of out) channel.postMessage({ id, close }); return; }
    if (typeof data?.id !== 'string') return;
    if (data.close) out.set(data.id, data.close); else out.delete(data.id);
});
channel?.postMessage({ ask: true });
import.meta.hot?.dispose(() => channel?.close());
function mark(id: string, close: OutClose | null) {
    if (close) out.set(id, close); else out.delete(id);
    try { channel?.postMessage({ id, close }); } catch { /* a closed channel cannot fail an order */ }
}

/** 融資 and 融券 are positions of their own; no condition is cash. Futures have none. */
const condOf = (a: AccountRef, cond?: string | null) => (a.account_type === 'S' && cond ? cond : 'Cash');
/** Without `cond`: of every condition. */
const closesOf = (a: AccountRef, code: string, cond?: string) => {
    for (const [id, c] of out) if (c.until <= Date.now()) out.delete(id);
    return [...out].filter(([, c]) => c.key === keyOf(a, code) && sameEnv(c) && (!cond || condOf(a, c.cond) === cond));
};
/** A 平倉 or 反手 of this product (and condition, cash by default) is out: not
 * answered, still open, of unknown result, or filled and not in the positions yet. */
export const closeIsOut = (a: AccountRef, code: string, cond?: string): boolean => closesOf(a, code, condOf(a, cond)).some(([, c]) => !c.done);

/** One order of a close; `units`: shares or contracts, `per`: of one lot. */
export interface CloseLeg { orderId: string; units: number; per: number }
/** The orders `placeStockExitByShares` makes of `shares`: whole lots, then odd shares. */
export function stockLegs(shares: number, trades: readonly { order: { id: string } }[]): CloseLeg[] {
    const odd = shares % SHARES_PER_LOT;
    return [{ units: shares - odd, per: SHARES_PER_LOT }, { units: odd, per: 1 }].filter(l => l.units > 0)
        .flatMap((l, i) => (trades[i]?.order?.id ? [{ ...l, orderId: trades[i]!.order.id }] : []));
}

/** The shares of a split close that have no order to follow. `none`: not sent or
 * refused at once, nothing of it stands; `unknown`: it may have filled. */
export interface CloseRest { units: number; how: 'unknown' | 'none' }
/** What the error of `placeStockExitByShares` says about the odd shares, once
 * its whole lots were answered (`trades`); undefined when they were not. */
export function stockRest(shares: number, trades: readonly unknown[], error: unknown): CloseRest | undefined {
    const units = shares % SHARES_PER_LOT;
    if (trades.length !== 1 || !units || shares < SHARES_PER_LOT) return undefined;
    // the send's own error is the cause; without one it stopped before the send
    const sent = error instanceof Error && 'cause' in error ? error.cause as { mutationNotStarted?: boolean } | null | undefined : { mutationNotStarted: error instanceof Error };
    return { units, how: sent?.mutationNotStarted ? 'none' : 'unknown' };
}

export interface TrackedClose {
    /** right before the order goes out */
    sending: () => void;
    /** its orders once answered; null: nothing was sent; undefined: not known.
     * `rest`: the part of a split close that has no order among `legs` */
    sent: (legs: readonly CloseLeg[] | null | undefined, rest?: CloseRest) => void;
}

/** Follows one 平倉／反手 for `units` shares or contracts, and says so when it
 * is refused after it was accepted (futures 99Q1: more than can be closed).
 * `orderCond`: 融資賣出 or 融券買進, compared with that position only; absent: cash.
 * Never fails: what goes wrong here must not stop a close. */
export function trackClose(account: AccountRef, code: string, action: Action, units: number, word: '平倉' | '反手', orderCond?: string): TrackedClose {
    const safe = <A extends unknown[]>(fn: (...x: A) => void) => (...x: A) => { try { fn(...x); } catch { /* the close goes on */ } };
    try {
        const t = follow(account, code, action, units, word, condOf(account, orderCond));
        return { sending: safe(t.sending), sent: safe(t.sent) };
    } catch { return { sending: () => undefined, sent: () => undefined }; }
}
function follow(account: AccountRef, code: string, action: Action, units: number, word: '平倉' | '反手', cond: string): TrackedClose {
    /** 融資平倉／融券平倉: cash of the same stock may be held too */
    const name = `${creditExitLabel(cond === 'Cash' ? undefined : cond as CreditExitCond)}${word}`;
    const id = `${Date.now()}-${Math.random()}`;
    const record = (r: Pick<OutClose, 'until' | 'done'>): OutClose => ({ key: keyOf(account, code), env: envNow(), ...(cond === 'Cash' ? {} : { cond }), ...r });
    // running already in the App: there long before the order goes out
    let store: typeof import('./trading-state') | null = null;
    let engine: typeof import('./trigger-engine') | null = null;
    const loaded = import('./trading-state').then(s => { store = s; }).catch(() => undefined);
    void import('./trigger-engine').then(e => { engine = e; }).catch(() => undefined);
    const state = () => store!.getTradingState();
    const rows = () => state().positions.filter(p => p.account && keyOf(p.account, p.code) === keyOf(account, code)
        && condOf(account, 'cond' in p ? p.cond : undefined) === cond);
    /** 待對帳, or shares that may be gone already: the quantity proves nothing */
    const unsure = () => rows().some(p => p.reconcileReason || p.doubtful);
    /** held in the direction this order takes away from */
    const held = () => rows()
        .reduce((n, p) => n + (p.direction === action ? -p.quantity : p.quantity), 0);
    let at = 0;
    let before = 0;
    let shown = 0;
    let on = false;
    let off: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait: ReturnType<typeof setTimeout> | undefined;
    let waited = false;
    let legs: readonly CloseLeg[] | null = null;
    let left: CloseRest | undefined;
    const told = new Set<string>();
    const rowOf = (leg: CloseLeg) => state().trades.find(t => t.order.id === leg.orderId);
    const refused = (leg: CloseLeg) => { const t = rowOf(leg); return !!t && isOrderRefused(t) && !(t.status.deal_quantity > 0); };
    const filled = (leg: CloseLeg) => (rowOf(leg)?.status.deal_quantity ?? 0) * leg.per;
    const fills = () => (legs ?? []).reduce((n, l) => n + filled(l), 0);
    /** nothing more can fill: a Cancelled row can come before its last deals */
    const final = (leg: CloseLeg) => {
        const s = rowOf(leg)?.status;
        return refused(leg) || (!!s && ['Filled', 'Cancelled'].includes(s.status) && s.deal_quantity + s.cancel_quantity === leg.units / leg.per);
    };
    const end = () => {
        const done = !!store && fills() > 0;
        on = false; off?.(); off = null; clearTimeout(timer); clearTimeout(wait);
        mark(id, done ? record({ done: Date.now(), until: Date.now() + TRACK_MS }) : null);
    };
    const qty = (n: number) => secretMoney(account.account_type === 'S' ? fmtStockLots(n) : `${n} 口`);
    /** The positions still show `lots`, and nothing else can have closed them. */
    const stillHeld = (lots: number) => held() >= lots && !unsure() && !!engine
        && !closesOf(account, code, cond).some(([other, c]) => other !== id && (!c.done || c.done >= at))
        // stop exits sell cash (or futures), never 融資 or 融券
        && !(cond === 'Cash' && engine.getExits().some(e => keyOf(e.account, e.orderCode) === keyOf(account, code) && e.action === action
            // its fill may be a moment ahead of the positions
            && (engine!.holdsLots(e) || (e.filled > 0 && e.at >= at - 10_000))));
    const tell = () => {
        const now = legs!.filter(l => refused(l) && !told.has(l.orderId));
        if (!now.length) return;
        const all = legs!.every(refused);
        // the other part of a stock close may be refused too: one notice for both
        if (!all && !waited && legs!.some(l => !final(l))) {
            wait ??= setTimeout(() => { waited = true; if (on) look(); }, 3_000);
            return;
        }
        const whole = all && !told.size && left?.how !== 'unknown';
        now.forEach(l => told.add(l.orderId));
        const part = now.reduce((n, l) => n + l.units, 0);
        const why = [...new Set(now.map(l => { const s = rowOf(l)!.status; return s.msg?.trim() || `代碼 ${s.status_code}`; }))].join('；');
        const still = stillHeld(whole ? (word === '反手' ? units / 2 : units) : part);
        const title = whole ? (still ? `${name}失敗，部位還在 ${code}` : `${name}沒有成立 ${code}`) : `${name}有一部分失敗 ${code}`;
        // the shares that were not sent were not refused for this reason
        const unsent = left?.how === 'none' ? `另外 ${qty(left.units)} 沒有送成。` : '';
        const what = whole && !unsent ? `這筆${name}${still ? '單' : ''}沒有成立：${why}。` : `${qty(part)} 沒有成立：${why}。${unsent}`;
        const rest = units - part;
        const other = left?.how === 'unknown' ? `另外 ${qty(left.units)} 結果不明，請看委託與成交回報。`
            : whole || all ? '' : `另外 ${qty(rest)} ${fills() >= rest ? '已成交' : '請看委託與成交回報'}。`;
        notify({ kind: 'err', title, body: still
            ? `${what}${whole ? '完全沒有成交，部位還在；' : `這部分還沒平掉。${other}`}請核對持倉後再處理`
            : `${what}${unsure() ? '持倉資料還在核對，' : '可能已由前一筆平倉處理，'}${other}請核對持倉` });
    };
    const look = () => {
        // closed, then opened again, must not look like a fill that is missing
        shown = Math.max(shown, before - held());
        if (!legs) return;
        tell();
        // a part of unknown result may still fill: counts until the time is up
        if (left?.how !== 'unknown' && legs.every(final) && shown >= fills()) end();
    };
    return {
        sending: () => {
            if (on) return; // the second order of a split stock close
            on = true;
            at = Date.now();
            mark(id, record({ until: at + TRACK_MS }));
            timer = setTimeout(end, TRACK_MS);
            const watch = () => {
                if (!on || !store) return;
                before = held();
                off = store.subscribeTradingState(look);
                look();
            };
            if (store) watch(); else void loaded.then(watch).catch(() => undefined);
        },
        sent: (answered, rest) => {
            if (answered === null) { end(); return; }
            if (!on || !answered?.length) return; // not known: counts until the time is up
            legs = answered;
            left = rest;
            if (off) look();
        },
    };
}

/** For a 反手 with `action`: a check to run right before it is sent. It says why
 * the reverse must wait (an earlier close, or a stop／take exit of this
 * session that is out), or null. */
export async function reverseBlock(account: AccountRef, code: string, action: Action): Promise<() => string | null> {
    const [{ getExits, holdsLots }, { currentProtectionEnv }] = await Promise.all([import('./trigger-engine'), import('./protection-env')]);
    return () => {
        if (closesOf(account, code).some(([, c]) => !c.done)) return '前一筆平倉或反手還沒有結果，或還沒反映到持倉，現在反手可能多送。請核對委託與持倉；最多約 2 分鐘後可以再按';
        const env = currentProtectionEnv();
        const exit = getExits().find(e => (!env || e.env === env) && keyOf(e.account, e.orderCode) === keyOf(account, code) && e.action === action && holdsLots(e));
        if (!exit) return null;
        return `停損停利的出場單已經送出，現在反手可能多送。${exit.status === 'unknown' ? '它的結果不明，請到條件單面板核對後按「我已核對」' : '等它有結果，或先刪除那張委託再反手'}`;
    };
}

/** Test hook. */
export function resetClosesOut() { out.clear(); localHeld.clear(); }

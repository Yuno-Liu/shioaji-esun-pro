// src/mobile/lib/price-alert-rules.ts — 到價提醒的判斷與文字（純函式）
//
// 只看現在這個交易時段的真實成交：前一個交易日的價、開盤前的試撮一律不判。
// 「離開期間曾到價」看當日最高、最低，只有上次檢查之後才出現的新高、新低才算（同一天更早的高低點不算）。

import { lastDayTo1330, taipeiInstant, taipeiParts } from '../../lib/conditional/session';
import { marketTime } from '../../lib/display-book';
import { lastOpen as commonLastOpen, limitsCurrent, nextOpen as commonNextOpen, quoteReference } from '../../lib/limit-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot, SseTick } from '../../lib/types/market';
import type { AlertNotice } from './price-alert-link';
import { roundToTick } from '../../lib/utils/ticksize';
import { hasNight as stockFutureNight, inSession as stockFutureOpen, lastSession, nextStart } from './deriv-sessions';
import { formatNumber, formatQuotePrice } from './num-format';
import { alertableType, MAX_PCT, MIN_PCT, validPct, type AlertDraft, type PriceAlert, type SeenDay } from './price-alerts';

/** 開盤前半小時內的快照可能是試撮價 */
const TRIAL_MS = 30 * 60_000;
/** 任一個週三 23:59（台北）：最近一次開盤在下午，就是有夜盤的商品 */
const WEDNESDAY_NIGHT = Date.UTC(2026, 11, 23, 15, 59);

// lib/limit-state 把股票期貨都當成沒有夜盤；台積電、聯電、元大台灣50 等有夜盤的另外看
const lastOpen = (c: ContractInfo, now: number): number => (stockFutureNight(c) ? lastSession(c, now).start : commonLastOpen(c, now));
const nextOpen = (c: ContractInfo, now: number): number => (stockFutureNight(c) ? nextStart(c, now) : commonNextOpen(c, now));

export const hasNight = (c: ContractInfo): boolean => taipeiParts(lastOpen(c, WEDNESDAY_NIGHT)).h >= 15;

const dayOf = (ms: number) => { const p = taipeiParts(ms); return `${p.y}/${p.mo}/${p.d}`; };

/** at 的成交算不算「今天」的：最近一次開盤之後；沒有夜盤的商品還要是同一天（隔天開盤前，昨天的價不判） */
export function tradeIsToday(c: ContractInfo, at: number, now: number): boolean {
    return at >= lastOpen(c, now) && (hasNight(c) || dayOf(at) === dayOf(now));
}
export const snapshotIsToday = (c: ContractInfo, at: number, now: number): boolean => tradeIsToday(c, at, now) && nextOpen(c, at) - at > TRIAL_MS;

/** 開盤前半小時內的快照：可能是試撮價，不當現價 */
export const trialSnapshot = (c: ContractInfo, s: Pick<Snapshot, 'datetime'>): boolean => { const at = marketTime(s.datetime); return nextOpen(c, at) - at <= TRIAL_MS; };

/** 交易時間內（國定假日不知道，照平日算）：股票到 13:30；期貨選擇權日盤到 13:45，夜盤 17:25 才開的到 16:15；夜盤到隔天 05:00。最後交易日 13:30 就結束的，那天到 13:30、沒有夜盤 */
export function inSession(c: ContractInfo, now: number): boolean {
    if (stockFutureNight(c)) return stockFutureOpen(c, now);
    const open = lastOpen(c, now);
    const p = taipeiParts(open);
    const close = (h: number, mi: number, days = 0) => taipeiInstant(p.y, p.mo, p.d + days, h, mi);
    const pad = (n: number) => String(n).padStart(2, '0');
    const lastDay = lastDayTo1330(c) === `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
    if (p.h >= 15) return now < close(5, 0, 1) && !lastDay;
    if (lastDay || (c.security_type !== 'FUT' && c.security_type !== 'OPT')) return now < close(13, 30);
    return now < (taipeiParts(nextOpen(c, open)).h === 17 ? close(16, 15) : close(13, 45));
}

/** 已經過了最後交易日（或交割日、權證到期日）的商品。連續月份會換月，不算 */
export function expired(c: ContractInfo, now: number): boolean {
    if (c.target_code && c.target_code !== c.code) return false;
    const last = (c.last_trading_date || c.delivery_date || c.expiry_date || '').replace(/\D/g, '').slice(0, 8);
    const p = taipeiParts(now);
    return last.length === 8 && Number(last) < p.y * 10000 + p.mo * 100 + p.d;
}

const positive = (v: string | number | null | undefined): number | null => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);

/** 一份行情：價、當日高低、參考價與時間 */
export interface AlertPrices { price: number; high: number | null; low: number | null; reference: number | null; at: number }

const contractReference = (c: ContractInfo, now: number) => (limitsCurrent(c, now) ? positive(c.reference) : null);
export function tickPrices(c: ContractInfo, t: Pick<SseTick, 'close' | 'high' | 'low' | 'price_chg' | 'date' | 'time'>, now: number): AlertPrices | null {
    const price = positive(t.close);
    return price === null ? null : { price, high: positive(t.high), low: positive(t.low), reference: quoteReference(t, undefined) ?? contractReference(c, now), at: marketTime(t.date, t.time) };
}
export function snapshotPrices(c: ContractInfo, s: Pick<Snapshot, 'close' | 'high' | 'low' | 'change_price' | 'datetime'>, now: number): AlertPrices | null {
    const price = positive(s.close);
    return price === null ? null : { price, high: positive(s.high), low: positive(s.low), reference: quoteReference(undefined, s) ?? contractReference(c, now), at: marketTime(s.datetime) };
}

/** 漲跌幅（%）；參考價不知道是 null */
export const changePct = (price: number, reference: number | null): number | null => (reference ? ((price - reference) / reference) * 100 : null);
const EPS = 1e-9;

type Condition = Pick<PriceAlert, 'kind' | 'level'>;
const upReached = (a: Condition, price: number, reference: number | null) => (a.kind === 'above' ? price >= a.level
    : a.kind === 'change' && (changePct(price, reference) ?? -Infinity) >= a.level - EPS);
const downReached = (a: Condition, price: number, reference: number | null) => (a.kind === 'below' ? price <= a.level
    : a.kind === 'change' && (changePct(price, reference) ?? Infinity) <= -a.level + EPS);
/** 這個價有沒有到；漲跌幅的參考價不知道時不判 */
export const reached = (a: Condition, price: number, reference: number | null): boolean => upReached(a, price, reference) || downReached(a, price, reference);

export const seenDay = (c: ContractInfo, p: Pick<AlertPrices, 'high' | 'low' | 'at'>): SeenDay => ({ key: String(lastOpen(c, p.at)), high: p.high, low: p.low });

/** 上次檢查之後的新高或新低到了條件：回傳那個價；沒有或看不出來是 null */
export function crossedSince(c: ContractInfo, a: Condition & Pick<PriceAlert, 'seen'>, p: AlertPrices): number | null {
    const { seen } = a;
    if (!seen) return null;
    const same = seen.key === seenDay(c, p).key;
    // 有夜盤的商品換時段後，高低點可能沿用上一個時段的：和上次一樣就不算新的
    const fresh = (value: number, before: number | null, beyond: (v: number, b: number) => boolean) =>
        before !== null && (same ? beyond(value, before) : !hasNight(c) || value !== before);
    if (p.high !== null && upReached(a, p.high, p.reference) && fresh(p.high, seen.high, (v, b) => v > b)) return p.high;
    if (p.low !== null && downReached(a, p.low, p.reference) && fresh(p.low, seen.low, (v, b) => v < b)) return p.low;
    return null;
}

// ---- 文字 ----

/** 提醒只存代碼與類別；商品資料還沒讀到時，價格照原本的小數顯示 */
export function alertPriceText(contract: ContractInfo | undefined, price: number): string {
    return contract ? formatQuotePrice(contract, price) : formatNumber(Number(price.toFixed(4)), 'en-US', { maximumFractionDigits: 4 });
}
export const pctText = (pct: number) => formatNumber(pct, 'en-US', { maximumFractionDigits: 2 });
export function conditionText(a: Condition, contract?: ContractInfo): string {
    if (a.kind === 'change') return `漲或跌達 ${pctText(a.level)}%`;
    const price = alertPriceText(contract, a.level);
    return a.kind === 'above' ? `漲到 ${price} 以上` : `跌到 ${price} 以下`;
}
export const alertName = (a: { code: string; name?: string }) => (a.name ? `${a.name} ${a.code}` : a.code);
export function firedText(a: Pick<PriceAlert, 'how' | 'firedPrice'>, contract?: ContractInfo): string {
    const price = a.firedPrice === undefined ? '' : ` ${alertPriceText(contract, a.firedPrice)}`;
    return a.how === 'away' ? `離開期間曾到價${price && `（${price.trim()}）`}` : `${a.how === 'now' ? '已到價，現價' : '成交'}${price}`;
}

/** 通知內文最多列幾則 */
const NOTICE_LINES = 3;
/** 同時好幾則也只發一則通知 */
export function alertNotice(fired: readonly PriceAlert[], contractOf: (code: string) => ContractInfo | undefined): AlertNotice {
    const alerts = fired.map(a => ({ code: a.code, name: alertName(a), text: `${conditionText(a, contractOf(a.code))}，${firedText(a, contractOf(a.code))}` }));
    const codes = new Set(alerts.map(a => a.code)).size;
    const lines = codes === 1 ? alerts.map(a => a.text) : alerts.map(a => `${a.name}：${a.text}`);
    return {
        kind: 'info',
        title: codes === 1 ? `到價提醒：${alerts[0]!.name}` : `到價提醒：${codes} 檔`,
        body: [...lines.slice(0, NOTICE_LINES), ...(lines.length > NOTICE_LINES ? [`等 ${lines.length} 則`] : [])].join('\n'),
        alerts,
    };
}

// ---- 設定 ----

/** 漲跌幅要用的今天參考價：手上的價是前一個交易日的（開盤前設定）時，只用今天的商品資料 */
export function todayPrices(c: ContractInfo, p: AlertPrices, now: number): { pct: number | null; reference: number | null } {
    if (!tradeIsToday(c, p.at, now)) return { pct: null, reference: contractReference(c, now) };
    return { pct: changePct(p.price, p.reference), reference: p.reference };
}

export type AlertMode = 'price' | 'pct';
export interface AlertPlan {
    draft: AlertDraft;
    /** 完整的一句話，給使用者看清楚方向與條件 */
    sentence: string;
}

export const NEED_PRICE_TEXT = '還沒有這個時段的成交價，看不出要漲到還是跌到，暫時不能設定。有成交後就可以設。';
const signed = (pct: number) => `${pct > 0 ? '+' : ''}${pctText(pct)}%`;

/**
 * 把輸入變成一則提醒；方向由現價決定。不能設時回說明（atPrice：和現價相同，剛打開表單時就是這樣，不標成錯誤）。
 * again：「再設一次」原本的條件。價格沒改時方向也不變；現在已經成立就說明，不會變成相反的方向。
 */
export function planAlert(c: ContractInfo, mode: AlertMode, input: string, p: AlertPrices | null, now: number, again?: Condition): AlertPlan | { problem: string; atPrice?: true } {
    if (!alertableType(c.security_type)) return { problem: '這個商品不能設定到價提醒。' };
    if (!p) return { problem: NEED_PRICE_TEXT };
    const value = Number(input.replaceAll(',', '').trim());
    const base = { code: c.code, name: c.name ?? '', type: c.security_type, seen: seenDay(c, p) };
    if (mode === 'pct') {
        const level = Number(value.toFixed(2));
        if (!validPct(level)) return { problem: `請輸入 ${MIN_PCT} 到 ${MAX_PCT} 的百分比。` };
        const { pct, reference } = todayPrices(c, p, now);
        if (pct !== null && Math.abs(pct) >= level - EPS) return { problem: `現在的漲跌幅是 ${signed(pct)}，已經到了，請設大一點。` };
        const low = reference && level < 100 ? `，或跌到約 ${formatQuotePrice(c, reference * (1 - level / 100))}` : '';
        return {
            draft: { ...base, kind: 'change', level },
            sentence: `和當天的參考價比，漲或跌達 ${pctText(level)}% 時通知${reference ? `（今天約為漲到 ${formatQuotePrice(c, reference * (1 + level / 100))}${low}）` : ''}`,
        };
    }
    if (!(value > 0) || value > 10_000_000) return { problem: '請輸入價格。' };
    if (again && again.kind !== 'change' && value === again.level && reached(again, p.price, null)) {
        return { problem: `現價 ${formatQuotePrice(c, p.price)}，原本的「${conditionText(again, c)}」已經成立。請改價格再設。` };
    }
    const level = roundToTick(c, value);
    if (!(level > 0)) return { problem: '請輸入價格。' };
    if (level === p.price) return { problem: `現價就是 ${formatQuotePrice(c, level)}，請輸入高於或低於現價的價格。`, atPrice: true };
    const kind = level > p.price ? 'above' : 'below';
    const gap = Math.abs(changePct(level, p.price)!);
    return {
        draft: { ...base, kind, level },
        sentence: `${conditionText({ kind, level }, c)}時通知（比現價${kind === 'above' ? '高' : '低'} ${gap < 0.01 ? '不到 0.01' : pctText(gap)}%）`,
    };
}

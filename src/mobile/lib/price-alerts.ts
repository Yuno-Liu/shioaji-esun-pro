// src/mobile/lib/price-alerts.ts — 到價提醒的內容與儲存（只在這台裝置的 localStorage）
//
// - 每次寫入都先重讀再改，並用 navigator.locks 排隊：兩個分頁同時觸發時，只有先搶到的那個會通知。
//   別的分頁要一小段時間才看得到新內容，所以寫完再多拿著鎖 LOCK_HOLD_MS。沒有 navigator.locks 時直接讀改寫。
// - 讀進來的每一筆都檢查，不合格的丟掉；美股、指數、組合商品不能設。
// - 每則提醒只通知一次：claimFired 先把它記成已通知、存好，才回傳給呼叫端通知。

import { useSyncExternalStore } from 'react';
import type { SecurityType } from '../../lib/types/contract';
import { alertsChanged, PRICE_ALERTS_KEY, readAlertsRaw, subscribeAlertsChanged } from './price-alert-link';
import { isUsKey, isValidProductKey } from './product-key';

export const MAX_ALERTS = 30;
export const MAX_ALERT_CODES = 20;
/** 漲跌幅（%）可以設的範圍 */
export const MIN_PCT = 0.1;
export const MAX_PCT = 300;
const LOCK_NAME = 'sj-mobile-price-alerts';
const LOCK_HOLD_MS = 150;

/** above：漲到這個價以上；below：跌到這個價以下；change：漲或跌達 N%（和今天的參考價比） */
export type AlertKind = 'above' | 'below' | 'change';
/** live：開著時成交到價；now：打開 App 時價格已經到了；away：離開期間曾經到過 */
export type FiredHow = 'live' | 'now' | 'away';
/** 上次看到的當日最高、最低。key：哪一個交易時段的（那個時段的開盤時刻） */
export interface SeenDay { key: string; high: number | null; low: number | null }

export interface PriceAlert {
    id: string;
    code: string;
    name: string;
    type: 'STK' | 'WRT' | 'FUT' | 'OPT';
    kind: AlertKind;
    /** 價格；change 是百分比 */
    level: number;
    createdAt: number;
    state: 'active' | 'fired';
    /** 設定時或上次檢查時的當日最高、最低：已經在裡面的高低點不算「離開期間到價」 */
    seen: SeenDay | null;
    firedAt?: number;
    firedPrice?: number;
    how?: FiredHow;
}

const TYPES: readonly unknown[] = ['STK', 'WRT', 'FUT', 'OPT'];
export const alertableType = (type: SecurityType | undefined): type is PriceAlert['type'] => TYPES.includes(type);

const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const priceOrNull = (v: unknown): number | null => (time(v) ? v : null);

/** 百分比最多兩位小數 */
export const validPct = (v: number) => v >= MIN_PCT && v <= MAX_PCT;

function parseAlert(v: unknown): PriceAlert | null {
    if (!v || typeof v !== 'object') return null;
    const a = v as Record<string, unknown>;
    if (typeof a.id !== 'string' || !a.id || typeof a.code !== 'string' || !isValidProductKey(a.code) || isUsKey(a.code)) return null;
    if (!alertableType(a.type as SecurityType) || !time(a.level) || !time(a.createdAt)) return null;
    if (a.kind !== 'above' && a.kind !== 'below' && a.kind !== 'change') return null;
    if (a.kind === 'change' && !validPct(a.level)) return null;
    if (a.state !== 'active' && a.state !== 'fired') return null;
    const seen = a.seen as Partial<SeenDay> | null | undefined;
    return {
        id: a.id, code: a.code, name: typeof a.name === 'string' ? a.name.slice(0, 40) : '', type: a.type as PriceAlert['type'],
        kind: a.kind, level: a.level, createdAt: a.createdAt, state: a.state,
        seen: seen && typeof seen === 'object' && typeof seen.key === 'string' ? { key: seen.key, high: priceOrNull(seen.high), low: priceOrNull(seen.low) } : null,
        ...(a.state === 'fired' ? {
            firedAt: time(a.firedAt) ? a.firedAt : a.createdAt,
            ...(time(a.firedPrice) ? { firedPrice: a.firedPrice } : {}),
            how: a.how === 'now' || a.how === 'away' ? a.how : 'live',
        } : {}),
    };
}

export function parseAlerts(raw: string | null): PriceAlert[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw) as { v?: unknown; alerts?: unknown } | null;
        if (data?.v !== 1 || !Array.isArray(data.alerts)) return [];
        const ids = new Set<string>();
        const out: PriceAlert[] = [];
        for (const item of data.alerts) {
            const a = parseAlert(item);
            if (!a || ids.has(a.id) || out.length >= MAX_ALERTS) continue;
            ids.add(a.id);
            out.push(a);
        }
        return out;
    } catch {
        return [];
    }
}

let cache: { raw: string | null; alerts: readonly PriceAlert[] } = { raw: null, alerts: [] };
export function getAlerts(): readonly PriceAlert[] {
    const raw = readAlertsRaw();
    if (raw !== cache.raw) cache = { raw, alerts: parseAlerts(raw) };
    return cache.alerts;
}
const NO_ALERTS: readonly PriceAlert[] = [];
export const useAlerts = (): readonly PriceAlert[] => useSyncExternalStore(subscribeAlertsChanged, getAlerts, () => NO_ALERTS);

function save(alerts: readonly PriceAlert[]): boolean {
    try {
        const raw = JSON.stringify({ v: 1, alerts });
        localStorage.setItem(PRICE_ALERTS_KEY, raw);
        return localStorage.getItem(PRICE_ALERTS_KEY) === raw;
    } catch {
        return false;
    }
}

/** 拿到鎖再執行 fn；結果先回傳，有寫入時鎖再拿一下 */
function locked<T>(fn: () => { result: T; wrote: boolean }): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks?.request) return Promise.resolve(fn().result);
    return new Promise<T>((resolve, reject) => {
        let ran = false;
        const run = () => {
            ran = true;
            try {
                const { result, wrote } = fn();
                resolve(result);
                return wrote;
            } catch (e) {
                reject(e);
                return false;
            }
        };
        locks.request(LOCK_NAME, async () => {
            if (run()) await new Promise(done => setTimeout(done, LOCK_HOLD_MS));
        }).catch(() => { if (!ran) run(); });
    });
}

/** change 回傳新的清單（null＝不用寫）與結果 */
async function update<T>(change: (alerts: PriceAlert[]) => { next: PriceAlert[] | null; result: T; failed: T }): Promise<T> {
    const outcome = await locked(() => {
        const { next, result, failed } = change([...getAlerts()]);
        if (!next) return { result, wrote: false };
        const saved = save(next);
        return { result: saved ? result : failed, wrote: saved };
    });
    alertsChanged();
    return outcome;
}

export type AlertDraft = Pick<PriceAlert, 'code' | 'name' | 'type' | 'kind' | 'level' | 'seen'>;
export type CreateProblem = 'full' | 'codes' | 'duplicate' | 'storage' | 'invalid';
export const CREATE_PROBLEM_TEXT: Record<CreateProblem, string> = {
    full: `已經有 ${MAX_ALERTS} 則提醒，請先刪除不用的（已通知、已失效的也算）。`,
    codes: `最多設定 ${MAX_ALERT_CODES} 個商品，請先刪除其他商品的提醒（已通知、已失效的也算）。`,
    duplicate: '已經有一則相同的提醒。',
    storage: '這個瀏覽器存不了資料（可能是無痕模式或空間已滿），提醒沒有設定。',
    invalid: '這個條件不能設定。',
};

/** replaceId：再設一次時，換掉原本那一則 */
export function createAlert(draft: AlertDraft, replaceId?: string, now = Date.now()): Promise<CreateProblem | null> {
    const alert = parseAlert({ ...draft, id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`, createdAt: now, state: 'active' });
    if (!alert) return Promise.resolve('invalid');
    return update<CreateProblem | null>(all => {
        const rest = all.filter(a => a.id !== replaceId);
        const stop = (result: CreateProblem) => ({ next: null, result, failed: result });
        if (rest.some(a => a.state === 'active' && a.code === alert.code && a.kind === alert.kind && a.level === alert.level)) return stop('duplicate');
        if (rest.length >= MAX_ALERTS) return stop('full');
        if (new Set([...rest.map(a => a.code), alert.code]).size > MAX_ALERT_CODES) return stop('codes');
        return { next: [...rest, alert], result: null, failed: 'storage' };
    });
}

export function removeAlert(id: string): Promise<boolean> {
    return update(all => {
        const next = all.filter(a => a.id !== id);
        return next.length === all.length ? { next: null, result: true, failed: false } : { next, result: true, failed: false };
    });
}

export interface AlertHit { id: string; price: number; how: FiredHow }

/**
 * 記成已通知，回傳這次真的由這裡記下的（別的分頁先記了、已刪除的不回傳）。存好了才回傳。
 * 寫不進去（空間滿了）時仍回傳：漏掉到價比重新整理後再通知一次更糟；這個頁面自己不會重複。
 */
export function claimFired(hits: readonly AlertHit[], now = Date.now()): Promise<PriceAlert[]> {
    return update(all => {
        const byId = new Map(hits.map(h => [h.id, h]));
        const claimed: PriceAlert[] = [];
        const next = all.map((a): PriceAlert => {
            const hit = byId.get(a.id);
            if (!hit || a.state !== 'active') return a;
            const fired: PriceAlert = { ...a, state: 'fired', firedAt: now, firedPrice: hit.price, how: hit.how };
            claimed.push(fired);
            return fired;
        });
        return { next: claimed.length > 0 ? next : null, result: claimed, failed: claimed };
    });
}

/** 檢查過後記下當日最高、最低，下次只看之後新出現的 */
export function saveSeen(seen: ReadonlyMap<string, SeenDay>): Promise<void> {
    return update<undefined>(all => {
        let dirty = false;
        const next = all.map(a => {
            const s = seen.get(a.id);
            if (!s || a.state !== 'active' || (a.seen && a.seen.key === s.key && a.seen.high === s.high && a.seen.low === s.low)) return a;
            dirty = true;
            return { ...a, seen: s };
        });
        return { next: dirty ? next : null, result: undefined, failed: undefined };
    });
}

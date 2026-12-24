// src/mobile/components/options/chain-contracts.ts — T 字報價的合約：只讀需要的，每天一份，只放在記憶體
//
// - 代碼（月選、各週選）由 options/roots 取得，挑選規則在 lib/option-expiry；桌面 components/option-chain 用同一份規則。
// - 月選 TXO 全部月份有 1.5 MB：先只讀這個月和下個月，要看更遠的月份才讀全部。週選一個代碼只有一個到期，整個讀。
// - 一個代碼讀不到不影響其他的；讀不到的不快取，按重試只補讀缺的。逾時就放下，不讓整頁卡在讀取中。
// - 早上 08:30 換一份：新掛牌的週選那時才會有。

import { identifiedChainRoots, isChainContract, MONTHLY_ROOT, pickChainRoots, taipeiToday, type ChainContract } from '../../../lib/option-expiry';
import { fetchOptionRoots, fetchOptions } from '../../../lib/shioaji';

export const LOAD_TIMEOUT_MS = 10_000;
/** 全部月份比較大，等久一點 */
export const FULL_TIMEOUT_MS = 20_000;
/** 讀不到週選清單時顯示的名稱 */
export const ROOTS_LABEL = '週選清單';
const NEW_CONTRACTS_AT_MS = 8.5 * 3600_000;

export interface ChainContracts {
    rows: ChainContract[];
    /** 可確認是臺指選擇權的代碼（lib/option-expiry identifiedChainRoots） */
    identified: string[];
    /** 沒讀到的代碼 */
    failures: string[];
    /** 月選的全部月份都讀了 */
    full: boolean;
}

/** 合約用哪一天的：08:30 以前沿用前一天的 */
export const contractsDay = (now: number = Date.now()): string => taipeiToday(now - NEW_CONTRACTS_AT_MS);

let cacheDay = '';
let roots: { roots: string[]; identified: string[] } | null = null;
const parts = new Map<string, ChainContract[]>();
const pending = new Map<string, Promise<ChainContracts>>();

export function resetChainContracts(): void {
    cacheDay = '';
    roots = null;
    parts.clear();
    pending.clear();
}

function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error('查詢逾時')); abort.abort(); }, ms);
    });
    return Promise.race([run(abort.signal), late]).finally(() => clearTimeout(timer));
}

/** 交易所預留、還沒有合約的週選代碼：伺服器回 500 no info_hash，等於沒有合約（同桌面 isPlaceholderRootError） */
const isPlaceholder = (e: unknown) => (e as { status?: number } | null)?.status === 500 && /info_hash/i.test(String((e as Error).message));

async function loadPart(day: string, root: string, month?: string): Promise<ChainContract[]> {
    const key = month ? `${root}:${month}` : root;
    const hit = parts.get(key);
    if (hit) return hit;
    let rows: ChainContract[];
    try {
        const raw = await withDeadline(root === MONTHLY_ROOT && !month ? FULL_TIMEOUT_MS : LOAD_TIMEOUT_MS, signal => fetchOptions(root, month ? { deliveryMonth: month } : {}, { signal }));
        rows = raw.map(c => (c.root ? c : { ...c, root })).filter(isChainContract);
    } catch (e) {
        if (root === MONTHLY_ROOT || !isPlaceholder(e)) throw e;
        rows = [];
    }
    // 換日之後才回來的不留
    if (cacheDay === day) parts.set(key, rows);
    return rows;
}

/** 這個月與下個月（YYYYMM） */
export function nearMonths(day: string): [string, string] {
    const y = Number(day.slice(0, 4)), m = Number(day.slice(5, 7));
    const text = (yy: number, mm: number) => `${yy}${String(mm).padStart(2, '0')}`;
    return [text(y, m), m === 12 ? text(y + 1, 1) : text(y, m + 1)];
}

async function loadMonthly(day: string, full: boolean): Promise<{ rows: ChainContract[]; full: boolean; failed: boolean }> {
    if (full || parts.has(MONTHLY_ROOT)) return { rows: await loadPart(day, MONTHLY_ROOT), full: true, failed: false };
    const got = await Promise.allSettled(nearMonths(day).map(month => loadPart(day, MONTHLY_ROOT, month)));
    const rows = got.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
    const failed = got.find(r => r.status === 'rejected');
    if (rows.length > 0) return { rows, full: false, failed: !!failed };
    // 兩個月份都沒有合約（或伺服器不收月份）：讀全部
    return { rows: await loadPart(day, MONTHLY_ROOT), full: true, failed: false };
}

async function load(day: string, full: boolean): Promise<ChainContracts> {
    const failures: string[] = [];
    // 月選不必等代碼清單
    const monthly = loadMonthly(day, full);
    monthly.catch(() => undefined);
    let list = roots;
    if (!list) {
        try {
            const all = await withDeadline(LOAD_TIMEOUT_MS, signal => fetchOptionRoots({ signal }));
            if (all.length === 0) throw new Error('empty roots');
            list = { roots: pickChainRoots(all), identified: identifiedChainRoots(all) };
            if (cacheDay === day) roots = list;
        } catch {
            failures.push(ROOTS_LABEL);
            list = { roots: [MONTHLY_ROOT], identified: [MONTHLY_ROOT] };
        }
    }
    const weekly = list.roots.filter(r => r !== MONTHLY_ROOT);
    const settled = await Promise.allSettled(weekly.map(root => loadPart(day, root)));
    const rows: ChainContract[] = [];
    let isFull = false;
    let firstError: unknown = null;
    try {
        const m = await monthly;
        rows.push(...m.rows);
        isFull = m.full;
        if (m.failed) failures.push(MONTHLY_ROOT);
    } catch (e) {
        firstError = e;
        failures.push(MONTHLY_ROOT);
    }
    settled.forEach((r, i) => {
        if (r.status === 'fulfilled') rows.push(...r.value);
        else failures.push(weekly[i]!);
    });
    if (rows.length === 0 && failures.length > 0) throw firstError ?? new Error('合約讀取失敗');
    // 伺服器若沒有依月份篩選，同一個合約會有兩份
    const unique = [...new Map(rows.map(c => [c.code, c])).values()];
    return { rows: unique, identified: list.identified, failures, full: isFull };
}

export function loadChainContracts(full: boolean, day: string = contractsDay()): Promise<ChainContracts> {
    if (cacheDay !== day) {
        resetChainContracts();
        cacheDay = day;
    }
    const key = `${day}:${full}`;
    const running = pending.get(key);
    if (running) return running;
    const p = load(day, full).finally(() => { if (pending.get(key) === p) pending.delete(key); });
    pending.set(key, p);
    return p;
}

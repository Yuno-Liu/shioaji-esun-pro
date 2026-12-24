// src/mobile/lib/watch-sort.ts — 自選清單的檢視排序（使用者要求「自選清單增加排序功能 股票代號、股價、漲幅%數、漲幅價格」；設計規格 §7.2）
//
// - 只改變這台裝置上的顯示順序，絕不寫回伺服器清單的順序（不呼叫任何 use-watchlist 寫入）。
// - 選項：自訂順序（只有使用者自己的清單；伺服器順序，預設）、股票代號、股價、漲幅%（漲跌幅）、漲跌（漲跌價差）、成交量、成交值、振幅。
//   固定清單（股期近月／遠月）沒有自訂順序，預設股票代號。
//   再點目前的選項＝反向；預設方向：代號由小到大，其他由大到小。
// - 股票代號：固定清單依標的股票代號，同一標的一般在小型前（反向時只反轉標的順序）；自己的清單依商品代碼。
// - 股價類排序：依「排序依據」那一次的批次快照（lib fetchSnapshots，每次最多 SNAPSHOT_BATCH 檔，超過時分批），
//   之後的即時行情只更新可見列的數字，不會一直重排；［⟳］重新取一次快照再排（最短間隔 SORT_MIN_INTERVAL_MS）。
//   沒有資料（沒有成交、快照沒有這檔）的列不論方向都排在最後；同值依基準順序（穩定）。
//   連續月代碼（如 TXFR1）的快照可能以實際月份代碼回傳：先找代碼、再找 target_code（同 hooks/use-live-snapshots）。
// - 成交量、成交值：單位（張／口／股）與幣別不同的不互比，固定分成 股票 → 期貨與選擇權 → 美股 → 指數，方向只作用在各組內。
//   美股快照沒有成交值，視為沒有資料。振幅＝（最高 − 最低）÷ 參考價（設計規格 §7.3），是比率，不分組。
//   三者都來自同一份快照，不另外請求。
// - 偏好存在這台裝置：localStorage SORT_STORAGE_KEY，{ [清單 id]: { key, dir } }；讀寫失敗只在本次有效。
// - 美股成員（region 'US'）：列以連動鍵（US:AAPL）識別，排序依據的快照與台股分開取——台股照舊 fetchSnapshots（上游對含美股的
//   批次一律拒絕），美股以 US_SNAPSHOT_BATCH 檔一批 fetchUsSnapshots，失敗就當沒有資料（台股照排、美股排最後），
//   再以 usSnapshotToTw 轉成 US:CODE 鍵的 Snapshot（sortValuesOf 直接可用；股價不換匯）。

import { contractLinkKey } from '../../lib/contract-key';
import { confirmEmpty, noRows } from '../../lib/quote-quota';
import { fetchSnapshots } from '../../lib/shioaji';
import { usSnapshotToTw } from '../../lib/us/us-adapter';
import { fetchUsSnapshots } from '../../lib/us/us-history';
import { SNAPSHOT_BATCH } from '../../lib/option-window';
import type { ContractBase, ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';

export type SortKey = 'manual' | 'code' | 'price' | 'pct' | 'chg' | 'volume' | 'amount' | 'amp';
export type SortDir = 'asc' | 'desc';
export interface SortPref {
    key: SortKey;
    dir: SortDir;
}

/** localStorage 鍵（本裝置；清單 id → { key, dir }） */
export const SORT_STORAGE_KEY = 'sj-mobile-watch-sort-v1';
/** ［⟳］重新排序的最短間隔（ms）；清單開啟時這段時間內取過的排序依據直接沿用 */
export const SORT_MIN_INTERVAL_MS = 5_000;

export const SORT_LABEL: Readonly<Record<SortKey, string>> = {
    manual: '自訂順序',
    code: '股票代號',
    price: '股價',
    pct: '漲幅%',
    chg: '漲跌',
    volume: '成交量',
    amount: '成交值',
    amp: '振幅',
};

/** 選項順序（固定清單沒有「自訂順序」） */
export const sortKeys = (fixed: boolean): SortKey[] => {
    const keys: SortKey[] = ['code', 'price', 'pct', 'chg', 'volume', 'amount', 'amp'];
    return fixed ? keys : ['manual', ...keys];
};

/** 依快照排序的選項（需要排序依據） */
export const isPriceKey = (key: SortKey): key is keyof SortValues => key !== 'manual' && key !== 'code';

export const defaultDir = (key: SortKey): SortDir => (isPriceKey(key) ? 'desc' : 'asc');

export const defaultSortPref = (fixed: boolean): SortPref => ({ key: fixed ? 'code' : 'manual', dir: 'asc' });

/** 點選一個選項後的偏好：點目前的選項（自訂順序除外）＝反向；其他選項用預設方向 */
export function nextSortPref(current: SortPref, key: SortKey): SortPref {
    if (key === current.key && key !== 'manual') return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
    return { key, dir: defaultDir(key) };
}

/** 方向文字（無障礙名稱與選項說明）；manualText 為「自訂順序」那一項的說明（持倉分段：持倉頁的順序） */
export function sortDirText(pref: SortPref, manualText = '與桌面相同的清單順序'): string {
    if (pref.key === 'manual') return manualText;
    if (pref.key === 'code') return pref.dir === 'asc' ? '由小到大' : '由大到小';
    return pref.dir === 'asc' ? '由低到高' : '由高到低';
}

function readAll(): Record<string, unknown> {
    try {
        const v: unknown = JSON.parse(localStorage.getItem(SORT_STORAGE_KEY) ?? 'null');
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/** 讀取清單的排序偏好；沒有、格式不對、讀取失敗時用預設（固定清單不接受「自訂順序」） */
export function readSortPref(listId: string, fixed: boolean): SortPref {
    const v = readAll()[listId] as Partial<SortPref> | undefined;
    const keys = sortKeys(fixed);
    if (v && keys.includes(v.key as SortKey) && (v.dir === 'asc' || v.dir === 'desc')) return { key: v.key as SortKey, dir: v.dir };
    return defaultSortPref(fixed);
}

/** 寫入清單的排序偏好（只寫這台裝置；失敗時只在本次有效） */
export function writeSortPref(listId: string, pref: SortPref): void {
    try {
        const all = readAll();
        all[listId] = { key: pref.key, dir: pref.dir };
        localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(all));
    } catch {
        // 儲存空間不可用：只在本次有效
    }
}

// ---------------------------------------------------------------------------
// 排序

export interface SortValues {
    price?: number;
    pct?: number;
    chg?: number;
    volume?: number;
    amount?: number;
    amp?: number;
}

export interface SortItem {
    contract: ContractBase;
    /** 列的識別（sortCodes 回傳的值）；未給時用 contract.code。持倉分段用「商品類別＋代碼」合併鍵 */
    id?: string;
    /** false：合約尚未解析（只有代碼），不放進排序依據的快照請求，股價類排序視為沒有資料 */
    resolved?: boolean;
    /** 固定清單：標的股票代號（股票代號排序用） */
    under?: string;
    /** 固定清單：乘數（同一標的一般 2000 在小型 100 前；成交值換算也用） */
    mult?: number;
}

const finite = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);

/**
 * 快照 → 以連動鍵（台股裸代碼、美股 US:CODE）索引；代碼找不到時以 target_code 對應（連續月）。
 * 美股快照（usSnapshotToTw）的 code 已是 US:CODE。
 */
export function snapshotIndex(contracts: readonly ContractBase[], snapshots: readonly Snapshot[]): Map<string, Snapshot> {
    const byCode = new Map<string, Snapshot>();
    for (const s of Array.isArray(snapshots) ? snapshots : []) if (s && typeof s.code === 'string') byCode.set(s.code, s);
    const out = new Map<string, Snapshot>();
    for (const c of contracts) {
        const key = contractLinkKey(c);
        const s = byCode.get(key) ?? (c.region !== 'US' && c.target_code ? byCode.get(c.target_code) : undefined);
        if (s) out.set(key, s);
    }
    return out;
}

/** multiplier：期貨、選擇權的契約乘數（算成交值用）；股票不給 */
export function sortValuesOf(s: Snapshot | undefined, multiplier?: number): SortValues {
    const price = finite(s?.close);
    if (!s || price === undefined || price <= 0) return {};
    const chg = finite(s.change_price);
    const volume = finite(s.total_volume);
    const reference = chg === undefined ? 0 : price - chg;
    return {
        price,
        pct: finite(s.change_rate),
        chg,
        volume,
        amount: turnover(s, multiplier),
        amp: s.high > 0 && s.low > 0 && reference > 0 ? ((s.high - s.low) / reference) * 100 : undefined,
    };
}

/**
 * 成交值；0（美股快照一律 0、還沒成交）視為沒有資料。
 * 期權快照的總額是「價格 × 口數」、沒有乘上契約乘數：平均每口落在當日高低之間時才乘；
 * 落在高低 × 乘數之間時已經是金額，不重複乘。兩者都不符（例如總額與高低涵蓋的時段不同）就不猜，視為沒有資料。
 */
function turnover(s: Snapshot, multiplier: number | undefined): number | undefined {
    const amount = finite(s.total_amount);
    if (!amount || amount < 0) return undefined;
    const perLot = amount / s.total_volume;
    if (!multiplier) return amount;
    // 容許浮點誤差：高低同價時，平均每口可能差最後一位
    const within = (unit: number) => perLot >= s.low * unit * (1 - 1e-9) && perLot <= s.high * unit * (1 + 1e-9);
    if (within(1)) return amount * multiplier;
    return within(multiplier) ? amount : undefined;
}

const isDerivative = (c: ContractBase) => c.security_type === 'FUT' || c.security_type === 'OPT';

/** 成交量、成交值不能互比的類別，依顯示順序 */
function unitGroup(c: ContractBase): number {
    if (c.region === 'US') return 2;
    if (c.security_type === 'IND') return 3;
    return isDerivative(c) ? 1 : 0;
}

function valueOf({ contract, mult }: SortItem, key: keyof SortValues, snapshots: ReadonlyMap<string, Snapshot> | undefined): number | undefined {
    const multiplier = isDerivative(contract) ? mult ?? (contract as Partial<ContractInfo>).multiplier : undefined;
    // 期權不知道乘數就算不出成交值：當沒有資料，不拿沒乘的數字混著比
    if (key === 'amount' && isDerivative(contract) && !multiplier) return undefined;
    return sortValuesOf(snapshots?.get(contractLinkKey(contract)), multiplier)[key];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 依偏好排出列鍵順序（項目有 id 時回傳 id，否則連動鍵：台股裸代碼、美股 US:CODE）；自訂順序回傳 null（照伺服器順序）。
 * 股價類：沒有資料的列不論方向都在最後；成交量、成交值先分組再比；同值、都沒有資料時依 items 的順序（穩定）。
 */
export function sortCodes(items: readonly SortItem[], pref: SortPref, snapshots?: ReadonlyMap<string, Snapshot>): string[] | null {
    if (pref.key === 'manual') return null;
    const sign = pref.dir === 'asc' ? 1 : -1;
    const { key } = pref;
    const grouped = key === 'volume' || key === 'amount';
    const rows = items.map((item, index) => ({
        item, index, v: isPriceKey(key) ? valueOf(item, key, snapshots) : undefined, group: grouped ? unitGroup(item.contract) : 0,
    }));
    rows.sort((a, b) => {
        if (pref.key === 'code') {
            const byUnder = cmp(a.item.under ?? a.item.contract.code, b.item.under ?? b.item.contract.code);
            if (byUnder) return sign * byUnder;
            const byMult = (b.item.mult ?? 0) - (a.item.mult ?? 0);
            if (byMult) return byMult;
            return sign * cmp(a.item.contract.code, b.item.contract.code) || a.index - b.index;
        }
        if (a.v === undefined || b.v === undefined) {
            if (a.v === b.v) return a.index - b.index;
            return a.v === undefined ? 1 : -1;
        }
        return a.group - b.group || sign * (a.v - b.v) || a.index - b.index;
    });
    return rows.map(r => r.item.id ?? contractLinkKey(r.item.contract));
}

// ---------------------------------------------------------------------------
// 排序依據（批次快照）

/** 美股排序快照每批檔數（同上游 use-watchlist） */
export const US_SNAPSHOT_BATCH = 50;

/**
 * 一次批次快照（台股每批最多 SNAPSHOT_BATCH 檔；300 檔左右的清單只有 1 個請求）。
 * 每日查詢流量用完（#650）時全部回空、沒有錯誤：丟 EmptyAnswerError，不當成「沒有資料」。
 * 美股另外以 US_SNAPSHOT_BATCH 一批取美股快照；美股失敗只少那批資料，不讓整次排序失敗。台股失敗照舊丟錯。
 */
export function fetchSortSnapshots(contracts: readonly ContractBase[]): Promise<Snapshot[]> {
    return confirmEmpty(readSortSnapshots(contracts), noRows);
}

async function readSortSnapshots(contracts: readonly ContractBase[]): Promise<Snapshot[]> {
    const tw = contracts.filter(c => c.region !== 'US');
    const us = contracts.filter(c => c.region === 'US');
    const out: Snapshot[] = [];
    const usRows = (async () => {
        const rows: Snapshot[] = [];
        for (let i = 0; i < us.length; i += US_SNAPSHOT_BATCH) {
            try {
                for (const r of await fetchUsSnapshots(us.slice(i, i + US_SNAPSHOT_BATCH))) if (r) rows.push(usSnapshotToTw(r));
            } catch {
                // 美股快照失敗：這批當沒有資料（排在最後）
            }
        }
        return rows;
    })();
    for (let i = 0; i < tw.length; i += SNAPSHOT_BATCH) {
        const rows = await fetchSnapshots(tw.slice(i, i + SNAPSHOT_BATCH));
        if (Array.isArray(rows)) out.push(...rows);
    }
    out.push(...(await usRows));
    return out;
}

export interface SortBasisEntry {
    /** 取得時間（ms） */
    at: number;
    snapshots: Map<string, Snapshot>;
}

/** 模組層：每個清單最近一次的排序依據（切換清單再回來、SORT_MIN_INTERVAL_MS 內不重取） */
const basisCache = new Map<string, SortBasisEntry>();

export const getSortBasis = (listId: string): SortBasisEntry | undefined => basisCache.get(listId);
export const setSortBasis = (listId: string, entry: SortBasisEntry): void => { basisCache.set(listId, entry); };

/** 測試用 */
export function resetSortBasisForTest(): void {
    basisCache.clear();
}

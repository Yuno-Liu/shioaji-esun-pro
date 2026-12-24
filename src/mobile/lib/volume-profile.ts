// src/mobile/lib/volume-profile.ts — 分價量表的純計算（設計規格 §7.3「分價」）：合併價位、標示位置、和當日總量核對
//
// 逐筆的下載、接合與每個價位的累加在 lib/line-flow.ts（與走勢副圖共用）。

import type { ContractBase } from '../../lib/types/contract';
import { stepPrice } from '../../lib/utils/ticksize';
import type { PriceVolume, VolumeProfile } from './line-flow';

/** 最多幾列；有成交的價位更多時把相鄰的檔位合併 */
export const MAX_PROFILE_ROWS = 40;
/** 走檔位的上限（防呆：沒有漲跌幅限制、價差極大時不無限走） */
const MAX_LADDER = 20_000;
const EPS = 1e-6;

export interface ProfileRow {
    /** 這一列涵蓋的最低、最高價（沒有合併時相同） */
    low: number;
    high: number;
    total: number;
    outer: number;
    inner: number;
}

/** 由低到高的檔位，從 low 走到涵蓋 high；走不完時 null */
function tickLadder(contract: ContractBase, low: number, high: number): number[] | null {
    const out = [low];
    let p = low;
    while (p < high - EPS) {
        const next = stepPrice(contract, p, 1);
        if (!(next > p) || out.length >= MAX_LADDER) return null;
        out.push(next);
        p = next;
    }
    return out;
}

/** 價位由高到低；ticksPerRow＞1 時每列合併這麼多檔（只列有成交的） */
export function profileRows(profile: VolumeProfile, contract: ContractBase, maxRows = MAX_PROFILE_ROWS): { rows: ProfileRow[]; ticksPerRow: number } {
    const asc: PriceVolume[] = [...profile.prices.values()].sort((a, b) => a.price - b.price);
    if (asc.length <= maxRows) {
        return { rows: asc.map(p => ({ low: p.price, high: p.price, total: p.total, outer: p.outer, inner: p.inner })).reverse(), ticksPerRow: 1 };
    }
    // 不在檔位上的價格併入它下面那一檔；檔位走不完時以有成交的價位代替檔位
    const ladder = tickLadder(contract, asc[0]!.price, asc[asc.length - 1]!.price) ?? asc.map(p => p.price);
    let at = 0;
    const steps = asc.map(p => {
        while (at + 1 < ladder.length && ladder[at + 1]! <= p.price + EPS) at += 1;
        return at;
    });
    let n = 2;
    while (new Set(steps.map(i => Math.floor(i / n))).size > maxRows) n += 1;
    const rows: ProfileRow[] = [];
    let group = -1;
    asc.forEach((p, i) => {
        const g = Math.floor(steps[i]! / n);
        if (g !== group) {
            group = g;
            rows.push({ low: ladder[g * n]!, high: ladder[Math.min(g * n + n - 1, ladder.length - 1)]!, total: 0, outer: 0, inner: 0 });
        }
        const row = rows[rows.length - 1]!;
        row.high = Math.max(row.high, p.price);
        row.total += p.total;
        row.outer += p.outer;
        row.inner += p.inner;
    });
    return { rows: rows.reverse(), ticksPerRow: n };
}

/** 價格落在哪一列；沒有涵蓋它的列時，nearest 為 true 取最近的一列，否則 -1 */
export function rowOfPrice(rows: readonly ProfileRow[], price: number | null, nearest = false): number {
    if (price === null || !Number.isFinite(price)) return -1;
    let best = -1;
    let gap = Infinity;
    rows.forEach((r, i) => {
        const d = price < r.low - EPS ? r.low - price : price > r.high + EPS ? price - r.high : 0;
        if (d < gap) {
            gap = d;
            best = i;
        }
    });
    return gap === 0 || nearest ? best : -1;
}

/** 量最大的價位；一樣多時取價格高的 */
export function topPrice(profile: VolumeProfile): PriceVolume | null {
    let top: PriceVolume | null = null;
    for (const p of profile.prices.values()) {
        if (!top || p.total > top.total || (p.total === top.total && p.price > top.price)) top = p;
    }
    return top;
}

/** 成交均價（以量加權） */
export const averagePrice = (profile: VolumeProfile): number | null => (profile.total > 0 ? profile.amount / profile.total : null);

export type TotalCheck =
    /** 和當日總量相符 */
    | { kind: 'match' }
    /** 沒有同一天、夠新的總量可以核對 */
    | { kind: 'unknown' }
    /** 少了、多了幾張 */
    | { kind: 'short' | 'over'; diff: number; total: number };

export interface TotalSources {
    /** 分價加總 */
    sum: number;
    /** 分價最後一筆的時間（當日秒數） */
    lastSod: number;
    /** 即時成交的累計量（同一天）與它的時間 */
    liveTotal: number | null;
    liveSod: number;
    /** 累計量還是現在的：收到之後成交訂閱沒有中斷過 */
    liveSure: boolean;
    /** 快照的總量與時間（當日秒數），呼叫端已確認是同一天；沒有時 null */
    snapshot: { total: number; sod: number } | null;
    /** 快照能證實加總：下載之後沒有漏接的可能，或快照是訂閱接回來之後才讀的 */
    snapshotSure: boolean;
}

const OPEN_SOD = 9 * 3600;

/**
 * 分價加總和當日總量核對。
 * 訂閱中斷過之後，中斷前的累計量與快照只是下限：比加總多就是少了，相等卻不代表完整（兩邊都停在中斷的時候）。
 * 收盤後伺服器給的時間有時是當天凌晨：09:00 以前的快照，總量剛好相符才採用，對不上時不當作少了（可能是昨天的）。
 */
export function checkTotal({ sum, lastSod, liveTotal, liveSod, liveSure, snapshot, snapshotSure }: TotalSources): TotalCheck {
    const live = liveTotal !== null && liveTotal > 0 ? liveTotal : null;
    const snap = snapshot && snapshot.total > 0 && (snapshot.sod >= OPEN_SOD || snapshot.total === sum) ? snapshot.total : null;
    const total = Math.max(live ?? 0, snap ?? 0);
    if (total <= 0) return { kind: 'unknown' };
    if (sum < total) return { kind: 'short', diff: total - sum, total };
    if (sum === total) return { kind: (liveSure && live === sum) || (snapshotSure && snap === sum) ? 'match' : 'unknown' };
    // 加總比較多：只有累計量不比最後一筆成交舊時才確定是多算，否則只是總量還沒更新
    return live !== null && liveSure && liveSod >= lastSod ? { kind: 'over', diff: sum - live, total: live } : { kind: 'unknown' };
}

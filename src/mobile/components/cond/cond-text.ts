// src/mobile/components/cond/cond-text.ts — 條件單的白話文字、分組與時間（純函式）
//
// 狀態原因一律取自 model.ts 的 REASONS，這裡不自行撰寫；沒看過的代碼（伺服器比頁面新）顯示代碼，不可當成沒事。

import {
    PLAN_STATUS_LABEL, DONE_RESULT_LABEL, REASONS,
    type Action, type ContractRef, type Leaf, type LeafResult, type OrderRow, type Plan, type PlanStatus, type PlanView,
    type ReasonCode, type ResolvedOrder, type SendIntent, type Validity,
} from '../../../cond/core/model';
import { maskMoney } from '../../../lib/privacy';
import { fmtInt, formatNumber } from '../../lib/num-format';
import { taipeiClock } from '../../lib/taipei-clock';

const DAY_MS = 86_400_000;
const TAIPEI_MS = 8 * 3600_000;

// ---- 台北時間 ----

/** 毫秒 → 台北日期 YYYY-MM-DD */
export const taipeiDate = (ms: number): string => new Date(ms + TAIPEI_MS).toISOString().slice(0, 10);
/** 毫秒 → 台北 HH:mm */
export const taipeiTime = (ms: number): string => taipeiClock(ms).slice(0, 5);
/** 台北日期＋HH:mm → 毫秒；格式不對回 null */
export function taipeiEpoch(date: string, time: string): number | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
    const at = Date.parse(`${date}T${time}:00+08:00`);
    return Number.isFinite(at) ? at : null;
}
export const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export function isWeekend(date: string): boolean {
    const d = new Date(`${date}T00:00:00Z`).getUTCDay();
    return d === 0 || d === 6;
}
/** 「12/24 09:30」；今天只寫時間 */
export function whenText(ms: number, now: number): string {
    const date = taipeiDate(ms);
    return `${date === taipeiDate(now) ? '' : `${Number(date.slice(5, 7))}/${Number(date.slice(8))} `}${taipeiTime(ms)}`;
}

// ---- 基本 ----

const ENDED: ReadonlySet<PlanStatus> = new Set<PlanStatus>(['done', 'expired', 'cancelled']);
export const isEnded = (s: PlanStatus): boolean => ENDED.has(s);

export const nameOf = (c: Pick<ContractRef, 'code' | 'name'>): string => (c.name && c.name !== c.code ? `${c.name} ${c.code}` : c.code);
export const sideWord = (side: 'Buy' | 'Sell'): string => (side === 'Buy' ? '買進' : '賣出');

export function reasonText(code: ReasonCode): string {
    return (REASONS as Record<string, { text: string } | undefined>)[code]?.text ?? `這個頁面還不認得的原因（${code}），請重新整理頁面`;
}
export const reasonNeedsAction = (code: ReasonCode | null): boolean =>
    code !== null && ((REASONS as Record<string, { needsAction: boolean } | undefined>)[code]?.needsAction ?? true);

/** 價格：去掉多餘的 0，最多兩位 */
export const priceText = (v: number): string => formatNumber(v, 'en-US', { maximumFractionDigits: 2 });

// ---- 條件 ----

const bookWord = (b: 'bid' | 'ask') => (b === 'bid' ? '委買' : '委賣');
const hold = (sec: number) => (sec > 0 ? `，持續 ${sec} 秒` : '');

/** 一個條件的白話描述（清單、詳細） */
export function leafText(l: Leaf): string {
    switch (l.kind) {
        case 'price': {
            const p = `${priceText(l.params.price)} 元`;
            return { touchGte: `漲到 ${p}以上`, touchLte: `跌到 ${p}以下`, crossUp: `向上突破 ${p}`, crossDown: `向下跌破 ${p}` }[l.params.mode];
        }
        case 'changePct': {
            const { cmp, pct } = l.params;
            if (cmp === 'gte' && pct >= 0) return `今天漲 ${pct}% 以上`;
            if (cmp === 'lte' && pct <= 0) return `今天跌 ${Math.abs(pct)}% 以上`;
            return `今天漲跌幅${cmp === 'gte' ? '高於' : '低於'} ${pct}%`;
        }
        case 'bookLevel': return `${priceText(l.params.price)} 元的${bookWord(l.params.book)}${l.params.cmp === 'gte' ? '至少' : '剩'} ${fmtInt(l.params.volume)} 張${l.params.cmp === 'gte' ? '' : '以下'}${hold(l.params.holdSec)}`;
        case 'bookDrop': return `${priceText(l.params.price)} 元的${bookWord(l.params.book)}在 ${l.params.windowSec} 秒內減少 ${l.params.dropPct}% 以上（原本至少 ${fmtInt(l.params.minBase)} 張）`;
        case 'bookRatio': return `五檔委買是委賣的 ${l.params.ratio} 倍${l.params.cmp === 'gte' ? '以上' : '以下'}${hold(l.params.holdSec)}`;
        case 'dayExtreme': return l.params.extreme === 'high' ? '創今天新高' : '創今天新低';
        case 'flatten': return `到了 ${l.params.time}`;
        case 'atTime': return `到了 ${Number(taipeiDate(l.params.at).slice(5, 7))}/${Number(taipeiDate(l.params.at).slice(8))} ${taipeiTime(l.params.at)}`;
        case 'dayVolume': return `今天總量達 ${fmtInt(l.params.volume)} 張`;
        default: return '這個頁面還不認得的條件，請重新整理頁面';
    }
}
export const rulesText = (leaves: readonly Leaf[]): string => leaves.map(leafText).join('，而且').replace(/而且(?=\d)/g, '而且 ');

/** 目前值（單位依條件） */
export function observedText(l: Leaf, r: LeafResult | undefined): string {
    if (!r || r.observed === null) return '—';
    const v = r.observed;
    switch (l.kind) {
        case 'price':
        case 'dayExtreme': return `${priceText(v)} 元`;
        case 'changePct':
        case 'bookDrop': return `${v > 0 && l.kind === 'changePct' ? '+' : ''}${formatNumber(v, 'en-US', { maximumFractionDigits: 2 })}%`;
        case 'bookLevel':
        case 'dayVolume': return `${fmtInt(v)} 張`;
        case 'bookRatio': return `${formatNumber(v, 'en-US', { maximumFractionDigits: 2 })} 倍`;
        case 'flatten':
        case 'atTime': return v > 1e11 ? taipeiTime(v) : '—';
        default: return String(v);
    }
}

/** 「還有 2 天 3 小時」「還有 1 小時 5 分」 */
function leftText(ms: number): string {
    const min = Math.floor(ms / 60_000);
    if (min < 1) return '還有不到 1 分鐘';
    const [d, h, m] = [Math.floor(min / 1440), Math.floor(min / 60) % 24, min % 60];
    return `還有 ${(d > 0 ? [d && `${d} 天`, h && `${h} 小時`] : [h && `${h} 小時`, m && `${m} 分`]).filter(Boolean).join(' ')}`;
}
const smallText = (v: number): string => (v < 0.01 ? '不到 0.01' : ` ${priceText(v)}`);

/** 離成立還差多少；只有單純又算得準的條件才有 */
function gapText(l: Leaf, v: number): string | null {
    switch (l.kind) {
        case 'price': {
            const gap = l.params.mode === 'touchGte' || l.params.mode === 'crossUp' ? l.params.price - v : v - l.params.price;
            const pct = v > 0 ? formatNumber((gap / v) * 100, 'en-US', { maximumFractionDigits: 1 }) : '0';
            return gap > 0 ? `還差${smallText(gap)} 元${pct === '0' ? '' : `（${pct}%）`}` : null;
        }
        case 'changePct': {
            const gap = l.params.cmp === 'gte' ? l.params.pct - v : v - l.params.pct;
            return gap > 0 ? `還差${smallText(gap)} 個百分點` : null;
        }
        case 'dayVolume': return l.params.volume > v ? `還差 ${fmtInt(l.params.volume - v)} 張` : null;
        case 'bookLevel': {
            const gap = l.params.cmp === 'gte' ? l.params.volume - v : v - l.params.volume;
            return gap > 0 ? `還${l.params.cmp === 'gte' ? '差' : '多'} ${fmtInt(gap)} 張` : null;
        }
        default: return null;
    }
}

/**
 * 清單用的「現在 1,000 元，還差 50 元（5%）」；沒有值、或這種條件算不準時回 null，不猜。
 * 值一律是引擎判斷條件時用的那一個（每次讀清單帶回來），這裡不訂閱行情。
 * current：清單是現在的、引擎有在運作；不是時只寫上次的值，不算距離。
 * judging：這一筆正在判斷；不是時（已觸發、待確認、暫停…）條件到了也不會動作，不算距離。
 */
export function leafNowText(l: Leaf, r: LeafResult | undefined, current: boolean, judging: boolean, now: number): string | null {
    if (!r) return null;
    if (l.kind === 'atTime' || l.kind === 'flatten') {
        const at = l.kind === 'atTime' ? l.params.at : taipeiEpoch(taipeiDate(now), l.params.time);
        return current && judging && r.value === 'false' && at !== null && at > now ? leftText(at - now) : null;
    }
    if (r.observed === null || !['price', 'changePct', 'dayVolume', 'bookLevel'].includes(l.kind)) return null;
    // 無法判斷時（行情中斷、五檔太久沒更新）值是之前留下的；只有「等價格先回到另一側」的值是現在的
    if (!current || (r.value === 'unknown' && r.reason !== 'waitOtherSide')) return `上次 ${observedText(l, r)}`;
    const gap = judging && r.value === 'false' ? gapText(l, r.observed) : null;
    return `現在 ${observedText(l, r)}${gap ? `，${gap}` : ''}`;
}

const LEAF_LABEL: Partial<Record<Leaf['kind'], string>> = { price: '成交價', changePct: '漲跌幅', dayVolume: '今天總量', atTime: '時間', flatten: '時間' };
/**
 * 一個條件單的目前值，一個條件一行。好幾個條件、或看的是別的商品時，前面寫是哪一個。
 * 只有監看中、沒有全部暫停、還沒送過委託的才寫離成立多遠（同引擎 evaluatePlan 會判斷的）
 */
export function planNowLines({ plan, leaves, intents }: PlanView, current: boolean, pausedAll: boolean, now: number): string[] {
    const all = plan.rule.all;
    const judging = plan.status === 'armed' && !pausedAll && intents.length === 0;
    return all.flatMap(l => {
        const text = leafNowText(l, leaves.find(r => r.leafId === l.id), current, judging, now);
        if (text === null) return [];
        const other = l.contract.code !== plan.contract.code ? `${nameOf(l.contract)} ` : '';
        return [other || all.length > 1 ? `${other}${LEAF_LABEL[l.kind] ?? ''}${l.kind === 'bookLevel' ? `${priceText(l.params.price)} 元${bookWord(l.params.book)}` : ''}：${text}` : text];
    });
}

export function leafStateText(r: LeafResult | undefined): string {
    if (!r) return '還沒有資料';
    if (r.value === 'true') return r.askFirst ? '已成立，但要先問你' : '已成立';
    return r.value === 'false' ? '還沒成立' : '目前無法判斷';
}

// ---- 動作、委託 ----
// mask：遮蔽金額時數量改成遮罩；只有清單與詳細會傳，預覽與確認不傳。

const qtyText = (n: number, mask: boolean) => maskMoney(fmtInt(n), mask);

export function actionPriceText(a: Pick<Action, 'price' | 'side'>): string {
    const p = a.price;
    switch (p.kind) {
        case 'market': return '市價';
        case 'fixed': return `限價 ${priceText(p.price)} 元`;
        case 'limitUp': return '漲停價';
        case 'limitDown': return '跌停價';
        case 'limitOffset': {
            const base = { trigger: '觸發時的價格', last: '最新價', bid1: '最高買價', ask1: '最低賣價' }[p.base];
            return p.ticks === 0 ? `限價：${base}` : `限價：${base}${p.ticks > 0 ? '加' : '減'} ${Math.abs(p.ticks)} 檔`;
        }
    }
}
export const quantityText = (a: Pick<Action, 'quantity' | 'lot'>, mask = false): string =>
    (a.quantity === 'allClosable' ? '全部可賣的張數' : `${qtyText(a.quantity, mask)} ${a.lot === 'Common' ? '張' : a.lot === 'IntradayOdd' ? '股' : '口'}`);
export const sideQuantityText = (a: Action, mask = false): string => `${sideWord(a.side)}${a.quantity === 'allClosable' ? '' : ' '}${quantityText(a, mask)}`;
export const actionText = (a: Action, mask = false): string => `${sideQuantityText(a, mask)}・${actionPriceText(a)}`;

const TIF_TEXT = { ROD: '當天有效', IOC: '沒成交的部分立即取消', FOK: '不能全部成交就取消' } as const;
export function orderText(o: ResolvedOrder, mask = false): string {
    const unit = o.lot === 'Common' ? '張' : o.lot === 'IntradayOdd' ? '股' : '口';
    return `${sideWord(o.side)} ${nameOf(o.contract)} ${qtyText(o.quantity, mask)} ${unit}・${o.priceType === 'MKT' ? '市價' : `限價 ${priceText(o.price)} 元`}・${TIF_TEXT[o.tif]}`;
}

export interface GuardRow { key: 'min' | 'max'; label: string; value: string; auto: boolean }
/** 實際生效的價格範圍；auto：系統自動加上或收窄的，不是使用者填的 */
export function guardRows({ action, inputGuard }: Pick<Plan, 'action' | 'inputGuard'>, entryGuardPct: number | null): GuardRow[] {
    const entry = action.intent === 'entry';
    return (['min', 'max'] as const).map(key => {
        const label = key === 'min' ? '最低價' : '最高價';
        const v = action.guard[key];
        const mine = inputGuard[key];
        if (v === null) {
            // 沒有到價條件的進場單：觸發時才依當時的價格算出範圍
            const near = entryGuardPct === null ? '觸發時的價格附近' : `觸發時的價格${key === 'min' ? '減' : '加'} ${entryGuardPct}%`;
            return { key, label, value: entry ? `${near}（系統自動加）` : '不限', auto: entry };
        }
        const auto = v !== mine;
        return { key, label, value: `${priceText(v)} 元${!auto ? '' : mine === null ? '（系統自動加）' : `（系統收窄，你填的是 ${priceText(mine)} 元）`}`, auto };
    });
}
export const FLATTEN_ONCE_TEXT = '收盤前出清只會觸發一次：第一個到時間的交易日賣出後就結束，不會每天重複。之後又買進的，要重新設定。';

/** 標籤已寫「期限」的欄位用；短到大字小螢幕也不擠壓標籤 */
export function untilText(v: Validity, now: number): string {
    return `${taipeiDate(v.endAt) === taipeiDate(now) ? '今天 ' : ''}${whenText(v.endAt, now)}`;
}

export function validityText(v: Validity, now: number): string {
    return `有效到 ${whenText(v.endAt, now)}${v.kind === 'today' ? '（只有今天）' : ''}`;
}

/** 一筆送出紀錄目前的結果 */
export function intentText(i: SendIntent, mask = false): string {
    const p = i.progress;
    const unit = i.order.lot === 'Common' ? '張' : i.order.lot === 'IntradayOdd' ? '股' : '口';
    switch (i.dispatch) {
        case 'prepared': return '準備送出';
        case 'dispatchStarted': return '送出中，等待券商回應';
        case 'refused': return '券商拒絕';
        case 'notSent': return '沒有送出';
        case 'unknown': return '結果不明，委託可能已成立';
        case 'closedNotSent': return '你已結案：沒有送出';
        case 'shadow': return '測試模式：沒有送單';
        case 'accepted': {
            const filled = `成交 ${qtyText(p.filled, mask)}／${qtyText(i.order.quantity, mask)} ${unit}`;
            if (!p.terminal) return p.reserved ? `被收成預約單・${filled}` : `委託中・${filled}`;
            const end = { filled: '全部成交', cancelled: '已刪單', refusedLater: '收單後被拒絕', expired: '收盤失效' }[p.terminalKind ?? 'cancelled'];
            return p.terminalKind === 'filled' ? end : `${end}・${filled}`;
        }
    }
}
export function candidateText(r: OrderRow, now: number): string {
    return `${r.placedAt ? `${whenText(r.placedAt, now)} ` : ''}${sideWord(r.side)} ${r.code} ${r.price > 0 ? `${priceText(r.price)} 元` : '市價'} ${fmtInt(r.quantity)} ${r.lot === 'Common' ? '張' : '股'}・已成交 ${fmtInt(r.filled)}`;
}
/** 引擎送出、還在場上、可以刪的委託 */
export const canCancelIntent = (i: SendIntent): boolean => i.dispatch === 'accepted' && !i.progress.terminal;

// ---- 分組 ----

export type PlanGroup = 'attention' | 'watching' | 'ended';

export function planGroup(v: PlanView): PlanGroup {
    const { plan, intents } = v;
    if (plan.status === 'needsConfirm' || plan.alert) return 'attention';
    if (intents.some(i => i.dispatch === 'unknown' || (i.progress.reserved && !i.progress.terminal))) return 'attention';
    if (reasonNeedsAction(plan.reason)) return 'attention';
    return isEnded(plan.status) ? 'ended' : 'watching';
}
export function groupPlans(plans: readonly PlanView[]): Record<PlanGroup, PlanView[]> {
    const out: Record<PlanGroup, PlanView[]> = { attention: [], watching: [], ended: [] };
    for (const v of plans) if (v.plan.status !== 'draft') out[planGroup(v)].push(v);
    for (const g of Object.values(out)) g.sort((a, b) => b.plan.updatedAt - a.plan.updatedAt);
    return out;
}

export function planStatusText(p: Pick<Plan, 'status' | 'result'>): string {
    if (p.status === 'done' && p.result) return DONE_RESULT_LABEL[p.result] ?? PLAN_STATUS_LABEL.done;
    return PLAN_STATUS_LABEL[p.status] ?? p.status;
}

// src/mobile/lib/close-refusal.ts — 平倉送出成功之後才被券商退回：直接說「平倉沒有成功」
//
// - 只管手機平倉面板與多選市價出清送出的現股賣出與期貨（position-close.ts 的 executeClose）。
//   融資、融券、當沖先賣的回補與選擇權沿用一般的「委託失敗」通知。
// - 被拒從兩處得知：委託回報，或委託清單上的狀態（回報漏收、頁面在背景被系統丟掉時）。同一筆只說一次：
//   一般的委託失敗通知、通知中心的那一則與離開期間的整理都讓給這裡（order-notice-claim.ts、away-summary.ts）。
// - 「部位還在」要在被拒之後重新讀過持倉、數量也對得上才說；讀不到、待對帳，或同一檔剛有別的平倉成交時，只說「請看持倉確認」。
// - 畫面看不到或正在重新同步時先等，回來再說。送出的平倉記在 localStorage（只有雜湊與時間，沒有帳號、商品或委託編號）。
// - 只讀持倉與發通知，沒有任何送單、改單或刪單；要不要再平一次由使用者決定。

import { orderQtyUnit, isOddLot, SHARES_PER_LOT } from '../../lib/odd-lot';
import { isOrderRefused, isRefusalReport } from '../../lib/order-refusal';
import { describeOrderReport, isExchangeReturn, type OrderEventReport, type OrderReport } from '../../lib/order-report';
import { secretMoney } from '../../lib/privacy';
import { isUnidentified, orderRowId } from '../../lib/shared-order';
import { notify, type AppNotice } from '../../lib/trade';
import { maskIdentifiers } from '../../lib/trade-mutations';
import { getTradingState, retryPositions, subscribeTradingState, type TradingState } from '../../lib/trading-state';
import type { AccountedTrade, Trade } from '../../lib/types/order';
import type { Account } from '../../lib/types/portfolio';
import { accountText, hashKey, orderMs, rowKey } from './away-summary';
import { replaceNotice, setOrderNoticeClaim } from './order-notice-claim';
import type { ClosePlan } from './position-close';
import { isStockPosition } from './position-text';
import { getResumeGate, subscribeResumeGate } from './resume-gate-runtime';

export const CLOSES_KEY = 'sj-mobile-closes-v1';
/** 送出後多久之內的被拒算這次平倉的（委託編號隔天會重複使用） */
export const CLOSE_TRACK_MS = 14 * 3_600_000;
/** 重讀持倉最多等多久，之後直接說明並請使用者看持倉 */
export const CLOSE_READ_WAIT_MS = 8_000;
/** 正在重新同步時最多等多久 */
export const CLOSE_SYNC_WAIT_MS = 30_000;
/** 同一檔剛有別的平倉成交：持倉可能還沒扣掉，不說部位還在 */
const RECENT_FILL_MS = 120_000;

interface Tracked {
    /** 委託列（帳戶＋委託編號）的雜湊 */
    key: string;
    /** 回報用：市場＋委託編號的雜湊 */
    ev: string;
    /** 同一次平倉（整張與零股兩筆是同一組） */
    group: string;
    at: number;
    env: string;
    refused?: boolean;
    told?: boolean;
}

let closes: Tracked[] = [];
/** 這一頁收到的被拒回報（不儲存） */
const reports = new Map<string, OrderReport>();
interface Sending { market: 'stock' | 'futures'; codes: string[]; action: string; held: { ev: OrderReport; show: () => void; at: number }[] }
const sending = new Set<Sending>();

function save(): void {
    try {
        if (closes.length) localStorage.setItem(CLOSES_KEY, JSON.stringify(closes));
        else localStorage.removeItem(CLOSES_KEY);
    } catch {
        // 無法寫入：頁面被丟掉後就由離開期間的整理說明
    }
}
function load(): void {
    try {
        const rows: unknown = JSON.parse(localStorage.getItem(CLOSES_KEY) ?? '[]');
        if (!Array.isArray(rows)) return;
        const valid = (rows as Tracked[]).filter(c => c && typeof c.key === 'string' && typeof c.ev === 'string' && typeof c.group === 'string' && Number.isFinite(c.at) && typeof c.env === 'string');
        closes = [...valid.filter(c => !closes.some(x => x.key === c.key)), ...closes];
    } catch {
        // 壞掉的紀錄不用
    }
}
const live = (c: Tracked) => Date.now() - c.at < CLOSE_TRACK_MS;
const eventKey = (market: string, id: string) => hashKey(`${market}|${id}`);

// ---- 送出 ----

/** 這次平倉要不要由這裡說明：現股賣出與期貨 */
const tracks = (plan: ClosePlan) => (plan.kind === 'stock' ? !plan.orderCond && plan.action === 'Sell' : plan.contract.security_type === 'FUT');

export interface CloseWatch {
    /** 即將送出：之後收到的回報先保留，等券商的回應出來才知道是不是這一筆 */
    sending(): void;
    sent(trades: readonly (Trade | undefined)[]): void;
    /** 送出流程結束（成功或失敗都要呼叫）：不是這次平倉的回報照常顯示 */
    done(): void;
}

/** 這裡只負責說明：自己出錯時不能讓已送出的平倉變成失敗，也不能擋住送出 */
const quiet = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { try { run(...args); } catch (error) { console.warn('close-refusal', error); } };

export function watchClose(plan: ClosePlan): CloseWatch | null {
    if (!tracks(plan)) return null;
    const { account, contract, action } = plan;
    const market = plan.kind === 'futures' ? 'futures' : 'stock';
    const mine: Sending = { market, codes: [contract.code, contract.target_code ?? ''].filter(Boolean), action, held: [] };
    return {
        sending: () => { sending.add(mine); },
        sent: quiet((trades: Parameters<CloseWatch['sent']>[0]) => {
            const group = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const rows = trades.flatMap(t => (t?.order ? [{ ...t, account } as AccountedTrade] : [])).filter(t => !isUnidentified(t));
            if (!rows.length) return;
            const env = getTradingState().ordersSnapshotEnv ?? '';
            const keys = rows.map(rowKey);
            closes = [
                ...closes.filter(c => live(c) && !keys.includes(c.key)),
                ...rows.map((t, i): Tracked => ({ key: keys[i]!, ev: eventKey(market, t.order.id), group, at: Date.now(), env })),
            ];
            save();
        }),
        done: quiet(() => {
            sending.delete(mine);
            for (const { ev, show, at } of mine.held.splice(0)) quiet(() => { if (!claimReport(ev, show, at)) show(); })();
            scan();
        }),
    };
}

// ---- 得知被拒 ----

/** at：收到回報的時間（保留過的不是現在），通知紀錄裡的那一則以這個時間對上 */
function claimReport(ev: OrderEventReport, show: () => void, at = Date.now()): boolean {
    if (ev.kind !== 'order' || !(isRefusalReport(ev) || isExchangeReturn(ev))) return false;
    const close = ev.id ? closes.find(c => live(c) && c.ev === eventKey(ev.market, ev.id)) : undefined;
    if (close) {
        const d = describeOrderReport(ev);
        replaceNotice(d.title, d.lines.map(l => l.text).join(' ｜ '), at);
        if (!close.refused) {
            close.refused = true;
            save();
        }
        reports.set(close.key, ev);
        pump();
        return true;
    }
    const maybe = [...sending].find(s => s.market === ev.market && s.codes.includes(ev.code) && (!ev.action || s.action === ev.action));
    if (!maybe) return false;
    maybe.held.push({ ev, show, at });
    return true;
}

const sameEnv = (c: Tracked, s: TradingState) => !c.env || !s.ordersSnapshotEnv || c.env === s.ordersSnapshotEnv;
/** 委託清單上的這一筆；編號隔天可能重複使用，委託時間差太多就是另一筆 */
const rowOf = (c: Tracked, s: TradingState) => s.trades.find(t => {
    if (isUnidentified(t) || rowKey(t) !== c.key) return false;
    const placed = orderMs(t);
    return !placed || Math.abs(placed - c.at) < 600_000;
});

/** 委託清單顯示被拒的平倉（回報漏收，或離開期間發生） */
function scan(): void {
    const s = getTradingState();
    let found = false;
    for (const c of closes) {
        if (c.refused || !live(c) || !sameEnv(c, s)) continue;
        const t = rowOf(c, s);
        if (t && isOrderRefused(t)) c.refused = found = true;
    }
    if (found) save();
    pump();
}

/** 這筆委託的被拒由這裡說明（離開期間的整理不重複列） */
export function closeRefusalTells(t: AccountedTrade): boolean {
    const s = getTradingState();
    return closes.some(c => live(c) && sameEnv(c, s) && c.key === rowKey(t) && rowOf(c, s) !== undefined);
}

// ---- 說明 ----

let started = false;
let telling = false;
let waitingSince: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** 延後到同一輪事件之後：回到前景時 ResumeGate 先進入 resyncing，同時被退回的幾筆也一起讀 */
function pump(): void {
    if (!started || !closes.some(c => c.refused && !c.told)) return;
    clearTimeout(timer);
    timer = setTimeout(evaluate, 0);
}

function evaluate(): void {
    if (!started || telling || hidden()) { waitingSince = null; return; }
    const s = getTradingState();
    const ready = closes.filter(c => c.refused && !c.told && live(c) && sameEnv(c, s) && (reports.has(c.key) || rowOf(c, s)));
    if (!ready.length) { waitingSince = null; return; }
    // 回到前景正在重新同步：等它讀完；太久就不再等
    waitingSince ??= Date.now();
    const left = waitingSince + CLOSE_SYNC_WAIT_MS - Date.now();
    if (getResumeGate().state === 'resyncing' && left > 0) {
        timer = setTimeout(evaluate, left);
        return;
    }
    waitingSince = null;
    telling = true;
    void tell(new Set(ready.map(c => c.group))).catch(() => undefined).finally(() => { telling = false; pump(); });
}

/** 這時已知被退回的幾次平倉只讀一次持倉，各說一則 */
async function tell(groups: ReadonlySet<string>): Promise<void> {
    const askedAt = Date.now();
    const known = new Set(closes.filter(c => c.refused && groups.has(c.group)));
    const syncing = getResumeGate().state === 'resyncing';
    await Promise.race([retryPositions().catch(() => undefined), sleep(CLOSE_READ_WAIT_MS)]);
    // 讀取期間又切到背景：使用者看不到，回來再讀一次再說
    if (!started || hidden()) return;
    // 讀取期間離開過、回來正在重新同步：這次讀到的可能不完整，等同步完再讀
    if (!syncing && getResumeGate().state === 'resyncing') return;
    const s = getTradingState();
    const q = s.queries.positions;
    const fresh = q.updatedAt !== null && q.updatedAt >= askedAt && !q.error && !q.needsReconcile;
    for (const group of groups) {
        const legs = closes.filter(c => c.group === group);
        // 讀取期間同一次平倉的另一筆也被退回：下一次讀完再一起說
        if (legs.some(c => c.refused && !c.told && !known.has(c))) continue;
        const refused = legs.filter(c => c.refused && !c.told).map(c => ({ row: rowOf(c, s), ev: reports.get(c.key) }));
        // 只從委託清單得知、讀取期間那一列又不見了（例如切換環境）：先不算說過，再看到時再說
        if (refused.every(r => !r.row && !r.ev)) continue;
        for (const c of legs) if (c.refused) c.told = true;
        save();
        const notice = closeRefusalNotice(refused, legs.every(c => c.refused), fresh ? s : null);
        if (notice) notify(notice);
    }
}

interface Refused { row?: AccountedTrade; ev?: OrderReport }

/** state：被拒之後重新讀過的持倉；沒有讀到時為 null */
export function closeRefusalNotice(refused: readonly Refused[], whole: boolean, state: Pick<TradingState, 'positions' | 'trades'> | null): AppNotice | null {
    const lines = refused.flatMap(r => { const line = refusedLine(r); return line ? [line] : []; });
    if (!lines.length) return null;
    const partly = !whole || refused.some(r => (r.row?.status.deal_quantity ?? 0) > 0);
    const held = state !== null && stillHeld(refused, state);
    return {
        kind: 'err',
        title: partly ? '有一部分平倉沒有成功' : held ? '平倉沒有成功，部位還在' : '平倉沒有成功',
        body: `${lines.join('；')}。${held ? (partly ? '這部分的部位還在。' : '') : '請看持倉確認。'}`,
    };
}

function refusedLine({ row, ev }: Refused): string | null {
    const c = row?.contract;
    const code = c?.code || ev?.code;
    if (!code) return null;
    const name = (c?.name || ev?.name || '').trim();
    const action = row?.order.action ?? ev?.action;
    // 退單回報的數量是 0，用委託清單上的
    const quantity = row?.order.quantity ?? (ev && !isExchangeReturn(ev) ? ev.quantity : 0);
    const unit = orderQtyUnit(ev ? ev.market === 'futures' : row?.account?.account_type === 'F', row?.order.order_lot ?? ev?.orderLot);
    const what = [name && name !== code ? `${name} ${code}` : code, action === 'Buy' ? '買進' : action === 'Sell' ? '賣出' : '', quantity > 0 ? `${secretMoney(quantity.toLocaleString('en-US'))} ${unit}` : ''].filter(Boolean).join(' ');
    const said = (ev?.opMsg || row?.status.msg || '').trim().replace(/。$/, '');
    const errorCode = String(ev?.opCode || row?.status.status_code || '').trim();
    const why = said ? secretQuantities(maskIdentifiers(said)) : errorCode && errorCode !== '00' ? `代碼 ${errorCode}` : '';
    return why ? `${what}：券商回覆「${why}」` : `${what}：券商沒有說明原因`;
}
const secretQuantities = (text: string) => text.replace(/\d[\d,.]*(?=\s*(?:張|股(?!票)|口))/g, n => secretMoney(n));

const sameAccount = (a: Pick<Account, 'account_type' | 'broker_id' | 'account_id'> | undefined, b: typeof a) => !!a && !!b && accountText(a) === accountText(b);

/** 持倉還有這次沒平掉的數量，而且沒有理由懷疑這份持倉還沒更新 */
function stillHeld(refused: readonly Refused[], s: Pick<TradingState, 'positions' | 'trades'>): boolean {
    const row = refused[0]?.row;
    const account = row?.account ?? row?.order.account;
    if (!row || !account || refused.some(r => !r.row)) return false;
    const stock = account.account_type !== 'F';
    const codes = [row.contract.code, row.contract.target_code].filter(Boolean);
    const held = s.positions.filter(p => sameAccount(p.account, account) && codes.includes(p.code)
        && p.direction === (row.order.action === 'Sell' ? 'Buy' : 'Sell') && (isStockPosition(p) ? stock && (p.cond || 'Cash') === 'Cash' : !stock));
    if (held.some(p => p.reconcileReason || p.doubtful)) return false;
    const mine = new Set(refused.map(r => orderRowId(r.row!)));
    const recent = Date.now() - RECENT_FILL_MS;
    if (s.trades.some(t => !mine.has(orderRowId(t)) && sameAccount(t.account ?? t.order.account, account) && t.order.action === row.order.action
        && (codes.includes(t.contract.code) || codes.includes(t.contract.target_code ?? '')) && t.status.deal_quantity > 0
        && !((t.status.deals ?? []).length > 0 && t.status.deals.every(d => d.ts > 0 && d.ts * 1000 < recent)))) return false;
    const need = refused.reduce((n, { row: r }) => n + (r!.order.quantity - (r!.status.deal_quantity || 0)) * (stock && !isOddLot(r!.order.order_lot) ? SHARES_PER_LOT : 1), 0);
    return need > 0 && held.reduce((n, p) => n + p.quantity, 0) >= need;
}

/** 開始監看；回傳停止函式 */
export function startCloseRefusals(): () => void {
    load();
    closes = closes.filter(live);
    started = true;
    setOrderNoticeClaim(claimReport);
    const offTrading = subscribeTradingState(scan);
    const offGate = subscribeResumeGate(pump);
    const onVisibility = () => {
        // 離開後回來重新算等待時間
        if (hidden()) waitingSince = null;
        pump();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    scan();
    return () => {
        started = false;
        clearTimeout(timer);
        setOrderNoticeClaim(null);
        offTrading();
        offGate();
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
}

export function resetCloseRefusalForTest(): void {
    clearTimeout(timer);
    closes = [];
    reports.clear();
    sending.clear();
    telling = false;
    waitingSince = null;
}

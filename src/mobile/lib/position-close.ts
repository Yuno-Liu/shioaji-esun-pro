// src/mobile/lib/position-close.ts — 平倉的檢查、可平倉數量與送出（持倉頁、交易頁共用；原本在 routes/positions-page.tsx）
//
// - closePlanFor：這筆持倉怎麼平（帶 pick 時為使用者選的數量與限價）；不能平回原因字串，不得送出。
// - closableOf：現在最多能平多少＝持倉數量 − 場上同方向、會平掉這筆的委託。看得到的委託一律扣掉；
//   委託還沒確認時（ordersKnown＝false）場上可能還有沒列出來的，畫面說明。
// - executeClose：呼叫 src/lib 送出，lib 內部開確認面板。市價同以往；限價是一筆限價 ROD 委託（整張或盤中零股，不混送）。
//   帶 stillOpen 時（平倉面板）：先等環境確認好，再看面板還在不在；已經離開就不送，也不會出現確認面板。
// - assertStillClosable：真正送出前重讀持倉與委託，數量超過現在可平的就不送。

import { canTrade } from '../../lib/account-tradable';
import { contractMarket, isWarrantContract } from '../../lib/contract-market';
import { isOddLot, SHARES_PER_LOT } from '../../lib/odd-lot';
import { esunStockLegProblem } from '../../lib/order-route';
import { captureServerMode } from '../../lib/server-info-store';
import { ensureServerMode } from '../../lib/server-mode-ready';
import { creditExitLabel, stockExitFor, type CreditExitCond } from '../../lib/stock-exit-cond';
import { placeQuickOrder, placeStockExitByShares } from '../../lib/trade';
import { getTradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { AccountedTrade, Action, Trade } from '../../lib/types/order';
import type { Account, AccountedPosition } from '../../lib/types/portfolio';
import { remainingWorkingOrderQuantity } from '../../lib/working-order-quantity';
import { accountKeyOf } from '../components/position-metrics';
import { watchClose } from './close-refusal';
import { notStarted } from './errors';
import { fmtInt, fmtSharesBoth, fmtStockLots, formatToTick } from './num-format';
import { isStockPosition } from './position-text';
import { resumeAllowsNewOrders } from './resume-gate';
import { assertResumeReady, getResumeGate, type ResumeGateSnapshot } from './resume-gate-runtime';
import { assertNoEnvSwitch, beginOrderDispatch } from './trading-activity';

export const CLOSE_TEXT = {
    notLive: '行情／交易連線未就緒，暫停平倉',
    resyncing: '回到前景後正在重新同步行情與委託，暫停平倉',
    staleData: '委託／持倉資料可能過期：請按「重試同步」，或勾選「我了解委託／持倉資料可能過期」後再平倉',
    resumeFailed: '連線未恢復，暫停平倉；請重新整理頁面',
    noAccount: '持倉帳戶歸屬不明，未送出委託',
    accountNotTradable: '持倉帳戶目前不可交易（未簽署）',
    marketMismatch: '持倉單位與帳戶市場不符，未送出委託',
    badQuantity: '持倉數量或方向不明，未送出委託',
    reconciling: '此持倉待對帳，請先更新持倉再平倉；未送出委託',
    doubtful: '持倉可能還沒扣掉剛才的成交，平倉前請先核對數量',
    noContract: '商品資料（含漲跌停價）尚未載入，暫時無法平倉',
    contractMismatch: '商品與持倉帳戶市場不符，未送出委託',
    warrantOddLot: '權證沒有零股，未滿一張的部分無法平倉，未送出委託',
    noLimits: '漲跌停價未知，暫時無法平倉',
    gone: '這筆持倉已不在清單中（可能已平倉或已更新）',
    closeSent: '平倉委託已送出',
    closeNotSent: '平倉委託未送出',
    cancelled: '已取消',
    batchRunning: '多選市價出清進行中，請等完成後再平倉',
    dispatchBusy: '另一筆平倉或下單仍在送出中（含全部／批次刪單），請等完成後再平倉',
    pickQuantity: '數量須為正整數',
    pickOver: '數量超過目前可平倉的數量',
    pickWholeLots: '融資、融券與權證只能整張平倉',
    limitMixed: '限價一次只送一筆委託，整張和零股要分開平倉：請改成整張，或改成 999 股以內',
    noRoom: '目前沒有可平倉的數量：場上同方向的委託已經佔用，請先刪單或改單',
    ordersUnknown: '委託資料還沒確認：只扣掉目前看得到的委託，場上可能還有其他委託',
    unitGone: '可平倉的數量變了，原本選的單位不能用了；請重新選數量',
    changed: '現在可平倉的數量不夠（場上可能有同方向的委託），這筆沒有送出；請核對數量後再按一次',
    priceExpired: '確認期間重新同步過行情，限價可能過期，這筆沒有送出',
    left: '還沒確認就離開了這個頁面，這筆沒有送出',
} as const;

/** 列的識別（不含數量：數量變動時說明面板跟著顯示最新值） */
export function positionKey(p: AccountedPosition): string {
    return `${holdingKey(p)}|${p.id}`;
}

/** 同帳戶、同商品、同方向、同條件（不看 id：重新查詢後 id 可能重編） */
function holdingKey(p: AccountedPosition): string {
    const cond = isStockPosition(p) ? p.cond ?? '' : '';
    return `${accountKeyOf(p.account)}|${p.code}|${p.direction}|${cond}`;
}

/** ResumeGate／連線不允許平倉的原因；允許時回傳 null */
export function closeGateProblem(live: boolean, gate: Pick<ResumeGateSnapshot, 'state' | 'staleAcknowledged'>): string | null {
    if (!live) return CLOSE_TEXT.notLive;
    if (resumeAllowsNewOrders(gate.state, gate.staleAcknowledged)) return null;
    if (gate.state === 'resyncing') return CLOSE_TEXT.resyncing;
    if (gate.state === 'stale-data') return CLOSE_TEXT.staleData;
    return CLOSE_TEXT.resumeFailed;
}

/** limit：限價平倉的價格；沒有＝市價 */
export type ClosePlan = { limit?: number } & (
    | { kind: 'stock'; account: Account; contract: ContractInfo; action: Action; shares: number; orderCond?: CreditExitCond }
    | { kind: 'futures'; account: Account; contract: ContractInfo; action: Action; lots: number });

/** 使用者選的內容：股票為股數、期權為口數 */
export interface ClosePick {
    quantity: number;
    limit?: number;
}

/**
 * 平倉方式（只作送出前的檢查與說明；真正的規則仍由 src/lib 在送出時再驗一次）。沒有 pick＝全部、市價。
 * 不支援回原因字串（不得送出）。持倉帳戶不得以目前選取帳戶補猜。
 */
export function closePlanFor(p: AccountedPosition, contract: ContractInfo | undefined, pick?: ClosePick): ClosePlan | string {
    const account = p.account;
    if (!account || !account.broker_id || !account.account_id || !['S', 'F'].includes(account.account_type)) return CLOSE_TEXT.noAccount;
    // 成交尚未確認是否已計入這筆持倉（上游 v0.1.62）：數量不可信，更新持倉前不平倉（同桌面 blockIfReconciling）
    if (p.reconcileReason) return CLOSE_TEXT.reconciling;
    if (!canTrade(account)) return CLOSE_TEXT.accountNotTradable;
    const stock = isStockPosition(p);
    if ((stock ? 'S' : 'F') !== account.account_type) return CLOSE_TEXT.marketMismatch;
    if (!Number.isSafeInteger(p.quantity) || p.quantity <= 0 || (p.direction !== 'Buy' && p.direction !== 'Sell')) return CLOSE_TEXT.badQuantity;
    const quantity = pick?.quantity ?? p.quantity;
    const pickProblem = !Number.isSafeInteger(quantity) || quantity <= 0 ? CLOSE_TEXT.pickQuantity : quantity > p.quantity ? CLOSE_TEXT.pickOver : null;
    const limit = pick?.limit === undefined ? {} : { limit: pick.limit };
    if (stock) {
        const exit = stockExitFor(p.direction, p.cond, p.quantity);
        if (typeof exit === 'string') return exit;
        if (!contract) return CLOSE_TEXT.noContract;
        // 權證與股票同一條下單路徑（lib contractMarket：STK、WRT 都是證券市場）；權證沒有零股，lib 送出前也會再擋
        if (contractMarket(contract.security_type) !== 'S') return CLOSE_TEXT.contractMismatch;
        // 權證以 lib isWarrantContract 判斷（SDK 1.7 以前可能標成 STK，看代號；同 lib placeStockExitByShares）
        const warrant = isWarrantContract(contract);
        if (warrant && p.quantity % SHARES_PER_LOT !== 0) return CLOSE_TEXT.warrantOddLot;
        if (pickProblem) return pickProblem;
        const odd = quantity % SHARES_PER_LOT;
        if (odd !== 0 && (warrant || exit.orderCond)) return CLOSE_TEXT.pickWholeLots;
        if (pick?.limit !== undefined && odd !== 0 && quantity > odd) return CLOSE_TEXT.limitMixed;
        // 整張以市價 IOC 送出、不用漲跌停價；只有零股腳以漲跌停價限價（同 lib placeStockExitByShares）。
        // 權證的合約資料沒有漲跌停價（lib resolveContract 回 0），整張平倉仍可送出。
        if (pick?.limit === undefined && odd !== 0 && (!(contract.limit_up > 0) || !(contract.limit_down > 0))) return CLOSE_TEXT.noLimits;
        // 玉山帳戶：照 lib 實際送出的各腳先用玉山規則檢查（例如權證、超過 499 張），在說明面板就說明原因，不等確認後才被拒
        const esunProblem = esunExitLegsProblem(account, contract, exit, quantity, pick?.limit);
        if (esunProblem) return esunProblem;
        return { kind: 'stock', account, contract, action: exit.exit, shares: quantity, ...(exit.orderCond ? { orderCond: exit.orderCond } : {}), ...limit };
    }
    if (!contract) return CLOSE_TEXT.noContract;
    if (contract.security_type !== 'FUT' && contract.security_type !== 'OPT') return CLOSE_TEXT.contractMismatch;
    if (pickProblem) return pickProblem;
    return { kind: 'futures', account, contract, action: p.direction === 'Buy' ? 'Sell' : 'Buy', lots: quantity, ...limit };
}

/**
 * 平倉各腳逐一以玉山規則檢查。市價＝整張市價 IOC＋信用條件、零股以漲跌停價限價 ROD 現股（同 lib placeStockExitByShares）；
 * 限價＝整張或零股一筆限價 ROD。永豐帳戶回 null（交給 lib 與券商）。
 */
export function esunExitLegsProblem(
    account: Account,
    contract: ContractInfo,
    exit: { exit: Action; orderCond?: CreditExitCond },
    shares: number,
    limit?: number,
): string | null {
    type Leg = Parameters<typeof esunStockLegProblem>[2];
    const lots = Math.floor(shares / SHARES_PER_LOT);
    const odd = shares % SHARES_PER_LOT;
    const legs: Leg[] = [];
    if (lots > 0) {
        legs.push({
            action: exit.exit, price: limit ?? 0, quantity: lots, order_lot: 'Common', order_cond: exit.orderCond ?? 'Cash',
            ...(limit === undefined ? { price_type: 'MKT', order_type: 'IOC' } : { price_type: 'LMT', order_type: 'ROD' }),
        });
    }
    if (odd > 0) legs.push({ action: exit.exit, price: limit ?? (exit.exit === 'Sell' ? contract.limit_down : contract.limit_up), quantity: odd, price_type: 'LMT', order_type: 'ROD', order_lot: 'IntradayOdd', order_cond: 'Cash' });
    for (const leg of legs) {
        const problem = esunStockLegProblem(account, contract, leg);
        if (problem) return problem;
    }
    return null;
}

// ---- 可平倉數量 ----

export type CloseUnit = '口' | '張' | '股';

export interface Closable {
    /** 同一筆持倉現在的數量（股票為股、期權為口） */
    held: number;
    /** 場上同方向、會平掉這筆的委託剩餘量 */
    working: number;
    /** 現在可平的數量 */
    room: number;
    /** 委託已確認；false 時場上可能還有沒列出來的委託（working 是目前看得到的） */
    ordersKnown: boolean;
}

type OrdersQuery = { updatedAt: number | null; needsReconcile?: boolean; error?: string | null } | undefined;

/** 這筆委託成交後會平掉這筆持倉的數量（股票換成股） */
function closingQuantity(p: AccountedPosition, t: AccountedTrade): number {
    const o = t.order;
    if (o.action !== (p.direction === 'Buy' ? 'Sell' : 'Buy') || accountKeyOf(t.account ?? o.account) !== accountKeyOf(p.account)) return 0;
    if (t.contract.code !== p.code && t.contract.target_code !== p.code) return 0;
    if (!isStockPosition(p)) return o.octype === 'New' ? 0 : remainingWorkingOrderQuantity(t);
    // 沒寫信用條件的委託分不出是哪一種：每一種都算占用（寧可少算可平量，和下單面板的 ticket-holding 一致）
    if ((o.order_cond && o.order_cond !== (p.cond || 'Cash')) || o.daytrade_short) return 0;
    return remainingWorkingOrderQuantity(t) * (isOddLot(o.order_lot) ? 1 : SHARES_PER_LOT);
}

/** 同一筆持倉現在的總數量：期貨同一商品可能分成多列，委託不分列，要一起算 */
export function heldOf(p: AccountedPosition, rows: readonly AccountedPosition[]): number {
    const key = holdingKey(p);
    return rows.reduce((s, r) => (holdingKey(r) === key && r.quantity > 0 ? s + r.quantity : s), 0);
}

/** held＝heldOf 的結果 */
export function closableOf(p: AccountedPosition, held: number, trades: readonly AccountedTrade[] | undefined, orders: OrdersQuery): Closable {
    const ordersKnown = !!orders && orders.updatedAt !== null && !orders.needsReconcile && !orders.error;
    const working = (trades ?? []).reduce((s, t) => s + closingQuantity(p, t), 0);
    return { held, working, room: Math.max(0, Math.min(p.quantity, held - working)), ordersKnown };
}

/** 可以選的單位；第一個是預設（可平數量是整張時用張，含零股時用股） */
export function closeUnitsOf(p: AccountedPosition, contract: ContractInfo | undefined, room: number): readonly CloseUnit[] {
    if (!isStockPosition(p)) return ['口'];
    if ((p.cond || 'Cash') !== 'Cash' || (contract && isWarrantContract(contract))) return ['張'];
    if (room < SHARES_PER_LOT) return room > 0 ? ['股'] : ['張'];
    if (room % SHARES_PER_LOT !== 0) return ['股', '張'];
    // 現股空單（當沖先賣）是整張部位，不拆成零股回補
    return p.direction === 'Sell' ? ['張'] : ['張', '股'];
}

export const closeQtyText = (p: AccountedPosition, quantity: number): string => (isStockPosition(p) ? fmtStockLots(quantity) : `${fmtInt(quantity)} 口`);
export const planQuantity = (plan: ClosePlan): number => (plan.kind === 'stock' ? plan.shares : plan.lots);
export const planQtyText = (plan: ClosePlan): string => (plan.kind === 'stock' ? fmtStockLots(plan.shares) : `${plan.lots} 口`);

/** 確認用：滿一張時張數與股數都寫（選的是張或股都看得到同一個數量） */
export const planFullQtyText = (plan: ClosePlan): string => (plan.kind === 'stock' ? fmtSharesBoth(plan.shares) : planQtyText(plan));

export function closeActionText(plan: ClosePlan): string {
    const side = plan.action === 'Buy' ? '買進' : '賣出';
    if (plan.kind === 'stock') return `${creditExitLabel(plan.orderCond)}${side}`;
    return `平倉${side}`;
}

/** 「市價賣出」「限價 1,085 賣出」 */
export function closeHowText(plan: ClosePlan): string {
    return plan.limit === undefined ? `市價${closeActionText(plan)}` : `限價 ${formatToTick(plan.contract, plan.limit)} ${closeActionText(plan)}`;
}

// ---- 送出 ----

/**
 * 送出前（lib 的 beforeSend）同步檢查：玉山環境切換中不送玉山帳戶（帳戶不明時視同玉山）、ResumeGate；
 * 不允許時丟出 mutationNotStarted 錯誤
 */
export function closeBeforeSend(account?: Pick<Account, 'broker_id'> | null): void {
    assertNoEnvSwitch(account);
    assertResumeReady({ allowStale: getResumeGate().staleAcknowledged });
}

/** 確認面板開著時也可能變成待對帳：真正送出前再查一次同帳戶、同商品、同條件的持倉（同桌面 blockIfReconciling） */
function assertNotReconciling(plan: ClosePlan): void {
    const cond = plan.kind === 'stock' ? plan.orderCond ?? 'Cash' : null;
    if (getTradingState().positions.some(p => p.reconcileReason && p.account && accountKeyOf(p.account) === accountKeyOf(plan.account)
        && (p.code === plan.contract.code || p.code === plan.contract.target_code) && (isStockPosition(p) ? p.cond ?? 'Cash' : null) === cond)) throw notStarted(CLOSE_TEXT.reconciling);
}

/**
 * 每次 beforeSend 重讀持倉與委託：數量超過現在可平的就丟出「未送出」。
 * 市價拆成整張＋零股兩腳時，第二腳只看零股那一部分還夠不夠：整張那腳在場上時已算在委託裡，成交後已從持倉扣掉
 * （同一筆成交回報同時更新委託與持倉），所以不再重複算。
 */
export function assertStillClosable(plan: ClosePlan, p: AccountedPosition): () => void {
    const total = planQuantity(plan);
    const odd = plan.kind === 'stock' && plan.limit === undefined && total > SHARES_PER_LOT ? total % SHARES_PER_LOT : 0;
    let first = true;
    return () => {
        const s = getTradingState();
        const now = closableOf(p, heldOf(p, s.positions), s.trades, s.queries?.orders);
        const enough = (first || odd === 0 ? total : odd) <= now.room;
        first = false;
        if (!enough) throw notStarted(now.held === 0 ? CLOSE_TEXT.gone : CLOSE_TEXT.changed);
    };
}

/**
 * 依平倉方式呼叫 src/lib（lib 內部會開確認面板，確認只出現一次）。verify：呼叫端在真正送出前的最後檢查。
 * stillOpen：開啟平倉的面板還在不在。環境未知時 lib 會先等 /info 才開確認面板，這段時間可能已經換到別檔；
 * 所以在這裡先等完，確定面板還在才交給 lib（帶同一份環境記錄，lib 不用再等）。
 */
export async function executeClose(plan: ClosePlan, verify?: () => void, stillOpen?: () => boolean): Promise<void> {
    // 玉山環境切換中不送玉山帳戶（永豐照常）；平倉流程（含 lib 確認面板）期間計入「委託送出中」，環境切換因此擋下
    assertNoEnvSwitch(plan.account);
    const release = beginOrderDispatch();
    // 送出成功之後才被券商退回時，由 close-refusal 說明
    const watch = watchClose(plan);
    const beforeSend = () => { closeBeforeSend(plan.account); assertNotReconciling(plan); verify?.(); watch?.sending(); };
    let failure: unknown;
    try {
        const serverMode = stillOpen && captureServerMode();
        if (serverMode) {
            await ensureServerMode(serverMode);
            if (!stillOpen()) throw notStarted(CLOSE_TEXT.left);
        }
        const mode = serverMode ? { serverMode } : {};
        if (plan.kind === 'futures') {
            const sent = await placeQuickOrder(plan.contract, plan.action, plan.limit ?? null, plan.lots, {
                account: plan.account,
                ocType: 'Cover',
                source: 'manual',
                ...(plan.limit === undefined ? {} : { orderType: 'ROD' as const }),
                ...mode,
                beforeSend,
            });
            watch?.sent([sent]);
            return;
        }
        if (plan.limit === undefined) {
            // 分兩筆送時，零股那筆失敗也要知道整張那筆：每筆一有回應就交給 close-refusal
            const onAnswered = (trade: Trade) => watch?.sent([trade]);
            await placeStockExitByShares(plan.contract, plan.action, plan.shares, plan.account, { orderCond: plan.orderCond, ...mode, beforeSend, onAnswered });
            return;
        }
        const odd = plan.shares < SHARES_PER_LOT;
        if (!odd && plan.shares % SHARES_PER_LOT !== 0) throw notStarted(CLOSE_TEXT.limitMixed);
        const sent = await placeQuickOrder(plan.contract, plan.action, plan.limit, odd ? plan.shares : plan.shares / SHARES_PER_LOT, {
            account: plan.account,
            source: 'manual',
            orderType: 'ROD',
            ...(odd ? { orderLot: 'IntradayOdd' as const } : {}),
            ...(plan.orderCond ? { orderCond: plan.orderCond } : {}),
            // 委託以張送出；選的可能是股，確認面板同時寫出股數
            ...(odd ? {} : { confirmNote: `共 ${fmtInt(plan.shares)} 股` }),
            ...mode,
            beforeSend,
        });
        watch?.sent([sent]);
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        watch?.done(failure);
        release();
    }
}

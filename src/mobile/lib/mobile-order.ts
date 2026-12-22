// src/mobile/lib/mobile-order.ts — 手機新單流程（規格 §7.1）
//
// 只編排 src/lib 既有函式，不自行組 HTTP 請求；順序比照桌面 src/components/order-ticket.tsx 的 execute()，另加手機閘門：
//   1) ResumeGate＋串流 LIVE → 2) 記下伺服器模式代次 → 3) 風控 → 4) 商品與券商規則（期權＋玉山帳戶在此拒絕）
//   → 5) 固定送單帳戶與顯示路由 → 6) 強制確認（不看 confirmManualOrders）→ 7) 確認後重驗（含風控）
//   → 8) beforeDispatch（HTTP 送出前最後一刻同步重驗，含風控；現股當沖先賣再以最新合約確認仍可當沖）
//   → 9) placeStockOrder／placeFuturesOrder。
// 結果分類（規格 R6、§7.2）：送出前任何閘門擋下都丟出 mutationNotStarted（確定沒有送出）；
// 送單函式的錯誤原樣丟出（UI 依 mutationNotStarted 判斷，其餘一律「結果未知」）。絕不重送。

import { ORDER_CONTEXT_CHANGED_MESSAGE } from '../../hooks/use-order-context';
import { holdManualExit, manualExitCheck, type ManualExitCheck, type ManualOrderShape } from '../../lib/conditional/exit-intent';
import { getCachedContract } from '../../lib/contracts-cache';
import { isEsunAccount } from '../../lib/esun';
import { CREDIT_TEXT, creditLabel, lotLabel, orderQtyUnit, stockOrderProblem } from '../../lib/odd-lot';
import { ACCOUNT_CHANGED_MESSAGE, captureSelectedAccount, isSelectedAccountUnchanged } from '../../lib/order-account';
import { futuresOrderProblem, octypeLabel, PRICE_TYPE_LABEL } from '../../lib/order-conditions';
import { accountConfirmLabel, requestOrderConfirm } from '../../lib/order-confirm';
import { captureDisplayedRoute, esunStockLegProblem, routeConfirmNote } from '../../lib/order-route';
import { checkOrderAllowed } from '../../lib/risk';
import { captureServerMode, SERVER_MODE_CHANGED_MESSAGE } from '../../lib/server-info-store';
import { unknownOrderId } from '../../lib/order-refusal';
import { placeFuturesOrder, placeStockOrder } from '../../lib/shioaji';
import { assertTradingLive, OrderConfirmCancelled } from '../../lib/trade';
import type { ContractInfo } from '../../lib/types/contract';
import type { Trade } from '../../lib/types/order';
import { isNotStarted, notStarted } from './errors';
import { assertNoEnvSwitch, beginOrderDispatch } from './trading-activity';
import type { MobileOrderInput } from './mobile-order-types';

/** 期權選了玉山帳戶（規格 R8）：確認前就拒絕，不出現確認面板 */
export const ESUN_FUTURES_MESSAGE = '玉山帳戶只能下台股現貨，期貨／選擇權請改用永豐帳戶；這筆沒有送出';
/** 面板顯示的內容與實際要送的委託不一致（防呆：確認面板顯示的必須就是送出的） */
export const ORDER_INPUT_MISMATCH_MESSAGE = '委託內容不一致，這筆沒有送出，請重新下單';
export const MISSING_ACCOUNT_MESSAGE = '缺少有效的下單帳戶，請重新選擇帳戶';
export const LIMIT_PRICE_REQUIRED_MESSAGE = '限價單需要有效價格';

export interface MobileOrderGuards {
    /**
     * ResumeGate 閘門：必須是 ready（或 stale-data 且使用者已勾選了解）；否則丟出 mutationNotStarted。
     * 一般以 `() => assertResumeReady({ allowStale: <使用者已勾選> })`（resume-gate-runtime.ts）提供。
     * 送出前與 beforeDispatch 都會呼叫。
     */
    assertResumeReady(): void;
    /** 商品／單位／條件沒有變（useOrderContext 的擷取結果）；false 時 beforeDispatch 丟出 ORDER_CONTEXT_CHANGED_MESSAGE */
    isContextCurrent(): boolean;
}

/**
 * captureDisplayedRoute() 的檢查丟出的是 tradingGateRejected（沒有 mutationNotStarted）；
 * 它只在送出前被呼叫，確定沒有送出，所以補上 mutationNotStarted，UI 才會顯示「未送出」而不是「結果未知」。
 */
function routeGate(check: () => void): () => void {
    return () => {
        try {
            check();
        } catch (err) {
            if (err instanceof Error) throw Object.assign(err, { mutationNotStarted: true as const });
            throw notStarted(String(err));
        }
    };
}

/**
 * 確認期間同一檔合約更新成不可當沖：現股當沖先賣就不送（比照桌面 order-ticket.tsx assertDayTradeStillAllowed）。
 * 以合約快取的最新內容為準（面板的 useContract 讀同一份快取）；快取沒有這檔時用送單當時的合約。
 */
export function assertDayTradeStillAllowed(contract: Pick<ContractInfo, 'code' | 'day_trade'>): void {
    const latest = getCachedContract(contract.code) ?? contract;
    if (latest.day_trade !== 'Yes') throw notStarted(CREDIT_TEXT.daytradeStock);
}

/** 日虧上限的平倉判斷用的委託內容（同桌面 order-ticket.tsx 的 ticketShape） */
export function manualOrderShapeOf(input: MobileOrderInput, account: MobileOrderInput['displayedAccount'] = input.displayedAccount): ManualOrderShape {
    const base = { account, orderCode: input.contract.target_code || input.contract.code, action: input.action, quantity: input.quantity };
    return input.isFutures
        ? { ...base, octype: input.futuresOrder.octype }
        : { ...base, orderLot: input.stockOrder.order_lot ?? 'Common', orderCond: input.stockOrder.order_cond, daytradeShort: input.stockOrder.daytrade_short === true };
}

/**
 * 送出一筆手機新單。
 * - resolve：券商已受理（Trade）。
 * - reject 且 err.mutationNotStarted === true：確定沒有送出（含 OrderConfirmCancelled）。
 * - reject 其他錯誤：結果未知，禁止自動重送（規格 R6、§7.2）。
 */
export async function submitMobileOrder(input: MobileOrderInput, guards: MobileOrderGuards): Promise<Trade> {
    // 玉山環境切換中不送玉山帳戶（確認前、確認後與 beforeDispatch 各檢查一次；永豐照常）；送出流程期間計入「委託送出中」，環境切換因此擋下
    assertNoEnvSwitch(input.displayedAccount);
    const release = beginOrderDispatch();
    try {
        return await submitGuarded(input, guards);
    } finally {
        release();
    }
}

async function submitGuarded(input: MobileOrderInput, guards: MobileOrderGuards): Promise<Trade> {
    const market = input.isFutures ? 'F' : 'S';
    // 確認面板顯示與送出都取自同一份委託內容
    const order = input.isFutures ? input.futuresOrder : input.stockOrder;
    const orderLot = input.isFutures ? undefined : (input.stockOrder.order_lot ?? 'Common');

    // 1) 手機閘門＋串流 LIVE（按鈕已停用，這裡是硬性備援）
    guards.assertResumeReady();
    assertTradingLive();
    // 2) 記下伺服器模式代次：確認期間模擬 sidecar 重啟成正式（同位址）也不送
    const sameServerMode = captureServerMode();
    if (
        order.action !== input.action
        || order.quantity !== input.quantity
        || order.order_type !== input.orderType
        || order.price_type !== input.priceType
        || (!input.isFutures && orderLot !== input.orderLot)
    ) {
        throw notStarted(ORDER_INPUT_MISMATCH_MESSAGE);
    }
    // 3) 風控：鎖單、單筆上限、當日虧損上限。確認可能停留很久（期間可能鎖單、虧損越過上限，
    //    或其他同源分頁經 storage 事件同步鎖單），所以確認後與 beforeDispatch 再各檢查一次（比照 lib placeQuickOrder）
    // 當日虧損上限不擋平倉：整筆都在可平量以內才放行（同桌面；規則在 lib manualExitCheck）
    const assertRiskAllowed = (account = input.displayedAccount): ManualExitCheck | null => {
        let exit: ManualExitCheck | null = null;
        const blocked = checkOrderAllowed(order.quantity, orderLot, () => (exit = manualExitCheck(manualOrderShapeOf(input, account))));
        if (blocked) throw notStarted(blocked);
        return exit;
    };
    assertRiskAllowed();
    // 4) 商品與券商規則：期權先拒絕玉山帳戶、再查期權條件；股票先玉山規則再上游規則
    if (input.isFutures && isEsunAccount(input.displayedAccount)) throw notStarted(ESUN_FUTURES_MESSAGE);
    const problem = input.isFutures
        ? futuresOrderProblem({ price_type: input.futuresOrder.price_type, order_type: input.futuresOrder.order_type, octype: input.futuresOrder.octype })
        : esunStockLegProblem(input.displayedAccount, input.contract, input.stockOrder)
            ?? stockOrderProblem({ ...input.stockOrder, day_trade: input.contract.day_trade });
    if (problem) throw notStarted(problem);
    const limit = order.price_type === 'LMT';
    if (limit && !(Number.isFinite(order.price) && order.price > 0)) throw notStarted(LIMIT_PRICE_REQUIRED_MESSAGE);
    // 5) 固定送單帳戶：必須等於面板上顯示的帳戶（顯示的帳戶或環境已變就丟出 ROUTE_CHANGED_MESSAGE）
    const orderAccount = captureSelectedAccount(market);
    if (!orderAccount) throw notStarted(MISSING_ACCOUNT_MESSAGE);
    if (input.isFutures && isEsunAccount(orderAccount)) throw notStarted(ESUN_FUTURES_MESSAGE);
    const sameRoute = routeGate(captureDisplayedRoute(input.displayedAccount, market));
    sameRoute();
    // 6) 強制確認（不看 confirmManualOrders）；credit／unit／note／accountLabel 比照桌面，備註最後一定附上實際路由
    const cond = input.isFutures ? undefined : input.stockOrder.order_cond;
    const credit = !input.isFutures && cond && cond !== 'Cash' ? creditLabel(order.action, cond) : undefined;
    const daytradeShort = !input.isFutures && input.stockOrder.daytrade_short === true && order.action === 'Sell';
    // 期權：價別＋效期以實際送出的 price_type／order_type 組字（不用 quickOrderNote：它對市價一律寫 IOC），
    // 倉別一律列出（自動／新倉／平倉／當沖）；範圍市價另以 priceLabel 顯示，不顯示成「市價」
    const futuresPriceType = input.isFutures ? input.futuresOrder.price_type : undefined;
    const note = [
        futuresPriceType ? `${PRICE_TYPE_LABEL[futuresPriceType]} ${order.order_type}` : order.order_type,
        input.isFutures ? `倉別 ${octypeLabel(input.futuresOrder.octype)}` : undefined,
        !input.isFutures && orderLot !== 'Common' ? lotLabel(orderLot) : undefined,
        credit,
        daytradeShort ? '現股當沖' : undefined,
        !input.isFutures ? input.creditHint : undefined,
        routeConfirmNote(orderAccount),
    ].filter(Boolean).join('・');
    const approved = await requestOrderConfirm({
        code: input.contract.code,
        name: input.contract.name,
        action: order.action,
        credit,
        price: limit ? order.price : null,
        ...(futuresPriceType === 'MKP' ? { priceLabel: PRICE_TYPE_LABEL.MKP } : {}),
        quantity: order.quantity,
        unit: orderQtyUnit(input.isFutures, orderLot),
        note,
        accountLabel: accountConfirmLabel(orderAccount),
    }, { serverMode: sameServerMode });
    if (!approved) throw new OrderConfirmCancelled();
    assertNoEnvSwitch(orderAccount);
    // 7) 確認後重驗（確認可能停留很久）
    if (!sameServerMode()) throw notStarted(SERVER_MODE_CHANGED_MESSAGE);
    if (!isSelectedAccountUnchanged(orderAccount)) throw notStarted(ACCOUNT_CHANGED_MESSAGE);
    assertRiskAllowed(orderAccount);
    // 靠「這筆是平倉」放行的委託，從送出前一刻起佔住可平量，直到持倉反映為止；否則連送兩筆會各算到同一份持倉。
    // beforeDispatch 會被呼叫兩次（這裡與傳輸層送出前）：每次先放掉前一次的佔量再重新檢查，不會重複佔
    let settleHold: ((orderId: string | null | undefined) => void) | null = null;
    const holdIfExit = () => {
        settleHold?.(null);
        settleHold = null;
        if (assertRiskAllowed(orderAccount)?.role === 'exit') settleHold = holdManualExit(manualOrderShapeOf(input, orderAccount));
    };
    // 8) beforeDispatch：HTTP 送出前最後一刻同步重驗，丟出就不送（每一項都是 mutationNotStarted）
    const dispatch = {
        beforeDispatch: () => {
            assertNoEnvSwitch(orderAccount);
            guards.assertResumeReady();
            assertTradingLive();
            if (!guards.isContextCurrent()) throw notStarted(ORDER_CONTEXT_CHANGED_MESSAGE);
            if (!sameServerMode()) throw notStarted(SERVER_MODE_CHANGED_MESSAGE);
            if (daytradeShort) assertDayTradeStillAllowed(input.contract);
            if (!isSelectedAccountUnchanged(orderAccount)) throw notStarted(ACCOUNT_CHANGED_MESSAGE);
            sameRoute();
            // 風控放最後：前面任何一項擋下都不會留下佔量
            holdIfExit();
        },
    };
    dispatch.beforeDispatch();
    // 9) 送出：玉山帳戶由 placeStockOrder 內部轉往 bridge；錯誤原樣丟出（不重送）
    const settle = (orderId: string | null | undefined) => settleHold?.(orderId);
    try {
        const trade = await (input.isFutures
            ? placeFuturesOrder(input.contract, input.futuresOrder, orderAccount, dispatch)
            : placeStockOrder(input.contract, input.stockOrder, orderAccount, dispatch));
        settle(trade?.order?.id);
        return trade;
    } catch (err) {
        // 確定沒送出才放掉佔量；結果未知時保留一段時間（有委託編號就交給那一列，不重複佔）
        settle(isNotStarted(err) ? null : unknownOrderId(err));
        throw err;
    }
}

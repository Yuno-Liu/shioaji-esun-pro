// src/mobile/components/position-close-sheet.tsx — 平倉面板（持倉頁直接載入；交易頁的持倉列第一次按「平倉」才載入）
//
// - 選市價或限價、選數量（預設全部可平倉的數量），按「繼續」才呼叫 lib/position-close 的 executeClose；
//   lib 內部再開確認面板，滑動後才送出，確認只出現一次。確認面板出現前就離開這個頁面：不再開確認面板，也不送出。
// - 選的數量和單位一起記著（pick），送出前都不換算：可平的數量變了、單位不能用了，只會擋下並說明原因。
// - 可平倉數量＝持倉 − 場上同方向的委託（closableOf）。按「繼續」時與真正送出前各重讀一次，超過就不送。
// - 限價的帶入規則與下單面板同一套（useMobileTicket）：等最新價時留空、不把舊價當現價、參考價會標示、回前景後要重新確認。
//   只在選了限價時掛載，市價不多訂行情。
// - 結果依規格 §7.2：已取消、未送出（顯示原因，可再按）、結果未知（不自動重送、不提供重送鍵，關閉面板並對帳）。

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSessionValues } from '../../hooks/use-session-values';
import { useTradingLive } from '../../hooks/use-stream';
import { ensureContract, useContract } from '../../lib/contracts-cache';
import { sessionLimits, sessionReference } from '../../lib/limit-state';
import { ODD_LOT_WAITING, SHARES_PER_LOT } from '../../lib/odd-lot';
import { reconcileAfterUnknownOutcome } from '../../lib/order-outcome';
import { secretMoney } from '../../lib/privacy';
import { notify } from '../../lib/trade';
import { getTradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { Action } from '../../lib/types/order';
import type { AccountedPosition } from '../../lib/types/portfolio';
import { rejectionFeedback } from '../hooks/use-fill-sound';
import {
    classifyTicketOutcome,
    isFuturesContract,
    isOnTick,
    OUTCOME_UNKNOWN_TITLE,
    parsePrice,
    positivePrice,
    PRICE_SOURCE_LABEL,
    TICKET_TEXT,
    useMobileTicket,
    withinLimits,
} from '../hooks/use-mobile-ticket';
import { useResumeGate } from '../hooks/use-resume-gate';
import { useTradingValue } from '../hooks/use-trading-value';
import { isBatchExitActive } from '../lib/batch-exit-auth';
import { notStarted } from '../lib/errors';
import type { TicketRequest } from '../lib/mobile-store';
import { formatToTick } from '../lib/num-format';
import {
    assertStillClosable,
    closableOf,
    closeActionText,
    closeGateProblem,
    closeHowText,
    closePlanFor,
    closeQtyText,
    CLOSE_TEXT,
    closeUnitsOf,
    executeClose,
    heldOf,
    planFullQtyText,
    planQtyText,
    planQuantity,
    type ClosePlan,
    type CloseUnit,
} from '../lib/position-close';
import { isStockPosition, positionCondText, positionQtyText, sideText } from '../lib/position-text';
import { getResumeGate } from '../lib/resume-gate-runtime';
import { orderDispatchInFlight } from '../lib/trading-activity';
import { holdUntilOrdersRead } from '../lib/unsettled';
import * as controls from '../styles/controls.css';
import * as ticketStyles from '../styles/order-ticket.css';
import * as styles from '../styles/positions.css';
import { GroupedSection } from '../ui/grouped';
import { InlineNote } from '../ui/inline-note';
import { QuickChips } from '../ui/quick-chips';
import { Segmented } from '../ui/segmented';
import { Stepper } from '../ui/stepper';
import { BottomSheet, SheetFooter } from './bottom-sheet';
import { CondCloseNote } from './cond/cond-entry';
import { ResumeGateNote } from './resume-gate-note';
import { RouteBadge } from './route-badge';

type CloseMode = 'market' | 'limit';

/** 限價欄目前的內容；problem 非 null 時不能繼續 */
interface LimitInput {
    price: number;
    problem: string | null;
    /** 按「繼續」：之後不再自動帶入；來源標示照舊（同下單面板按預覽） */
    onContinue: () => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err ?? ''));

export interface PositionCloseSheetProps {
    /** 目前的持倉（呼叫端依持倉狀態更新）；undefined＝已不在清單 */
    position: AccountedPosition | undefined;
    onClose: () => void;
    /** 送出流程進行中（同步呼叫） */
    onBusyChange?: (busy: boolean) => void;
}

export function PositionCloseSheet({ position, onClose, onBusyChange }: PositionCloseSheetProps) {
    const live = useTradingLive();
    const gate = useResumeGate();
    const contract = useContract(position?.code ?? null);
    const trades = useTradingValue(s => s.trades);
    const orders = useTradingValue(s => s.queries?.orders);
    const held = useTradingValue(s => (position ? heldOf(position, s.positions) : 0));
    const [mode, setMode] = useState<CloseMode>('market');
    /** 使用者選的數量與當時的單位；amount 為 null＝這個單位的全部，整個 null＝全部可平倉的數量 */
    const [pick, setPick] = useState<{ unit: CloseUnit; amount: number | null } | null>(null);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const [feedback, setFeedback] = useState<{ kind: 'cancelled' | 'notSent'; text: string } | null>(null);
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    // 交易頁看的可能是連續月代碼，實際月份的商品資料不一定載入過；失敗時面板會說明原因
    const code = position?.code;
    const loaded = contract !== undefined;
    useEffect(() => {
        if (code && !loaded) ensureContract(code).catch(() => undefined);
    }, [code, loaded]);

    const stock = position ? isStockPosition(position) : false;
    const closable = position ? closableOf(position, held, trades, orders) : null;
    const room = closable?.room ?? 0;
    const units: readonly CloseUnit[] = position ? closeUnitsOf(position, contract, room) : ['口'];
    // 選過的單位不能用了也不換掉（planOf 擋下），不然同一個數字的意思會變
    const unit = pick?.unit ?? units[0]!;
    const unitOk = units.includes(unit);
    const per = unit === '張' ? SHARES_PER_LOT : 1;
    const max = Math.floor(room / per);
    // 原本的單位不能用時，「一半」用現在能用的單位
    const halfUnit = unitOk ? unit : units[0]!;
    const half = Math.floor(room / (halfUnit === '張' ? SHARES_PER_LOT : 1) / 2);
    const amount = pick?.amount ?? max;
    const quantity = amount * per;
    const side: Action = position?.direction === 'Sell' ? 'Buy' : 'Sell';
    const edit = (fn: () => void) => {
        if (busyRef.current) return;
        setFeedback(null);
        fn();
    };
    // 超過可平倉的數量不改成上限：照使用者輸入的留著並擋下
    const setAmount = (v: number) => edit(() => setPick({ unit, amount: v }));
    // 使用者自己改單位時換算已選的數量；「全部」照舊是全部
    const changeUnit = (u: CloseUnit) => edit(() => setPick({
        unit: u,
        amount: pick === null || pick.amount === null ? null : u === '張' ? Math.floor(quantity / SHARES_PER_LOT) : quantity,
    }));

    /** 不能繼續時回原因 */
    const planOf = (p: AccountedPosition | undefined, free: number, input: LimitInput | null): ClosePlan | string => {
        if (!p) return CLOSE_TEXT.gone;
        // 限價欄還沒有有效價格時，先照市價檢查持倉與數量（limitReady 擋住，不會送出）
        const limit = input && input.price > 0 ? input.price : undefined;
        if (input && stock && quantity > SHARES_PER_LOT && quantity % SHARES_PER_LOT !== 0) return CLOSE_TEXT.limitMixed;
        // 持倉本身不能平（帳戶、對帳、信用條件、商品）先說；再看數量
        const base = closePlanFor(p, contract, { quantity: free > 0 && quantity > 0 ? quantity : p.quantity, ...(limit === undefined ? {} : { limit }) });
        if (typeof base === 'string') return base;
        if (free <= 0) return CLOSE_TEXT.noRoom;
        if (!unitOk) return CLOSE_TEXT.unitGone;
        if (!(quantity > 0)) return CLOSE_TEXT.pickQuantity;
        return quantity > free ? CLOSE_TEXT.pickOver : base;
    };

    const start = async (shown: ClosePlan, limit: LimitInput | null) => {
        if (busyRef.current || !position) return;
        // 按下當下重讀：閘門、持倉與可平數量（畫面上的持倉有節流）
        const s = getTradingState();
        const latest = closableOf(position, heldOf(position, s.positions), s.trades, s.queries?.orders);
        const problem = isBatchExitActive() ? CLOSE_TEXT.batchRunning
            : orderDispatchInFlight() ? CLOSE_TEXT.dispatchBusy
            : closeGateProblem(live, getResumeGate())
                ?? (latest.held === 0 ? CLOSE_TEXT.gone : planQuantity(shown) > latest.room ? CLOSE_TEXT.changed : null);
        if (problem) { setFeedback({ kind: 'notSent', text: `未送出：${problem}` }); return; }
        limit?.onContinue();
        busyRef.current = true;
        setBusy(true);
        onBusyChange?.(true);
        setFeedback(null);
        const seq = getResumeGate().resumeSeq;
        const stillClosable = assertStillClosable(shown, position);
        try {
            await executeClose(shown, () => {
                if (shown.limit !== undefined && getResumeGate().resumeSeq !== seq) throw notStarted(CLOSE_TEXT.priceExpired);
                stillClosable();
            }, () => mounted.current);
            notify({ kind: 'ok', title: CLOSE_TEXT.closeSent, body: `${shown.contract.code} ${closeHowText(shown)} ${secretMoney(planQtyText(shown))}` });
            if (mounted.current) onClose();
        } catch (err) {
            rejectionFeedback(err, shown.contract);
            const outcome = classifyTicketOutcome(err);
            if (outcome === 'cancelled') {
                if (mounted.current) setFeedback({ kind: 'cancelled', text: CLOSE_TEXT.cancelled });
            } else if (outcome === 'not-sent') {
                if (mounted.current) setFeedback({ kind: 'notSent', text: `未送出：${errorText(err)}` });
                else notify({ kind: 'err', title: CLOSE_TEXT.closeNotSent, body: `${shown.contract.code}：${errorText(err)}` });
            } else {
                // 結果未知：不自動重送、不提供重送鍵；關閉面板並觸發對帳
                notify({ kind: 'err', title: OUTCOME_UNKNOWN_TITLE, body: `${shown.contract.code} 平倉：${errorText(err)}` });
                holdUntilOrdersRead();
                reconcileAfterUnknownOutcome();
                if (mounted.current) onClose();
            }
        } finally {
            busyRef.current = false;
            onBusyChange?.(false);
            if (mounted.current) setBusy(false);
        }
    };
    const cancel = () => { if (!busyRef.current) onClose(); };

    const gateProblem = closeGateProblem(live, gate);
    const rest = (limit: LimitInput | null) => {
        const plan = planOf(position, room, limit);
        // 選了限價卻沒有帶出限價：絕不能當成市價送出
        const limitReady = typeof plan === 'string' || (limit === null) === (plan.limit === undefined);
        const problem = typeof plan === 'string' ? plan : gateProblem ?? limit?.problem ?? (limitReady ? null : TICKET_TEXT.priceRequired);
        return (
            <>
                {position && typeof plan !== 'string' && (
                    <p className={styles.sheetText} data-testid='position-close-plan'>
                        {/* 正在確認平倉的數量：遮蔽金額時也照實顯示 */}
                        {limit && !(limit.price > 0) ? `限價 — ${closeActionText(plan)}` : closeHowText(plan)} {planFullQtyText(plan)}
                    </p>
                )}
                <GroupedSection>
                    <ul className={styles.sheetList}>
                        {limit
                            ? <li>以限價、當日有效（ROD）送出一筆委託；沒成交的部分會留在場上，可到「委託」頁改價或刪單。</li>
                            : stock
                                ? (
                                    <>
                                        <li>整張以市價（IOC）送出，未成交部分自動取消。</li>
                                        <li>零股以{position?.direction === 'Buy' ? '跌停價' : '漲停價'}的盤中零股限價送出（可立即成交的價格）。</li>
                                    </>
                                )
                                : <li>以市價（IOC）、倉別「平倉」送出，未成交部分自動取消。</li>}
                        {stock && <li>信用部位（融資／融券）只能整張了結；零股不能以信用條件送出。</li>}
                        {!limit && <li>市價成交價可能與現價有落差。{stock ? '股票不提供反手。' : ''}</li>}
                    </ul>
                </GroupedSection>
                <p className={styles.sheetText}>按「繼續」後會出現確認面板，滑動確認後才會送出；確認只出現一次。</p>
                <CondCloseNote code={position?.code} />
                {!problem && position?.doubtful && <InlineNote tone='warn' role='status' testId='position-close-doubtful'>{CLOSE_TEXT.doubtful}</InlineNote>}
                {problem && <InlineNote tone='warn' role='alert' testId='position-close-problem'>{problem}</InlineNote>}
                <ResumeGateNote gate={gate} disabled={busy} showReason={false} testId='position-close-stale' />
                <SheetFooter>
                    <div className={styles.sheetBody}>
                        {feedback && (
                            <InlineNote tone={feedback.kind === 'notSent' ? 'danger' : 'info'} role='status' testId='position-close-feedback'>{feedback.text}</InlineNote>
                        )}
                        <div className={styles.sheetActions}>
                            <button type='button' className={controls.button.neutral} disabled={busy} onClick={cancel}>取消</button>
                            <button
                                type='button'
                                className={controls.button.primary}
                                disabled={busy || problem !== null || typeof plan === 'string'}
                                onClick={() => { if (typeof plan !== 'string' && !problem) void start(plan, limit); }}
                                data-testid='position-close-continue'
                            >
                                {busy ? '等待確認…' : '繼續'}
                            </button>
                        </div>
                    </div>
                </SheetFooter>
            </>
        );
    };

    return (
        <BottomSheet open onClose={cancel} dismissible={!busy} title='平倉說明' testId='position-close-sheet'>
            <div className={styles.sheetBody}>
                {position && (
                    <GroupedSection>
                        <p className={styles.sheetSummary}>
                            {position.code}{contract?.name ? ` ${contract.name}` : ''} {positionCondText(position, contract)} {sideText(position.direction)}{' '}
                            {positionQtyText(position)}
                        </p>
                        {position.account && <p className={styles.sheetRoute}><RouteBadge account={position.account} size='lg' row /></p>}
                    </GroupedSection>
                )}
                {position && closable && (
                    <>
                        <Segmented<CloseMode>
                            semantics='toggle'
                            ariaLabel='平倉價別'
                            testId='position-close-mode'
                            items={[
                                { value: 'market', label: '市價', testId: 'position-close-market' },
                                { value: 'limit', label: '限價', testId: 'position-close-limit' },
                            ]}
                            value={mode}
                            disabled={busy}
                            onChange={v => edit(() => setMode(v))}
                        />
                        <div className={ticketStyles.fieldBlock}>
                            <div className={ticketStyles.labelRow}>
                                <span className={ticketStyles.labelGroup}>
                                    <span className={ticketStyles.fieldLabel}>數量</span>
                                    <span className={ticketStyles.footnote} data-testid='position-close-room'>
                                        可平倉 {closeQtyText(position, room)}{closable.working > 0 ? `（場上同方向委託已佔用 ${closeQtyText(position, closable.working)}）` : ''}
                                    </span>
                                </span>
                            </div>
                            {(units.length > 1 || !unitOk) && (
                                <Segmented<CloseUnit>
                                    semantics='toggle'
                                    size='compact'
                                    ariaLabel='數量單位'
                                    testId='position-close-unit'
                                    items={units.map(u => ({ value: u, label: u, testId: `position-close-unit-${u}` }))}
                                    value={unitOk ? unit : null}
                                    disabled={busy}
                                    onChange={changeUnit}
                                />
                            )}
                            <Stepper
                                value={amount > 0 ? String(amount) : ''}
                                onChange={v => setAmount(Number(v.replace(/[^\d]/g, '').slice(0, 9)))}
                                onStep={d => setAmount(Math.max(1, amount + d))}
                                inputMode='numeric'
                                ariaLabel={`平倉數量（${unit}）`}
                                decLabel='數量減一'
                                incLabel='數量加一'
                                testId='position-close-qty'
                                disabled={busy || room === 0}
                                atMin={amount <= 1}
                                atMax={amount >= max}
                                minText='已達最小數量'
                                maxText='已是全部可平倉數量'
                                unit={unit}
                            />
                            <QuickChips
                                variant='qty'
                                ariaLabel='平倉數量快捷'
                                disabled={busy || room === 0}
                                items={[{ key: 'all', label: '全部' }, { key: 'half', label: '一半', disabled: half < 1, disabledReason: '數量不足以分一半' }]}
                                onPick={key => edit(() => {
                                    setPick(key === 'all' ? null : { unit: halfUnit, amount: half });
                                })}
                            />
                            {!closable.ordersKnown && <p className={ticketStyles.footnote} data-testid='position-close-orders-unknown'>{CLOSE_TEXT.ordersUnknown}</p>}
                        </div>
                    </>
                )}
                {position && mode === 'limit' && contract
                    ? <LimitPrice contract={contract} action={side} odd={stock && unit === '股' && quantity < SHARES_PER_LOT} busy={busy}>{rest}</LimitPrice>
                    : rest(mode === 'limit' ? { price: NaN, problem: CLOSE_TEXT.noContract, onContinue: () => undefined } : null)}
            </div>
        </BottomSheet>
    );
}

/** 限價欄：價格的帶入、更正與過期判斷全部交給 useMobileTicket；帳戶與送出不用它的（平倉以持倉的帳戶送） */
function LimitPrice({ contract, action, odd, busy, children }: {
    contract: ContractInfo;
    action: Action;
    /** 這個數量以盤中零股送出：只看零股行情，不帶整股價 */
    odd: boolean;
    busy: boolean;
    children: (limit: LimitInput) => ReactNode;
}) {
    const futures = isFuturesContract(contract);
    const lot = odd ? 'IntradayOdd' : 'Common';
    const [ticket] = useState<TicketRequest>(() => ({ code: contract.code, action, price: null, source: 'position', seq: 0, openedAt: Date.now(), ...(futures ? {} : { lot }) }));
    const t = useMobileTicket(ticket, contract);
    const { setOrderLot, fields, quote } = t;
    useEffect(() => {
        if (!futures) setOrderLot(lot);
        // 只在數量跨過整張／零股時換單位（自動帶入的整股價會清掉，自己輸入的保留）
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lot]);
    const [flashKey, setFlashKey] = useState(0);
    const session = useSessionValues(contract);

    const price = parsePrice(fields.priceText);
    const valid = price > 0;
    const switching = !futures && fields.orderLot !== lot;
    const problem = !valid || switching ? TICKET_TEXT.priceRequired
        : !isOnTick(contract, price) ? TICKET_TEXT.priceTick
        : !futures && !withinLimits(contract, price) ? TICKET_TEXT.priceRange
        : t.priceStale ? TICKET_TEXT.priceStale : null;

    const waiting = quote.last !== null ? null : t.intradayOdd ? ODD_LOT_WAITING : quote.waiting ? '等待成交' : quote.pending ? '等待行情' : '無資料';
    const lastLabel = quote.lastSource === 'oddQuote' ? '零股價' : quote.previous ? PRICE_SOURCE_LABEL.previous : quote.lastSource === 'snapshot' ? PRICE_SOURCE_LABEL.snapshot : '成交';
    const noSession = session.known ? '無資料' : '選擇權夜盤沒有提供';
    const quick: { label: string; price: () => number | null; note: string }[] = [
        { label: '買一', price: () => quote.bid1, note: '無資料' },
        { label: '賣一', price: () => quote.ask1, note: '無資料' },
        { label: '成交', price: () => quote.last, note: waiting ?? '無資料' },
        // 按下當下重算：選擇權跨過 15:00 後就沒有
        { label: '漲停', price: () => positivePrice(sessionLimits(contract).up), note: noSession },
        { label: '跌停', price: () => positivePrice(sessionLimits(contract).down), note: noSession },
        { label: '平盤', price: () => positivePrice(sessionReference(contract)), note: noSession },
    ];
    return (
        <>
            <div className={ticketStyles.fieldBlock}>
                <span className={ticketStyles.labelGroup}>
                    <span className={ticketStyles.fieldLabel}>限價</span>
                    <span className={ticketStyles.livePrice} data-testid='position-close-live'>
                        {lastLabel} {quote.last === null ? `— ${waiting}` : formatToTick(contract, quote.last)}
                    </span>
                </span>
                <Stepper
                    value={fields.priceText}
                    onChange={t.setPriceText}
                    onStep={t.stepPriceBy}
                    inputMode='decimal'
                    ariaLabel='平倉限價'
                    decLabel='價格減一檔'
                    incLabel='價格加一檔'
                    testId='position-close-price'
                    disabled={busy}
                    invalid={valid && !isOnTick(contract, price)}
                    flashKey={flashKey}
                />
                <QuickChips
                    variant='price'
                    ariaLabel='平倉快捷價'
                    disabled={busy}
                    items={quick.map(q => {
                        const p = q.price();
                        return {
                            key: q.label,
                            label: q.label,
                            dataPrice: p === null ? null : formatToTick(contract, p),
                            ariaLabel: p === null ? `${q.label}（${q.note}）` : `${q.label} ${formatToTick(contract, p)}`,
                            disabled: p === null,
                        };
                    })}
                    onPick={key => {
                        const p = quick.find(q => q.label === key)?.price() ?? null;
                        if (p === null) return;
                        t.pickPrice(p);
                        setFlashKey(k => k + 1);
                    }}
                />
            </div>
            {t.priceAwaiting && <InlineNote tone='info' testId='position-close-price-awaiting'>正在取得最新價…；也可以自己輸入</InlineNote>}
            {t.priceSource && t.priceSource !== 'ticket' && t.priceSource !== 'trade' && (
                <InlineNote tone={t.priceSource === 'previous' ? 'warn' : 'info'} testId='position-close-price-source'>
                    帶入價為{PRICE_SOURCE_LABEL[t.priceSource]}，請確認價格
                </InlineNote>
            )}
            {t.priceStale && (
                <InlineNote tone='warn' testId='position-close-price-stale' action={{ label: '使用此價格', onClick: t.confirmPrice, disabled: busy || !t.canConfirmPrice }}>
                    價格可能過期{t.canConfirmPrice ? '' : '（同步完成後請再確認）'}
                </InlineNote>
            )}
            {children({ price: valid && !switching ? price : NaN, problem, onContinue: t.stopAutoPrice })}
        </>
    );
}

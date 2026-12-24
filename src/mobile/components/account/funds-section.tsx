// src/mobile/components/account/funds-section.tsx — 帳戶頁「資金」與「交割行事曆」（比照桌面 bottom-dock-account.tsx FundsSection／SettleSection）
//
// - 股票：交割帳戶餘額（useTradingState().funds）、股票市值（sumStockMarketValue）、未交割款（pendingSettlementAmount）、
//   資產市值＝Σ清算價值（useStockLiquidationValue）＋未交割款＋交割戶餘額；有待確認原因時不給合計。
// - 期貨：權益數、可用／原始／維持保證金、風險指標與色條、期貨平倉損益。
// - 交割行事曆：固定 T+0／T+1／T+2；交割款 SETTLEMENT_REUSE_MS 內重用、手動更新受同一間隔限制，不自動重查；
//   間隔以最後一次發出查詢的時間（attemptedAt，失敗也算）計算，冷卻中顯示剩餘秒數。
// - 交割款不足提醒（lib/settlement-shortfall.ts）：逐日比對交割戶餘額與 T+1、T+2 淨額；只用已讀到的資料，不多查。
//   資料缺、過期、跨日、成交後未更新或模擬環境時不下結論；一律列出餘額與交割款的資料時間。
//   「成交後未更新」除了持倉簽章，也看委託的成交量（當沖買賣同量時持倉不變）。
//   可能漏掉成交時（lib/fill-doubt.ts）只看選定的帳戶，並寫出要按哪裡；分不出是哪個帳戶時，按「更新交割款」多讀一次這個帳戶的委託。
//   玉山另外兩點：交割款可能是 25 秒內的快取，時間算查詢前 25 秒；餘額要由帳務概覽確認「最新、欄位存在」才採信，
//   概覽只在按「更新交割款」或展開概覽時讀，還沒讀就說無法判斷。
// - 餘額與保證金隨帳務同步更新，不另外輪詢（§9.1）。
// - 永豐交割款查詢的暫時性／未開放失敗（account-query-notice.tsx）與 lib 已分類的期貨保證金失敗（AccountFunds.errorKind）
//   以中性說明呈現並附原始訊息；其他錯誤照舊警示。證券餘額 lib 不分類（不經這些後台），維持原樣。

import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useStreamStatus } from '../../../hooks/use-stream';
import { useAccounts } from '../../../lib/account-store';
import { isEsunAccount, useEsunEnvironment, type EsunAccountOverview } from '../../../lib/esun';
import { getEsunStreamStatus } from '../../../lib/esun/stream';
import { accountMatches } from '../../../lib/flash-account';
import {
    isPriorTaipeiDay,
    pendingSettlementAmount,
    settlementsOlderThanPositions,
    stockPositionsSignature,
    sumStockMarketValue,
    useStockLiquidationValue,
    type ValuedStockPosition,
} from '../../../lib/position-value';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { orderRowId } from '../../../lib/shared-order';
import { refreshTradingState, useTradingState } from '../../../lib/trading-state';
import type { AccountedTrade } from '../../../lib/types/order';
import type { Account, AccountFunds, AccountedPosition } from '../../../lib/types/portfolio';
import { useOrderRoute } from '../route-badge';
import { accountKeyOf, formatClock, formatTaipeiDateTime, formatTwd, signDir } from '../../lib/account-format';
import { marginLooksBlank, marginRisk, settlementSlots, stockAssetSummary, stockPositionKind, type RiskLevel } from '../../lib/account-funds';
import { useOnDemand, type OnDemandState } from '../../lib/account-on-demand';
import { ESUN_SETTLEMENT_CACHE_MS, fillsSeenAt, settlementCooldownMs, useSettlements, type SettlementState } from '../../lib/account-settlements';
import { fillDoubt, getOwnOrdersRead, rereadOwnOrders, subscribeOwnOrdersRead } from '../../lib/fill-doubt';
import { settlementShortfall } from '../../lib/settlement-shortfall';
import { settleDateLabel } from '../../../lib/settle-date';
import * as styles from '../../styles/account.css';
import { ProgressBar, type BarTone } from '../../ui/bars';
import { InlineNote } from '../../ui/inline-note';
import { AccountQueryError, rawReplyText } from './account-query-notice';
import { esunOverviewKey, loadEsunOverview } from './esun-overview-card';
import { brokerName, Card, Item, RefreshButton, useNow, type Tone } from './account-ui';

function fundsFor(funds: AccountFunds[] | undefined, account: Account | null): AccountFunds | undefined {
    if (!account) return undefined;
    return funds?.find(f => accountMatches(f.account, account));
}

/** 選定證券帳戶的股票部位（持倉資料帶帳戶；股票部位有 yd_quantity） */
export function stockRowsOf(positions: readonly AccountedPosition[] | undefined, account: Account | null): ValuedStockPosition[] {
    if (!account || !positions) return [];
    return positions.filter((p): p is ValuedStockPosition => 'yd_quantity' in p && !!p.account && accountMatches(p.account, account));
}

/** 帳戶各委託的成交量簽章：交割款取得之後有變，就是又有成交（比持倉簽章多抓到同量當沖） */
export function stockFillsSignature(trades: readonly AccountedTrade[] | undefined, account: Account | null): string {
    if (!account || !trades) return '';
    return trades.filter(t => t.status.deal_quantity > 0 && accountMatches(t.account ?? t.order.account, account))
        .map(t => `${orderRowId(t)}:${t.status.deal_quantity}`).sort().join('|');
}

/** 餘額的資料時間：玉山的餘額帶實際更新時間（bridge 可能回快取），比讀到的時間早就用它 */
export function balanceDataAt(funds: AccountFunds | undefined, account: Account | null): number | null {
    const readAt = typeof funds?.updatedAt === 'number' && Number.isFinite(funds.updatedAt) ? funds.updatedAt : null;
    if (readAt === null || !account || !isEsunAccount(account)) return readAt;
    const at = Date.parse(funds?.balance?.date ?? '');
    return Number.isFinite(at) ? Math.min(readAt, at) : readAt;
}

/** 玉山 bridge 的餘額快取時間 */
const ESUN_BALANCE_CACHE_MS = 180_000;

/**
 * 玉山餘額能不能採信：帳戶資金只有金額（缺欄位會變成 0），沒有「是不是最新」，要用帳務概覽的同一份餘額確認。
 * 金額或更新時間不同、或資金是在那份快取過期後才讀的，就不是同一份，算還沒確認。
 */
export function esunBalanceDoubt(funds: AccountFunds | undefined, overview: OnDemandState<EsunAccountOverview>): string | null {
    const detail = overview.data?.balance;
    const unconfirmed = '還沒確認玉山餘額是不是最新資料，請按「更新交割款」';
    if (!detail || overview.loading || overview.error || overview.attemptedAt === null) return unconfirmed;
    const cacheEnd = overview.attemptedAt + ESUN_BALANCE_CACHE_MS - (detail.cacheAgeSec === null ? ESUN_BALANCE_CACHE_MS : detail.cacheAgeSec * 1000);
    if (!(Date.parse(funds?.balance?.date ?? '') === Date.parse(detail.updatedAt)) || !((funds?.updatedAt ?? Infinity) <= cacheEnd)) return unconfirmed;
    if (detail.availableBalance === null) return '玉山沒有回傳可用餘額';
    if (detail.availableBalance !== funds?.balance?.acc_balance) return unconfirmed;
    if (detail.isLatestData === true) return null;
    return detail.isLatestData === false ? '交割戶餘額不是最新資料' : '玉山沒有說明餘額是不是最新資料';
}

const RISK_TONE: Record<RiskLevel, Tone> = { none: 'muted', danger: 'bad', warn: 'warn', safe: 'normal' };
const RISK_TEXT: Record<RiskLevel, string> = { none: '', danger: '追繳風險', warn: '偏低', safe: '安全' };
/** 風險指標條顏色（狀態色，不隨漲跌配色翻轉） */
const RISK_BAR_TONE: Record<RiskLevel, BarTone> = { none: 'flat', danger: 'danger', warn: 'amber', safe: 'success' };

function useMoney() {
    const privMoney = usePrivacyMoney();
    return {
        privMoney,
        money: (v: number | undefined | null, signed = false) => maskMoney(formatTwd(v, signed), privMoney),
    };
}

interface StockFundsProps {
    stock: Account;
    stockFunds: AccountFunds | undefined;
    rows: ValuedStockPosition[];
    pending: number | null;
    settlementsStale: boolean;
    priorDay: boolean;
}

function StockFunds({ stock, stockFunds, rows, pending, settlementsStale, priorDay }: StockFundsProps) {
    const { privMoney, money } = useMoney();
    const route = useOrderRoute(stock);
    const [showBreakdown, setShowBreakdown] = useState(false);
    const balance = stockFunds?.balance;
    const simBlank = route?.simulation === true && !!balance && balance.acc_balance === 0;
    const cash = balance && !balance.errmsg?.trim() && !stockFunds?.error ? balance.acc_balance : null;
    const marketValue = sumStockMarketValue(rows);
    const liquidation = useStockLiquidationValue(rows);
    const summary = stockAssetSummary({ cash, liquidation, pending, settlementsStale, priorDay });

    return (
        <>
            <h3 className={styles.subTitle}>股票（{brokerName(stock)}）</h3>
            <dl className={styles.kv}>
                <Item term='交割帳戶餘額' testId='funds-balance' tone={simBlank ? 'muted' : 'normal'}>
                    {simBlank ? '模擬環境無法查詢' : balance ? money(balance.acc_balance) : '—'}
                </Item>
                <Item term='股票市值' testId='funds-market-value'>
                    {money(marketValue.value)}
                    {marketValue.incomplete && <span className={styles.badge}>部分待確認</span>}
                </Item>
                <Item term='未交割款' testId='funds-pending' className={pending === null ? undefined : styles.dir[signDir(pending)]}>
                    {pending === null ? '待確認' : money(pending, true)}
                </Item>
                <Item term='資產市值' testId='funds-total-assets' tone={summary.total === null ? 'muted' : 'normal'}>
                    {simBlank ? '—' : summary.total === null ? '待確認' : money(summary.total)}
                </Item>
                <Item term='資料時間' tone='muted'>{formatClock(stockFunds?.updatedAt)}</Item>
            </dl>
            {stockFunds?.error && <p className={styles.warning}>{stockFunds.error}</p>}
            {!simBlank && summary.total === null && (
                <p className={styles.warning} role='status' data-testid='funds-total-reasons'>{summary.reasons.join('；')}；合計待確認</p>
            )}
            <p className={styles.note}>資產市值含未交割款；信用部位以清算價值計。</p>
            <button
                type='button'
                className={styles.toggleRow}
                aria-expanded={showBreakdown}
                onClick={() => setShowBreakdown(v => !v)}
                data-testid='funds-breakdown-toggle'
            >
                {showBreakdown ? <ChevronDown size={16} aria-hidden='true' /> : <ChevronRight size={16} aria-hidden='true' />}
                資產組成（核對用）
            </button>
            {showBreakdown && (
                <dl className={styles.kv} data-testid='funds-breakdown'>
                    <Item term='交割戶餘額'>{cash === null ? '—' : money(cash)}</Item>
                    <Item term='未交割款'>{pending === null ? '待確認' : money(pending, true)}</Item>
                    {rows.length === 0 && <Item term='股票部位' tone='muted'>無</Item>}
                    {rows.map((p, i) => {
                        const v = liquidation.values[i];
                        return (
                            <Item
                                key={`${i}-${p.code}-${p.cond}-${p.direction}`}
                                term={`${p.code} ${stockPositionKind(p)} ${maskMoney(`${Math.abs(p.quantity).toLocaleString('en-US')} 股`, privMoney)}`}
                            >
                                {v === null || v === undefined ? '待確認' : money(v)}
                            </Item>
                        );
                    })}
                </dl>
            )}
        </>
    );
}

function FuturesFunds({ fut, futFunds }: { fut: Account; futFunds: AccountFunds | undefined }) {
    const { money } = useMoney();
    const route = useOrderRoute(fut);
    const margin = futFunds?.margin;
    const simBlank = route?.simulation === true && marginLooksBlank(margin);
    const risk = marginRisk(margin);
    return (
        <>
            <h3 className={styles.subTitle}>期貨（{brokerName(fut)}）</h3>
            {simBlank ? (
                <p className={styles.note}>模擬環境無法查詢保證金。</p>
            ) : (
                <>
                    <dl className={styles.kv}>
                        <Item term='權益數' testId='funds-equity'>{margin ? money(margin.equity) : '—'}</Item>
                        <Item term='可用保證金'>{margin ? money(margin.available_margin) : '—'}</Item>
                        <Item term='原始保證金' testId='funds-initial-margin'>{margin ? money(margin.initial_margin) : '—'}</Item>
                        <Item term='維持保證金' testId='funds-maintenance-margin'>{margin ? money(margin.maintenance_margin) : '—'}</Item>
                        <Item term='風險指標' tone={RISK_TONE[risk.level]} testId='funds-risk'>
                            {risk.meaningful ? `${risk.value.toFixed(0)}%（${RISK_TEXT[risk.level]}）` : '—'}
                        </Item>
                    </dl>
                    {risk.meaningful && (
                        <div
                            className={styles.riskTrack}
                            role='meter'
                            aria-label='風險指標'
                            aria-valuemin={0}
                            aria-valuemax={300}
                            aria-valuenow={Math.round(risk.value)}
                            aria-valuetext={`${risk.value.toFixed(0)}%，${RISK_TEXT[risk.level]}`}
                            data-testid='funds-risk-bar'
                        >
                            <ProgressBar percent={risk.barPercent} tone={RISK_BAR_TONE[risk.level]} />
                        </div>
                    )}
                    <dl className={styles.kv}>
                        <Item
                            term='期貨平倉損益'
                            testId='funds-settle-pnl'
                            className={margin ? styles.dir[signDir(margin.future_settle_profitloss)] : undefined}
                        >
                            {margin ? money(margin.future_settle_profitloss, true) : '—'}
                        </Item>
                        <Item term='資料時間' tone='muted'>{formatClock(futFunds?.updatedAt)}</Item>
                    </dl>
                    <p className={styles.note}>風險指標低於 200% 偏低、低於 100% 有追繳風險（多帳戶不合計）。</p>
                </>
            )}
            {futFunds?.error && (futFunds.errorKind
                ? (
                    <p className={styles.note} role='status' data-testid='funds-futures-hint' data-hint={futFunds.errorKind} title={futFunds.rawError}>
                        {futFunds.error}{futFunds.rawError ? rawReplyText(futFunds.rawError) : ''}
                    </p>
                )
                : <p className={styles.warning}>{futFunds.error}</p>)}
        </>
    );
}

/** 交割款的資料時間：玉山 bridge 可能回快取又不附年齡，一律算查詢前 25 秒 */
export function settlementDataAt(settle: Pick<SettlementState, 'at' | 'askedAt'>, account: Account | null): number | null {
    if (!isEsunAccount(account)) return settle.at;
    return settle.askedAt === null ? null : settle.askedAt - ESUN_SETTLEMENT_CACHE_MS;
}

interface ShortfallNoteProps {
    stock: Account;
    funds: AccountFunds | undefined;
    settle: SettlementState;
    /** 交割款不能採信的原因 */
    doubt: string | null;
    now: number;
}

/** 交割款夠不夠：結論（或無法判斷的原因）＋依據的餘額與兩個資料時間 */
function ShortfallNote({ stock, funds, settle, doubt, now }: ShortfallNoteProps) {
    const { money } = useMoney();
    const route = useOrderRoute(stock);
    const esun = isEsunAccount(stock);
    const { environment } = useEsunEnvironment();
    const overview = useOnDemand<EsunAccountOverview>(esun ? esunOverviewKey(environment, stock) : null);
    // 模擬環境沒有真正的交割戶；環境還不知道時也不下結論
    if (route?.simulation !== false) return null;
    const balance = funds?.balance;
    const read = balance && !balance.errmsg?.trim() && !funds?.error ? balance.acc_balance : null;
    const balanceDoubt = esun && read !== null ? esunBalanceDoubt(funds, overview) : null;
    // 玉山缺欄位時讀到的 0 不是餘額
    const cash = read === 0 && balanceDoubt ? null : read;
    const balanceAt = balanceDataAt(funds, stock);
    const result = settlementShortfall({ rows: settle.rows, settledAt: settlementDataAt(settle, stock), cash, balanceAt, balanceDoubt, settleDoubt: doubt, now });
    const time = (at: number | null) => (at === null ? '—' : isPriorTaipeiDay(at, now) ? formatTaipeiDateTime(new Date(at).toISOString()) : formatClock(at));
    const basis = (
        <p className={styles.note} data-testid='settle-check-basis'>
            依據：交割戶餘額 {cash === null ? '—' : money(cash)}（{time(balanceAt)}）、交割款（{time(settle.at)}{esun ? ' 查詢，內容最多可能早 25 秒' : ''}）。不含還沒成交的委託；按「更新交割款」會一併重讀餘額。
            {esun && '玉山餘額最多每 3 分鐘更新一次，剛轉入的款項可能還沒反映，請先看餘額的時間，不要重複轉帳。'}
        </p>
    );
    if (settle.loading || result.status === 'none') return null;
    if (result.status === 'unknown') {
        return (
            <>
                <p className={styles.note} role='status' data-testid='settle-check' data-status='unknown'>
                    無法判斷餘額夠不夠付交割款：{result.reasons.join('；')}。
                    {!result.reasons.some(r => r.includes('按「')) && '請稍後按「更新交割款」；一直無法判斷時，請向券商核對餘額與交割款。'}
                </p>
                {basis}
            </>
        );
    }
    if (result.status === 'ok') {
        return (
            <>
                <p className={styles.note} role='status' data-testid='settle-check' data-status='ok'>
                    依目前資料，餘額足夠支付到 {settleDateLabel(result.date)} 的交割款。
                </p>
                {basis}
            </>
        );
    }
    const by = settleDateLabel(result.date);
    return (
        <div data-status={result.status} data-testid='settle-check'>
            {result.status === 'short' ? (
                <InlineNote tone='danger' role='status' testId='settle-short'>
                    交割款不足：{by} 起不夠付，最多差約 {money(result.amount)}。請在扣款前轉入交割戶。
                </InlineNote>
            ) : (
                <InlineNote tone='warn' role='status' testId='settle-maybe-short'>
                    交割款可能不足：查不出今天的交割款入扣帳了沒有，{by} 起最多可能差約 {money(result.amount)}。請向券商核對餘額。
                </InlineNote>
            )}
            {basis}
        </div>
    );
}

interface SettlementCardProps {
    stock: Account | null;
    funds: AccountFunds | undefined;
    /** 交割款不足提醒用：交割款不能採信的原因（可能漏掉成交）；沒有為 null */
    settleDoubt: string | null;
    /** 按「更新交割款」時一併重讀這個帳戶的委託 */
    rereadOrders: boolean;
    settle: SettlementState & { refresh: () => void };
    pending: number | null;
    settlementsStale: boolean;
    priorDay: boolean;
    now: number;
}

function SettlementCard({ stock, funds, settleDoubt, rereadOrders, settle, pending, settlementsStale, priorDay, now }: SettlementCardProps) {
    const { money } = useMoney();
    const { environment } = useEsunEnvironment();
    // 冷卻以發出查詢的時間計算（失敗也算）；now 只會落後真實時間，畫面不會比 hook 早放行
    const cooldownSec = Math.ceil(settlementCooldownMs(settle.attemptedAt, now) / 1000);
    const canRefresh = !!stock && !settle.loading && cooldownSec === 0;
    const slots = settle.rows ? settlementSlots(settle.rows, now) : null;
    return (
        <Card title='交割行事曆' testId='account-settlements'>
            {!stock ? (
                <p className={styles.note}>尚未選擇證券帳戶。</p>
            ) : (
                <>
                    <p className={styles.note}>正＝應收、負＝應付</p>
                    {slots ? (
                        <div data-testid='funds-settlements'>
                            {slots.map(s => (
                                <div key={s.t} className={styles.settleRow}>
                                    <span className={styles.settleTag}>T+{s.t}</span>
                                    <span className={styles.settleDate}>{s.dateLabel}</span>
                                    <span className={`${styles.settleAmount} ${styles.dir[signDir(s.amount)]}`}>{money(s.amount, true)}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <p className={styles.note}>{settle.loading ? '交割款查詢中…' : '—'}</p>
                    )}
                    <dl className={styles.kv}>
                        <Item term='未交割合計' testId='settle-pending' className={pending === null ? undefined : styles.dir[signDir(pending)]}>
                            {pending === null ? '待確認' : money(pending, true)}
                        </Item>
                    </dl>
                    <ShortfallNote stock={stock} funds={funds} settle={settle} doubt={settleDoubt} now={now} />
                    {settlementsStale && <p className={styles.warning} role='status' data-testid='settle-stale'>成交後交割款尚未更新，請按「更新交割款」。</p>}
                    {priorDay && settle.rows && <p className={styles.warning} role='status' data-testid='settle-prior-day'>交割戶餘額或交割款為前一日資料，請更新。</p>}
                    {isEsunAccount(stock) && <p className={styles.note}>玉山：盤中交割款為試算，21:00 帳務更新後為正確 T+2 金額。</p>}
                    {settle.error && <AccountQueryError what='交割' error={settle.error} account={stock} testId='settle-error' />}
                    <div className={styles.actions}>
                        <span className={styles.note}>{isEsunAccount(stock) ? '查詢時間' : '資料時間'} {formatClock(settle.at)}</span>
                        <RefreshButton
                            label='更新交割款'
                            loading={settle.loading}
                            cooldownSec={settle.loading ? 0 : cooldownSec}
                            disabled={!canRefresh}
                            onClick={() => {
                                // 先記下開始讀委託的時間，交割款在這之後查才算數
                                if (rereadOrders) rereadOwnOrders(stock);
                                settle.refresh();
                                // 餘額跟著重讀，兩邊的時間才接近；同一個 30 秒間隔，只在按下時讀。讀取失敗由資金卡顯示
                                void refreshTradingState('account').catch(() => undefined);
                                // 玉山：同一份餘額是不是最新、欄位在不在，只有帳務概覽看得到
                                if (isEsunAccount(stock)) void loadEsunOverview(environment, stock);
                            }}
                            testId='funds-settle-refresh'
                        />
                    </div>
                </>
            )}
        </Card>
    );
}

/** 資金卡＋交割行事曆卡（共用同一份交割款，只查一次） */
export function FundsSections() {
    const accounts = useAccounts();
    const trading = useTradingState();
    const now = useNow(5_000);
    const stock = accounts.selectedStock;
    const fut = accounts.selectedFutures;
    const stockFunds = fundsFor(trading.funds, stock);
    const futFunds = fundsFor(trading.funds, fut);
    const settle = useSettlements(stock);
    const rows = stockRowsOf(trading.positions, stock);
    const settlementsStale = !!stock && settlementsOlderThanPositions(
        `mobile-settlements:${accountKeyOf(stock)}`, settle.at, settle.loading, stockPositionsSignature(rows),
    );
    const stream = useStreamStatus();
    const ownOrders = useSyncExternalStore(subscribeOwnOrdersRead, getOwnOrdersRead, getOwnOrdersRead);
    const doubt = fillDoubt(trading, stock, ownOrders, (isEsunAccount(stock) ? getEsunStreamStatus() : stream) === 'live');
    const ordersRead = typeof trading.queries?.orders?.updatedAt === 'number' || doubt.since !== null;
    const fills = stockFillsSignature(trading.trades, stock);
    const fillsChanged = !!stock && ordersRead && settlementsOlderThanPositions(
        `mobile-settlement-fills:${accountKeyOf(stock)}`, settle.at, settle.loading, fills,
    );
    // 玉山：交割款可能是 25 秒內的快取，這些成交要在那之前就看到才確定已算進去
    const fillsSeen = ordersRead ? fillsSeenAt(accountKeyOf(stock), fills, Date.now()) : null;
    const settledAt = settlementDataAt(settle, stock);
    const cacheMayMiss = isEsunAccount(stock) && fills !== '' && fillsSeen !== null && settledAt !== null && fillsSeen > settledAt;
    // 靠重讀委託解除疑慮時，那之前的成交不一定看得到，交割款的內容要比開始讀的時間新
    const askedBefore = doubt.since !== null && ((isEsunAccount(stock) ? settledAt : settle.askedAt) ?? 0) < doubt.since;
    const settleDoubt = doubt.text
        ?? (settlementsStale || fillsChanged || (askedBefore && !isEsunAccount(stock)) ? '成交後交割款尚未更新，請按「更新交割款」'
            : cacheMayMiss || askedBefore ? '玉山交割款可能是 25 秒前的資料，不一定包含最近的成交，請等 30 秒再按「更新交割款」'
            : null);
    const balanceAt = typeof stockFunds?.updatedAt === 'number' && Number.isFinite(stockFunds.updatedAt) ? stockFunds.updatedAt : null;
    const pending = balanceAt === null ? null : pendingSettlementAmount(settle.rows ?? undefined, balanceAt);
    const priorDay = (balanceAt !== null && isPriorTaipeiDay(balanceAt, now)) || (settle.rows !== null && isPriorTaipeiDay(settle.at, now));

    return (
        <>
            <Card title='資金' testId='account-funds'>
                {!stock ? (
                    <>
                        <h3 className={styles.subTitle}>股票</h3>
                        <p className={styles.note}>尚未選擇證券帳戶。</p>
                    </>
                ) : (
                    <StockFunds stock={stock} stockFunds={stockFunds} rows={rows} pending={pending} settlementsStale={settlementsStale} priorDay={priorDay} />
                )}
                {!fut ? (
                    <>
                        <h3 className={styles.subTitle}>期貨</h3>
                        <p className={styles.note}>尚未選擇期貨帳戶。</p>
                    </>
                ) : (
                    <FuturesFunds fut={fut} futFunds={futFunds} />
                )}
                <p className={styles.note}>餘額與保證金隨帳務同步更新，不另外輪詢（避免觸及券商查詢頻率限制）。</p>
            </Card>
            <SettlementCard stock={stock} funds={stockFunds} settleDoubt={settleDoubt} rereadOrders={doubt.reread} settle={settle} pending={pending} settlementsStale={settlementsStale} priorDay={priorDay} now={now} />
        </>
    );
}

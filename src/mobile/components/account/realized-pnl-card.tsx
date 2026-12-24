// src/mobile/components/account/realized-pnl-card.tsx — 帳戶頁「已實現損益」（規格 Phase 2；比照桌面 PnlSection／pnlFetcher）
//
// - 區間：今日／本週／本月／近 30 天／自訂（台北日期）；帳戶＝目前選定的證券與期貨帳戶。區間 UI 與成交明細卡共用
//   （period-range.tsx）。
// - 自訂：原生 <input type="date"> 起日／迄日，最多 180 天（含起訖日；customRangeProblem）；不合法時停用「查詢」並以
//   role=status 說明原因，不自動修正日期。起訖存在模組層（本次使用期間保留，不寫 storage），第一次切到自訂帶近 30 天。
// - 只在使用者展開區塊（且這個區間尚未讀過）或按「查詢」時讀取；同一區間＋帳戶 PNL_COOLDOWN_MS 內不重查；
//   含玉山帳戶時另有不分區間的滑動視窗：任意 60 秒最多 PNL_ESUN_QUERIES_PER_MIN 次（避免觸發 bridge 10 次／分限制）；
//   視窗物件 PNL_ESUN_GATE 與成交明細卡共用（兩者打同一個 bridge 端點）。
// - 資料經由 src/lib 的 fetchProfitLoss／fetchProfitLossSummary（玉山帳戶由 lib 轉往 bridge）；玉山區間先以
//   clampEsunDateRange180Days 限制在 180 天內，並以同一組日期字串讀取玉山成交明細 store（useEsunTransactionDetails）。
// - 合計規則見 src/mobile/lib/account-pnl.ts（sum 優先、列表加總後備、逐帳戶判斷）。
// - 明細列顯示商品名稱為主、代碼為次（見 PnlRow；名稱查詢沿用合約快取，每個不重複代碼最多一次）。
// - 期貨／選擇權列另列手續費、期交稅與淨損益（lib/realized-cost，只扣一次；缺值顯示「—」、不當成 0）；合計下方同樣列出，
//   與各列一致（規則見 account-pnl.ts）。證券損益券商已扣費稅。
// - 「匯出 CSV」：延遲載入（realized-csv-export.tsx），畫面一列就是檔案一列；查詢失敗或不完整時說明、不匯出。
// - 證券明細以股數（Share）查詢再換算成張：預設的 Common 會把零股截成 0 張。
// - 預估手續費退佣（lib/realized-rebate，純函式）：每列依該列券商的設定（broker-cost-settings：永豐、玉山分開）估算；
//   玉山成交明細在卡片層讀 store（hook 無條件呼叫，不適用時傳 null），每列只算一次，列、合計、玉山展開明細三處用同一個結果。
//   合計與各市場分項之後、逐筆明細之前顯示「預估退佣合計（估）」「其中買進／賣出」「退佣後損益（估）」、無法估算的筆數與各券商設定；
//   沒有月退時只顯示提示。每列與玉山展開明細另列買進、賣出兩邊的退佣（核心 src/lib/realized-rebate，桌面玉山明細共用）。只讀，沒有下單入口。
// - 統計（realized-stats-view.tsx；有明細列才顯示）：勝率、平均賺賠、每日長條、每檔合計與涵蓋期間，在本機由已查到的明細計算。
// - 永豐列（股票與期貨；帳戶不是玉山）另有「沖銷明細」展開（tw-pnl-detail，retryableLazy 延遲載入的獨立 chunk）：展開才掛載並查一次
//   fetchTwProfitDetail，收合不查、重試由使用者按。損益列表重新查詢（state.updatedAt 改變）後已展開的沖銷明細自動收合
//   （sidecar 快取 id 與列表都已換新；不自動重查）。玉山列維持既有的「交易成本明細」，沒有沖銷明細入口。
// - 永豐帳戶的暫時性／未開放失敗（account-query-notice.tsx：503、6044、AS400 未連線）以中性說明呈現並附原始訊息，
//   不列為錯誤；玉山帳戶、模擬環境不分類。

import { ChevronDown, ChevronRight } from 'lucide-react';
import { Suspense, useState } from 'react';
import { esunFillCosts, esunRefOfPnlRow } from '../../../components/esun-pnl-details';
import { useAccounts } from '../../../lib/account-store';
import { useServerInfo } from '../../../lib/server-info-store';
import {
    clampEsunDateRange180Days,
    findEsunTransactionDetail,
    isEsunAccount,
    useEsunEnvironment,
    useEsunTransactionDetails,
    type EsunTransactionDetail,
} from '../../../lib/esun';
import { maskAccountId, maskMoney, usePrivacyMode, usePrivacyMoney } from '../../../lib/privacy';
import { SHARES_PER_LOT } from '../../../lib/odd-lot';
import { finiteOrNull, futuresCost, STOCK_NET_NOTE } from '../../../lib/realized-cost';
import { canonicalBrokerCode } from '../../../lib/realized-name';
import { fetchProfitLoss, fetchProfitLossSummary, type ProfitLoss } from '../../../lib/shioaji';
import { discountText, type TradingCostSettings } from '../../../lib/trading-cost-settings';
import type { Account } from '../../../lib/types/portfolio';
import { accountKeyOf, formatClock, formatPct, formatPrice, formatShares, formatTwd, signDir } from '../../lib/account-format';
import { canLoadOnDemand, cooldownLeftSec, gateLeftSec, loadOnDemand, onDemandNow, useOnDemand } from '../../lib/account-on-demand';
import {
    aggregateRealizedPnl,
    PNL_COOLDOWN_MS,
    PNL_ESUN_GATE,
    PNL_ESUN_QUERIES_PER_MIN,
    realizedRowKey,
    type PnlHint,
    type PnlPart,
    type RealizedPnlResult,
    type RealizedPnlRow,
} from '../../lib/account-pnl';
import { brokerOfAccountKey, COST_BROKER_TEXT, COST_BROKERS, useBrokerCostSettings, type CostBroker } from '../../lib/broker-cost-settings';
import { instrumentText, realizedLookupCode, useContractName } from '../../lib/contract-names';
import { realizedRebateSourceText, realizedRebateTotals, realizedRowRebate, type RealizedRebate } from '../../lib/realized-rebate';
import * as styles from '../../styles/account.css';
import { Skeleton } from '../../ui/skeleton';
import { ModuleErrorBoundary, ModuleLoadError, retryableLazy } from '../route-error-boundary';
import { accountQueryHintKind, accountQueryHintText, rawReplyText } from './account-query-notice';
import { brokerName, CollapsibleCard, Item, RefreshButton, useNow } from './account-ui';
import { RealizedStatsView } from './realized-stats-view';
import { PeriodRangeFields, usePeriodRange, type CustomRangeSlot } from './period-range';

interface PnlPlan {
    account: Account;
    market: 'S' | 'F';
    begin: string;
    end: string;
    /** 玉山區間被裁到 180 天內 */
    clamped: boolean;
}

/** 依帳戶決定查詢區間：玉山先裁到 180 天內（lib 內部也會裁，這裡裁好才能以同一字串讀成交明細 store） */
export function pnlPlans(accounts: readonly (Account | null)[], range: { begin: string; end: string }): PnlPlan[] {
    return accounts
        .filter((a): a is Account => !!a && (a.account_type === 'S' || a.account_type === 'F'))
        .map(account => {
            const market = account.account_type as 'S' | 'F';
            if (!isEsunAccount(account)) return { account, market, begin: range.begin, end: range.end, clamped: false };
            const c = clampEsunDateRange180Days(range.begin, range.end);
            return { account, market, begin: c.beginDate, end: c.endDate, clamped: c.clamped };
        });
}

const MARKET_TEXT = { S: '證券', F: '期貨' } as const;

/** 自訂起訖（模組層：本次使用期間保留，不寫 storage）；null＝尚未切到自訂 */
const customRange: CustomRangeSlot = { current: null };

export function resetRealizedPnlCardForTest(): void {
    customRange.current = null;
}

function errorText(e: unknown): string {
    return e instanceof Error && e.message ? e.message : String(e || '查詢失敗');
}

/** 損益明細；證券以股數查詢（零股不被截成 0），數量換算成張（可有小數）供畫面與退佣沿用 */
async function fetchPnlList(p: PnlPlan): Promise<ProfitLoss[]> {
    if (p.market === 'F') return fetchProfitLoss('F', p.account, p.begin, p.end);
    const rows = await fetchProfitLoss('S', p.account, p.begin, p.end, 'Share');
    return Array.isArray(rows) ? rows.map(r => ({ ...r, quantity: r.quantity / SHARES_PER_LOT })) : rows;
}

/**
 * 逐帳戶讀取列表與彙總（任一失敗不拖垮其他帳戶），再以 aggregateRealizedPnl 合計。
 * simulation：永豐是否模擬環境（true 時錯誤不分類）；永豐帳戶的暫時性／未開放失敗改列為 hints。
 */
export async function fetchRealizedPnl(plans: readonly PnlPlan[], simulation?: boolean): Promise<RealizedPnlResult> {
    const parts = await Promise.all(plans.map(async (p): Promise<PnlPart> => {
        const [list, sum] = await Promise.allSettled([
            fetchPnlList(p),
            fetchProfitLossSummary(p.market, p.account, p.begin, p.end),
        ]);
        const label = `${brokerName(p.account)}${MARKET_TEXT[p.market]}`;
        const errors: string[] = [];
        const hints: PnlHint[] = [];
        const esun = isEsunAccount(p.account);
        const failed = (what: string, reason: unknown) => {
            const raw = errorText(reason);
            const kind = accountQueryHintKind(raw, { esun, simulation });
            if (!kind) {
                errors.push(`${label}${what}查詢失敗：${raw}`);
                return;
            }
            const text = `${label}：${accountQueryHintText('損益', kind)}`;
            const same = hints.find(h => h.text === text);
            if (same) { if (!same.raw.split('；').includes(raw)) same.raw += `；${raw}`; } else hints.push({ text, raw });
        };
        if (list.status === 'rejected') failed('損益明細', list.reason);
        if (sum.status === 'rejected' && list.status === 'rejected') failed('損益彙總', sum.reason);
        return {
            market: p.market,
            accountKey: `${p.account.broker_id}:${p.account.account_id}`,
            list: list.status === 'fulfilled' && Array.isArray(list.value) ? list.value : null,
            sum: sum.status === 'fulfilled' ? sum.value : null,
            errors,
            hints,
        };
    }));
    return aggregateRealizedPnl(parts);
}

export const REBATE_TEXT = {
    total: '預估退佣合計（估）',
    split: '其中買進／賣出',
    after: '退佣後損益（估）',
    note: '退佣＝買進＋賣出手續費 ×（1 − 折數），依「帳戶 › 交易成本」各券商設定估算；永豐以成交價金估算手續費，玉山的平倉手續費用成交明細。實際以券商入帳為準，期貨不計退佣。',
    off: '目前的交易成本設定沒有月退（折數 10 或成交即折），沒有退佣可顯示；可在「帳戶 › 交易成本」依券商設定。',
    unknown: (n: number) => `${n} 筆缺成交價或數量，無法估算退佣，未計入。`,
} as const;

/** 「月退 6 折」「成交即折 2.8 折」「無折扣」 */
export function costModeText(s: Pick<TradingCostSettings, 'feeDiscount' | 'rebateMode'>): string {
    if (s.feeDiscount >= 1) return '無折扣';
    return `${s.rebateMode === 'monthly' ? '月退' : '成交即折'} ${discountText(s.feeDiscount)} 折`;
}

/** 永豐列的沖銷明細查詢對象（玉山列、找不到帳戶時為 null） */
export interface TwPnlTarget {
    account: Account;
    market: 'S' | 'F';
}

/** 列所屬的永豐帳戶（依 accountKey＋市場對回查詢計畫；玉山帳戶沒有沖銷明細查詢） */
export function twPnlTargetOf(row: Pick<RealizedPnlRow, 'market' | 'accountKey'>, plans: readonly Pick<PnlPlan, 'account' | 'market'>[]): TwPnlTarget | null {
    const plan = plans.find(p => p.market === row.market && `${p.account.broker_id}:${p.account.account_id}` === row.accountKey);
    if (!plan || isEsunAccount(plan.account) || plan.account.account_type !== row.market) return null;
    return { account: plan.account, market: plan.market };
}

/** 一列的玉山成交明細（applies＝玉山證券列）、預估退佣與所用的設定（列、合計、展開明細共用）；tw＝永豐沖銷明細對象 */
interface RowInfo {
    esun: { applies: boolean; detail: EsunTransactionDetail | undefined };
    rebate: RealizedRebate;
    settings: TradingCostSettings;
    tw: TwPnlTarget | null;
}

// 沖銷明細：使用者展開時才載入的獨立 chunk（含 lib/tw-account-detail）；載入失敗可重試
const TwPnlDetailLazy = retryableLazy(() => import('./tw-pnl-detail').then(m => m.TwPnlDetail), 'TwPnlDetail');
// 匯出 CSV：有明細列時才載入；模組先載入，按下時才能在手勢內開分享面板
const RealizedCsvExportLazy = retryableLazy(() => import('./realized-csv-export').then(m => m.RealizedCsvExport), 'RealizedCsvExport');
const resetRealizedCsvExport = () => { RealizedCsvExportLazy.reset(); };
const resetTwPnlDetail = () => { TwPnlDetailLazy.reset(); };

/**
 * 永豐列的「沖銷明細」展開。open 記下展開當時的列表版本（查詢時間）：列表重新查詢後版本不同 → 自動收合，
 * 不拿舊列去重查（使用者再按一次才查）。
 */
function TwRowDetail({ row, target, version }: { row: RealizedPnlRow; target: TwPnlTarget; version: number }) {
    const [openAt, setOpenAt] = useState<number | null>(null);
    const open = openAt !== null && openAt === version;
    return (
        <>
            <button type='button' className={styles.toggleRow} aria-expanded={open} onClick={() => setOpenAt(open ? null : version)} data-testid='pnl-tw-detail-toggle'>
                {open ? <ChevronDown size={16} aria-hidden='true' /> : <ChevronRight size={16} aria-hidden='true' />}
                沖銷明細
            </button>
            {open && (
                <ModuleErrorBoundary onRetry={resetTwPnlDetail} fallback={props => <ModuleLoadError {...props} testId='pnl-tw-load-error' />}>
                    <Suspense fallback={<Skeleton label='沖銷明細載入中…' rows={2} testId='pnl-tw-chunk-loading' />}>
                        <TwPnlDetailLazy account={target.account} market={target.market} row={row} />
                    </Suspense>
                </ModuleErrorBoundary>
            )}
        </>
    );
}

function EsunDetailView({ detail, row, info }: { detail: EsunTransactionDetail; row: RealizedPnlRow; info: RowInfo }) {
    const priv = usePrivacyMode();
    const privMoney = usePrivacyMoney();
    const money = (n: number | null) => maskMoney(formatTwd(n), privMoney);
    const signed = (n: number | null) => maskMoney(formatTwd(n, true), privMoney);
    const price = (n: number | null) => maskMoney(formatPrice(n), privMoney);
    const shares = (n: number | null) => maskMoney(formatShares(n), privMoney);
    const costs = esunFillCosts(detail.fills);
    const rebate = info.rebate.status === 'ok' ? info.rebate.rebate : null;
    const withRebate = rebate !== null && Number.isFinite(row.pnl) ? row.pnl + rebate : null;
    const rebateSource = realizedRebateSourceText(info.rebate, detail.action === 'Buy');
    const side = detail.action === 'Buy' ? '買進' : detail.action === 'Sell' ? '賣出' : '';
    return (
        <div className={styles.detailBox} data-testid='pnl-esun-detail'>
            <dl className={styles.kv}>
                <Item term='交易類別'>{`${detail.tradeTypeLabel || '—'}${side ? ` ${side}` : ''}`}</Item>
                <Item term='成交均價'>{price(detail.avgPrice)}</Item>
                <Item term='股數'>{shares(detail.shares)}</Item>
                <Item term='價金小計'>{money(detail.priceQty)}</Item>
                <Item term='成本'>{money(detail.cost)}</Item>
                <Item term='收入'>{money(detail.income)}</Item>
                <Item term='已實現損益' className={styles.dir[signDir(detail.realizedPnl)]}>{signed(detail.realizedPnl)}</Item>
                <Item term='獲利率' className={styles.dir[signDir(detail.realizedPnlPct)]}>{maskMoney(formatPct(detail.realizedPnlPct), privMoney)}</Item>
            </dl>
            <h4 className={styles.subTitle}>交易成本（逐筆成交加總）</h4>
            <dl className={styles.kv}>
                <Item term='手續費'>{money(costs.fee)}</Item>
                <Item term='交易稅'>{money(costs.tax)}</Item>
                <Item term='證所稅'>{money(costs.capitalGainsTax)}</Item>
                <Item term='融券手續費'>{money(costs.shortFee)}</Item>
                <Item term='成本合計' testId='pnl-esun-cost-total'>{money(costs.total)}</Item>
                {rebate !== null && (
                    <>
                        <Item term={`預估退佣（月退 ${discountText(info.settings.feeDiscount)} 折）`} testId='pnl-esun-rebate'>{money(rebate)}</Item>
                        <Item term='買進退佣' testId='pnl-esun-rebate-buy'>{money(info.rebate.buyRebate)}</Item>
                        <Item term='賣出退佣' testId='pnl-esun-rebate-sell'>{money(info.rebate.sellRebate)}</Item>
                        <Item term='退佣後損益（估）' className={styles.dir[signDir(withRebate)]} testId='pnl-esun-after-rebate'>{signed(withRebate)}</Item>
                    </>
                )}
            </dl>
            {rebate !== null && rebateSource && <p className={styles.note} data-testid='pnl-esun-rebate-source'>{rebateSource}</p>}
            <h4 className={styles.subTitle}>逐筆成交</h4>
            {detail.fills.length === 0 ? (
                <p className={styles.note}>券商未提供逐筆成交。</p>
            ) : (
                detail.fills.map((f, i) => (
                    <div key={`${f.orderNo}-${f.tradeDate}-${f.tradeTime}-${i}`} className={styles.fillCard}>
                        <div className={styles.fillHead}>
                            <span>{`${f.tradeDate || '—'}${f.tradeTime ? ` ${f.tradeTime}` : ''}`}</span>
                            <span>書號 {f.orderNo ? maskAccountId(f.orderNo, priv || privMoney) : '—'}</span>
                        </div>
                        <dl className={styles.kv}>
                            <Item term='成交價／股數'>{price(f.price)} × {f.shares === null ? '—' : maskMoney(f.shares.toLocaleString('en-US'), privMoney)}</Item>
                            <Item term='價金'>{money(f.priceQty)}</Item>
                            <Item term='手續費／交易稅'>{money(f.fee)} / {money(f.tax)}</Item>
                            {(f.capitalGainsTax !== null || f.shortFee !== null) && (
                                <Item term='證所稅／融券手續費'>{money(f.capitalGainsTax)} / {money(f.shortFee)}</Item>
                            )}
                            <Item term='淨收付'>{signed(f.netAmount)}</Item>
                            <Item term='損益' className={styles.dir[signDir(f.realizedPnl)]}>{signed(f.realizedPnl)}</Item>
                        </dl>
                    </div>
                ))
            )}
        </div>
    );
}

/** 玉山證券列的「交易成本明細」展開 */
function EsunRowDetail({ row, info }: { row: RealizedPnlRow; info: RowInfo }) {
    const detail = info.esun.detail;
    const [open, setOpen] = useState(false);
    return (
        <>
            <button type='button' className={styles.toggleRow} aria-expanded={open} onClick={() => setOpen(v => !v)} data-testid='pnl-esun-detail-toggle'>
                {open ? <ChevronDown size={16} aria-hidden='true' /> : <ChevronRight size={16} aria-hidden='true' />}
                交易成本明細
            </button>
            {open && (detail ? <EsunDetailView detail={detail} row={row} info={info} /> : <p className={styles.note}>尚未取得對應的玉山成交明細，請重新查詢。</p>)}
        </>
    );
}

/** 列本身帶的商品名稱（列的 name、玉山成交明細的 stk_na）；沒有為 null */
function knownRowName(row: RealizedPnlRow, info: RowInfo): string | null {
    const own = (row as { name?: unknown }).name;
    return (typeof own === 'string' && own.trim()) || info.esun.detail?.name || null;
}

/**
 * 一列已實現損益：商品名稱為主、代碼為次（同自選列）。名稱依序取列本身的 name、玉山成交明細的 stk_na，
 * 都沒有才查合約快取（lib/contract-names：每個不重複代碼最多一次合約查詢，失敗只顯示代碼）。
 * 名稱載入前第一行是代碼、第二行是市場與日期；名稱到達後第一行換成名稱、代碼移到第二行開頭。名稱完整顯示，過長時換行（列高增加；不再單行省略）。
 */
function PnlRow({ row, info, showDate, version }: { row: RealizedPnlRow; info: RowInfo; showDate: boolean; version: number }) {
    const privMoney = usePrivacyMoney();
    const esun = info.esun;
    const rebate = info.rebate.status === 'ok' ? info.rebate.rebate : null;
    const plain = (n: number | null) => maskMoney(n === null ? '—' : n.toLocaleString('en-US'), privMoney);
    const code = canonicalBrokerCode(String(row.code ?? '')) || String(row.code ?? '');
    const known = knownRowName(row, info);
    const lookup = realizedLookupCode(code, row.market);
    const name = useContractName(known ? code : lookup, known);
    const meta = [name ? code : '', MARKET_TEXT[row.market], showDate && row.date ? row.date : ''].filter(Boolean).join(' · ');
    return (
        <div className={styles.pnlItem} data-testid='pnl-row' role='group' aria-label={`${instrumentText(code, name)} 已實現損益`}>
            <div className={styles.pnlRow}>
                <span className={styles.pnlCode}>
                    <span className={styles.pnlName} data-testid='pnl-name'>{name ?? code}</span>
                    <span className={styles.pnlMeta}>{meta}</span>
                </span>
                <span className={styles.pnlQty}>
                    {maskMoney(`${Math.abs(row.quantity).toLocaleString('en-US')}${row.market === 'S' ? '張' : '口'}`, privMoney)}
                </span>
                <span className={`${styles.pnlValue} ${styles.dir[signDir(row.pnl)]}`}>{maskMoney(formatTwd(row.pnl, true), privMoney)}</span>
            </div>
            {row.market === 'F' && <FuturesCostLine row={row} />}
            {rebate !== null && (
                <p className={styles.pnlRebateLine} data-testid='pnl-row-rebate'>
                    {/* 三段各自不拆行（「≈」不與金額拆開），只在段與段之間換行 */}
                    <span className={styles.nowrap}>退佣 ≈ {maskMoney(formatTwd(rebate), privMoney)}</span>
                    <span className={styles.nowrap}>（買 {plain(info.rebate.buyRebate)}＋賣 {plain(info.rebate.sellRebate)}）</span>・<span className={styles.nowrap}>退佣後 ≈ {maskMoney(formatTwd(row.pnl + rebate, true), privMoney)}</span>
                </p>
            )}
            {esun.applies && <EsunRowDetail row={row} info={info} />}
            {info.tw && <TwRowDetail row={row} target={info.tw} version={version} />}
        </div>
    );
}

/** 期貨／選擇權列的手續費、期交稅與淨損益；缺值顯示「—」 */
function FuturesCostLine({ row }: { row: RealizedPnlRow }) {
    const privMoney = usePrivacyMoney();
    const { fee, tax } = row as { fee?: unknown; tax?: unknown };
    const net = futuresCost(row)?.net ?? null;
    const cost = (v: unknown) => {
        const n = finiteOrNull(v);
        return n === null ? '—' : maskMoney(formatTwd(Math.abs(n)), privMoney);
    };
    return (
        <p className={styles.pnlRebateLine} data-testid='pnl-row-cost'>
            <span className={styles.nowrap}>手續費 {cost(fee)}</span>・<span className={styles.nowrap}>期交稅 {cost(tax)}</span>・<span className={styles.nowrap}>
                淨損益 <span className={styles.dir[signDir(net)]}>{net === null ? '—' : maskMoney(formatTwd(net, true), privMoney)}</span>
            </span>
        </p>
    );
}

/** 合計下方的期貨費稅與淨損益（沒有期貨列時不顯示） */
function CostSummary({ result }: { result: RealizedPnlResult }) {
    const privMoney = usePrivacyMoney();
    const { cost, net } = result;
    if (cost.rows + cost.missing === 0) return null;
    const known = cost.missing === 0;
    const money = (v: number) => (known ? maskMoney(formatTwd(v), privMoney) : '—');
    return (
        <div data-testid='pnl-cost'>
            <dl className={styles.kv}>
                <Item term='期貨手續費' testId='pnl-cost-fee'>{money(cost.fee)}</Item>
                <Item term='期交稅' testId='pnl-cost-tax'>{money(cost.tax)}</Item>
                <Item term='淨損益' className={styles.dir[signDir(net)]} testId='pnl-cost-net'>
                    {net === null ? '—' : maskMoney(formatTwd(net, true), privMoney)}
                </Item>
            </dl>
            <p className={styles.note} role={known ? undefined : 'status'} data-testid='pnl-cost-note'>
                {known ? '合計的期貨損益未扣手續費與期交稅，淨損益已扣。' : '部分期貨損益缺手續費或期交稅，無法計算淨損益。'}
                {result.rows.some(r => r.market === 'S') ? `${STOCK_NET_NOTE}。` : ''}
            </p>
        </div>
    );
}

function PnlRows({ result, infos, showDate, version }: { result: RealizedPnlResult; infos: readonly RowInfo[]; showDate: boolean; version: number }) {
    return (
        <div data-testid='pnl-rows'>
            {result.rows.map((r, i) => <PnlRow key={realizedRowKey(r, i)} row={r} info={infos[i]!} showDate={showDate} version={version} />)}
        </div>
    );
}

/** 合計與各市場分項之後的退佣合計、退佣後損益與設定說明；股票列都沒有月退時只顯示提示 */
function RebateSummary({ result, infos, costs }: { result: RealizedPnlResult; infos: readonly RowInfo[]; costs: Record<CostBroker, TradingCostSettings> }) {
    const privMoney = usePrivacyMoney();
    const totals = realizedRebateTotals(infos.map(i => i.rebate));
    const stockRows = result.rows.filter(r => r.market === 'S');
    if (!totals.applies) {
        return stockRows.length > 0 ? <p className={styles.note} data-testid='pnl-rebate-off'>{REBATE_TEXT.off}</p> : null;
    }
    // 以淨損益為基準（證券已含費稅、期貨已扣費稅）；期貨缺費稅時未知
    const after = result.net === null ? null : result.net + totals.rebate;
    const brokers = COST_BROKERS.filter(b => stockRows.some(r => brokerOfAccountKey(r.accountKey) === b));
    return (
        <div data-testid='pnl-rebate'>
            <dl className={styles.kv}>
                {/* 標籤已寫「估」：數值不加「≈」（鍵值欄的長數值依 overflowWrap 換行，「≈」單獨落到上一行不好看） */}
                <Item term={REBATE_TEXT.total} testId='pnl-rebate-total'>{maskMoney(formatTwd(totals.rebate), privMoney)}</Item>
                <Item term={REBATE_TEXT.split} testId='pnl-rebate-split'>
                    {`${maskMoney(formatTwd(totals.buy), privMoney)}／${maskMoney(formatTwd(totals.sell), privMoney)}`}
                </Item>
                <Item term={REBATE_TEXT.after} className={styles.dir[signDir(after)]} testId='pnl-total-after-rebate'>
                    {after === null ? '—' : maskMoney(formatTwd(after, true), privMoney)}
                </Item>
            </dl>
            {totals.unknown > 0 && <p className={styles.note} role='status' data-testid='pnl-rebate-unknown'>{REBATE_TEXT.unknown(totals.unknown)}</p>}
            <p className={styles.note} data-testid='pnl-rebate-settings'>
                {brokers.map(b => `${COST_BROKER_TEXT[b]}：${costModeText(costs[b])}`).join('｜')}
            </p>
            <p className={styles.note}>{REBATE_TEXT.note}</p>
        </div>
    );
}

export function RealizedPnlCard() {
    const { selectedStock, selectedFutures } = useAccounts();
    const env = useEsunEnvironment();
    const info = useServerInfo();
    const simulation = typeof info?.simulation === 'boolean' ? info.simulation : undefined;
    const privMoney = usePrivacyMoney();
    const [open, setOpen] = useState(false);
    // 展開時每秒重繪（冷卻倒數）；收合時只需跟上日期變化
    const now = useNow(open ? 1_000 : 60_000);
    const picker = usePeriodRange(customRange, now);
    const { range, problem } = picker;
    const plans = pnlPlans([selectedStock, selectedFutures], range);
    const hasEsun = plans.some(p => isEsunAccount(p.account));
    // 自訂區間不合法：沒有 key（不讀取、「查詢」停用）
    const key = plans.length && !problem
        ? `pnl:${plans.map(p => `${accountKeyOf(p.account)}@${p.begin}~${p.end}`).join('|')}${hasEsun ? `:${env.environment}` : ''}`
        : null;
    const state = useOnDemand<RealizedPnlResult>(key);
    // useNow 只負責每秒重繪；冷卻以快取的時鐘計算（與 loadOnDemand 同一來源）
    const clockNow = onDemandNow();
    const gate = hasEsun ? PNL_ESUN_GATE : undefined;
    const gateLeft = gate ? gateLeftSec(gate, clockNow) : 0;
    const canLoad = !!key && canLoadOnDemand(state, PNL_COOLDOWN_MS, clockNow) && gateLeft === 0;
    const load = () => {
        if (!key) return;
        const snapshot = plans;
        // 冷卻與玉山視窗由 loadOnDemand 在呼叫當下再判斷一次（被擋下時不發請求）
        void loadOnDemand(key, () => fetchRealizedPnl(snapshot, simulation), PNL_COOLDOWN_MS, gate);
    };
    const toggle = () => {
        const next = !open;
        setOpen(next);
        // 展開時只在這個區間尚未讀過時讀取一次（之後由「查詢」更新）
        if (next && state.data === null && !state.loading && canLoad) load();
    };
    const result = state.data;
    const money = (v: number | null) => maskMoney(formatTwd(v, true), privMoney);

    // 退佣：各券商設定＋玉山成交明細（卡片層讀 store；hook 無條件呼叫，沒有玉山證券帳戶時傳 null）
    const costs = useBrokerCostSettings();
    const esunPlan = plans.find(p => p.market === 'S' && esunRefOfPnlRow({ market: 'S', accountKey: `${p.account.broker_id}:${p.account.account_id}` }) !== null) ?? null;
    const esunSnapshot = useEsunTransactionDetails(esunPlan ? esunPlan.account : null, esunPlan?.begin ?? '', esunPlan?.end ?? '');
    const infos: RowInfo[] = (result?.rows ?? []).map((row) => {
        const ref = esunRefOfPnlRow(row);
        const applies = !!ref && !!esunPlan && esunPlan.account.broker_id === ref.broker_id && esunPlan.account.account_id === ref.account_id;
        const detail = applies ? findEsunTransactionDetail(esunSnapshot?.details, row) : undefined;
        const settings = costs[brokerOfAccountKey(row.accountKey)];
        return { esun: { applies, detail }, rebate: realizedRowRebate(row, settings, detail), settings, tw: twPnlTargetOf(row, plans) };
    });

    return (
        <CollapsibleCard title='已實現損益' open={open} onToggle={toggle} testId='account-pnl'>
            {!plans.length ? (
                <p className={styles.note}>尚未選擇帳戶。</p>
            ) : (
                <>
                    <PeriodRangeFields picker={picker} now={now} testIdPrefix='pnl' />
                    {state.loading && !result && <p className={styles.note}>已實現損益查詢中…</p>}
                    {!state.loading && !result && !state.error && !problem && <p className={styles.note} data-testid='pnl-idle'>按「查詢」讀取這個區間的已實現損益。</p>}
                    {result && (
                        <>
                            <div className={styles.totalLine} data-testid='pnl-total'>
                                <span>合計（{result.rows.length} 筆）</span>
                                <span className={`${styles.totalValue} ${styles.dir[signDir(result.total)]}`}>
                                    {result.total === null ? '—' : money(result.total)}
                                </span>
                            </div>
                            {result.markets.length > 1 && (
                                <dl className={styles.kv}>
                                    {result.markets.map(m => (
                                        <Item key={`${m.market}:${m.accountKey}`} term={`${MARKET_TEXT[m.market]}${m.source === 'list' ? '（明細加總）' : ''}`} className={styles.dir[signDir(m.total)]}>
                                            {m.total === null ? '查詢失敗' : money(m.total)}
                                        </Item>
                                    ))}
                                </dl>
                            )}
                            <CostSummary result={result} />
                            {result.incomplete && (result.errors.length === 0 && result.hints.length > 0
                                ? <p className={styles.note} role='status' data-testid='pnl-incomplete'>部分帳戶暫時查不到資料，合計只含成功的帳戶。</p>
                                : <p className={styles.warning} role='status' data-testid='pnl-incomplete'>部分帳戶查詢失敗，合計只含成功的帳戶。</p>)}
                            {result.errors.map(e => <p key={e} className={styles.warning} role='alert'>{e}</p>)}
                            {result.hints.map(h => (
                                <p key={h.text} className={styles.note} role='status' data-testid='pnl-hint' title={h.raw}>{h.text}{rawReplyText(h.raw)}</p>
                            ))}
                            {/* 退佣放在合計與各市場分項之後、逐筆明細之前（合計與分項不被說明文字隔開） */}
                            <RebateSummary result={result} infos={infos} costs={costs} />
                            {result.rows.length === 0
                                ? <p className={styles.note}>這個區間沒有已實現損益。</p>
                                : (
                                    <>
                                        <RealizedStatsView result={result} range={range} nameAt={i => knownRowName(result.rows[i]!, infos[i]!)} />
                                        <PnlRows result={result} infos={infos} showDate={range.begin !== range.end} version={state.updatedAt ?? 0} />
                                    </>
                                )}
                        </>
                    )}
                    {state.error && <p className={styles.warning} role='alert'>已實現損益查詢失敗：{state.error}</p>}
                    {hasEsun && (
                        <p className={styles.note} data-testid='pnl-esun-limit'>
                            {!problem && plans.some(p => p.clamped) ? '玉山查詢區間最長 180 天，已自動縮短。' : `玉山已實現損益最長查詢 180 天，每分鐘最多查詢 ${PNL_ESUN_QUERIES_PER_MIN} 次。`}
                        </p>
                    )}
                    <div className={styles.actions}>
                        <span className={styles.note}>資料時間 {formatClock(state.updatedAt)}</span>
                        <RefreshButton
                            label='查詢'
                            loading={state.loading}
                            cooldownSec={state.loading || !key ? 0 : Math.max(cooldownLeftSec(state, PNL_COOLDOWN_MS, clockNow), gateLeft)}
                            disabled={!canLoad}
                            onClick={load}
                            testId='pnl-query'
                        />
                        {result && result.rows.length > 0 && (
                            <ModuleErrorBoundary
                                onRetry={resetRealizedCsvExport}
                                fallback={({ retry }) => (
                                    <button type='button' className={styles.smallButton} data-testid='pnl-export-retry' onClick={retry}>匯出載入失敗，重試</button>
                                )}
                            >
                                <Suspense fallback={null}>
                                    <RealizedCsvExportLazy
                                        result={result}
                                        accounts={plans.map(p => p.account)}
                                        knownNames={infos.map(i => i.esun.detail?.name)}
                                        loading={state.loading}
                                        error={state.error}
                                    />
                                </Suspense>
                            </ModuleErrorBoundary>
                        )}
                    </div>
                </>
            )}
        </CollapsibleCard>
    );
}

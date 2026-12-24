// 帳戶頁（規格 §6.7、§10）：風控一鍵鎖單（鎖定立即生效、解除需滑動確認）、
// 「手動下單確認」一律顯示鎖定開啟且不可關閉（帳戶頁本身不寫入；開啟由 start.ts 的 pinManualOrderConfirm 維持）、
// 明示鎖定只對本裝置有效且同一瀏覽器的桌面網頁版也會套用、遮蔽金額；
// 資金／交割行事曆／交易額度／已實現損益／玉山帳務概覽／永豐預收（按需讀取＋冷卻）、三個樁的掛載位置。
import { readFileSync } from 'node:fs';
import { createElement, StrictMode, useSyncExternalStore } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
    const riskListeners = new Set<() => void>();
    return {
        risk: { enabled: false, maxQty: 0, maxDailyLoss: 0, locked: false, escCancelAll: false, confirmManualOrders: false, orderLineLock: false },
        riskListeners,
        setRiskSettings: vi.fn(),
        privMoney: false,
        accounts: {} as Record<string, unknown>,
        trading: {} as Record<string, unknown>,
        route: { simulation: false } as { simulation: boolean | undefined },
        fetchSettlements: vi.fn(),
        fetchTrades: vi.fn(),
        stream: 'live',
        refreshTradingState: vi.fn(async () => undefined),
        fetchHealth: vi.fn(),
        shareHealth: vi.fn(<T,>(p: T) => p),
        fetchInfo: vi.fn(),
        notify: vi.fn(),
        fetchProfitLoss: vi.fn(),
        fetchProfitLossSummary: vi.fn(),
        fetchTradingLimits: vi.fn(),
        fetchStockReserveSummary: vi.fn(),
        fetchStockReserveDetail: vi.fn(),
        fetchEarmarkingDetail: vi.fn(),
        fetchAccountOverview: vi.fn(),
        fetchTransactions: vi.fn(),
        refreshHealth: vi.fn(async () => null),
        esunHealth: null as unknown,
        esunTx: null as unknown,
        info: { version: '1.7.10', simulation: true } as unknown,
        usage: null as unknown,
        setThemeSettings: vi.fn(),
        setPrivacyMoney: vi.fn(),
        contracts: {} as Record<string, { code: string; name: string }>,
        ensureContract: vi.fn(),
        // S1：lib 的送單／改單／刪單（帳戶頁任何入口都不得呼叫）
        send: {
            placeStockOrder: vi.fn(),
            placeFuturesOrder: vi.fn(),
            placeComboOrder: vi.fn(),
            cancelOrder: vi.fn(),
            cancelVerifiedOrder: vi.fn(),
            cancelOrders: vi.fn(),
            cancelComboOrder: vi.fn(),
            updateOrderPrice: vi.fn(),
            updateOrderQty: vi.fn(),
        },
        esunSend: { placeStockOrder: vi.fn(), cancelOrder: vi.fn() },
        /** 永豐沖銷明細（延遲載入的 tw-pnl-detail 經 lib/tw-account-detail 呼叫） */
        fetchTwProfitDetail: vi.fn(),
    };
});

vi.mock('../../lib/risk', () => ({
    getDailyPnl: () => 0,
    getDailyPnlKnown: () => false,
    dailyLossLimitReached: () => false,
    subscribeRiskSettings: () => () => undefined,
    useRiskSettings: () => useSyncExternalStore(
        (l: () => void) => { m.riskListeners.add(l); return () => { m.riskListeners.delete(l); }; },
        () => m.risk,
    ),
    setRiskSettings: (next: object) => {
        m.setRiskSettings(next);
        m.risk = { ...m.risk, ...next };
        m.riskListeners.forEach(l => l());
    },
}));
vi.mock('../../lib/privacy', () => ({
    maskMoney: (text: string, priv: boolean) => (priv ? '•••••' : text),
    maskAccountId: (id: string, priv: boolean) => (priv ? `••${id.slice(-2)}` : id),
    usePrivacyMoney: () => m.privMoney,
    usePrivacyMode: () => false,
    setPrivacyMoney: m.setPrivacyMoney,
    setPrivacyMode: vi.fn(),
}));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => m.accounts }));
vi.mock('../../lib/trading-state', () => ({ useTradingState: () => m.trading, getTradingState: () => { ((m.trading.queries ??= {}) as Record<string, unknown>).positions ??= { updatedAt: null }; return m.trading; }, subscribeTradingState: () => () => undefined, refreshTradingState: m.refreshTradingState }));
vi.mock('../../lib/flash-account', () => ({
    accountMatches: (a?: { account_type: string; broker_id: string; account_id: string } | null, b?: { account_type: string; broker_id: string; account_id: string } | null) =>
        !!a && !!b && a.account_type === b.account_type && a.broker_id === b.broker_id && a.account_id === b.account_id,
}));
vi.mock('../../lib/esun', () => ({
    esunTradeService: {
        subscribe: () => () => undefined,
        refreshHealth: m.refreshHealth,
        getBridgeHealth: () => m.esunHealth,
        fetchAccountOverview: m.fetchAccountOverview,
        fetchTransactions: m.fetchTransactions,
        ...m.esunSend,
    },
    isEsunAccount: (a?: { broker_id?: string } | null) => !!a?.broker_id?.startsWith('ESUN'),
    isEsunBroker: (b?: string | null) => !!b?.startsWith('ESUN'),
    useEsunEnvironment: () => ({ environment: 'SIMULATION', isSimulation: true }),
    clampEsunDateRange180Days: (beginDate: string, endDate: string) => ({ beginDate, endDate, clamped: false }),
    findEsunTransactionDetail: (details: { rowId: number }[] | undefined, row: { id: number }) => details?.find(d => d.rowId === row.id),
    useEsunTransactionDetails: (ref: unknown) => (ref ? m.esunTx : null),
    getEsunInventoryDetailsSnapshot: () => null,
    subscribeEsunInventoryDetails: () => () => undefined,
    findEsunInventoryDetail: () => undefined,
}));
vi.mock('../../lib/esun/stream', () => ({ getEsunStreamStatus: () => 'live' }));
vi.mock('../../lib/stream', () => ({ getLastHeartbeat: () => 0, streamConnectionEpoch: () => 3 }));
vi.mock('../../hooks/use-stream', () => ({ useStreamStatus: () => m.stream }));
vi.mock('../../hooks/use-monitor-resource', () => ({ useMonitorResource: () => ({ data: m.usage, error: '', updated: null, base: '' }) }));
vi.mock('../../lib/server-info-store', () => ({ useServerInfo: () => m.info, knownServerInfo: () => m.info }));
// 伺服器卡把 health 讀取登記給前景憑證提醒（lib/ca-expiry-check.ts）；這裡只需原樣傳回，不載入提醒模組的相依
vi.mock('../lib/ca-expiry-check', () => ({ shareHealth: m.shareHealth }));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../../lib/shioaji', () => ({
    fetchSettlements: m.fetchSettlements,
    fetchTrades: m.fetchTrades,
    fetchHealth: m.fetchHealth,
    fetchInfo: m.fetchInfo,
    // 測試資料的證券數量以張寫；帶 unit=Share 時回股數（同真正的 lib）
    fetchProfitLoss: async (...args: unknown[]) => {
        const rows = await m.fetchProfitLoss(...args);
        return args[4] === 'Share' ? rows.map((r: { quantity: number }) => ({ ...r, quantity: r.quantity * 1000 })) : rows;
    },
    fetchProfitLossSummary: m.fetchProfitLossSummary,
    fetchTradingLimits: m.fetchTradingLimits,
    fetchStockReserveSummary: m.fetchStockReserveSummary,
    fetchStockReserveDetail: m.fetchStockReserveDetail,
    fetchEarmarkingDetail: m.fetchEarmarkingDetail,
    ...m.send,
}));
vi.mock('../../lib/tw-account-detail', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../lib/tw-account-detail')>()),
    fetchTwProfitDetail: m.fetchTwProfitDetail,
}));
vi.mock('../../lib/settle-date', () => ({ settleDateLabel: (raw: string) => raw, bizDateLabel: (t: number) => `biz+${t}` }));
vi.mock('../../lib/realized-name', () => ({ canonicalBrokerCode: (c: string) => c.trim(), realizedCodeCandidates: (c: string) => [c.trim()] }));
// 已實現損益列的名稱：合約快取（每個代碼一次 ensureContract；未知代碼查詢失敗）
vi.mock('../../lib/contracts-cache', () => ({
    useContract: (code: string | null) => (code ? m.contracts[code] : undefined),
    ensureContract: m.ensureContract,
    getCachedContract: (code: string) => m.contracts[code],
}));
vi.mock('../../lib/theme-store', () => ({ useThemeSettings: () => ({ mode: 'dark', convention: 'tw', fontScale: 1.15 }), setThemeSettings: m.setThemeSettings }));
vi.mock('../components/account-switch-sheet', () => ({
    AccountSwitchSheet: () => null,
    mobileAccountLabel: (a: { account_id: string }) => `***${a.account_id.slice(-4)}`,
}));
vi.mock('../components/route-badge', () => ({ RouteBadge: () => null, useOrderRoute: () => m.route }));
// 三個樁由別的任務實作：這裡換成可辨識的節點，只驗證掛載位置
vi.mock('../components/account/trading-cost-section', () => ({ TradingCostSection: () => createElement('div', { 'data-testid': 'stub-trading-cost' }) }));
vi.mock('../components/account/device-settings-section', () => ({ DeviceSettingsSection: () => createElement('div', { 'data-testid': 'stub-device-settings' }) }));
vi.mock('../components/account/esun-reconnect-section', () => ({ EsunReconnectSection: () => createElement('div', { 'data-testid': 'stub-esun-reconnect' }) }));
// 交易環境（玉山模擬／正式切換）有自己的測試（env-switch-section.test.tsx）：這裡只驗證掛在連線卡內
vi.mock('../components/account/env-switch-section', () => ({ EnvSwitchSection: () => createElement('div', { 'data-testid': 'stub-env-switch' }) }));

import { loadTradingLimits, resetTradingLimitsForTest, TRADING_LIMITS_MIN_REFRESH_MS } from '../hooks/use-trading-limits';
import { resetOnDemandForTest } from '../lib/account-on-demand';
import { PNL_ESUN_QUERIES_PER_MIN } from '../lib/account-pnl';
import { resetContractNamesForTest } from '../lib/contract-names';
import { createScrollMemory, ScrollRestorer } from '../lib/scroll-memory';
import { openTodayLimits, resetTodayLimitsFocusForTest, TODAY_LIMITS_ID } from '../components/account/today-limits';
import { AccountPage, resetAccountPageCacheForTest, SETTLEMENT_REUSE_MS } from './account-page';
import { resetTradingCostSettings, setTradingCostSettings } from '../../lib/trading-cost-settings';
import { resetBrokerCostSettings, setBrokerFeeSettings } from '../lib/broker-cost-settings';

const stock = { account_type: 'S', broker_id: '9A95', account_id: '1234567', person_id: 'A1' };
const fut = { account_type: 'F', broker_id: 'F002000', account_id: '7654321', person_id: 'A1' };
const esunStock = { account_type: 'S', broker_id: 'ESUN', account_id: '0011223', person_id: 'A1' };

/** 台北日期 YYYY-MM-DD（offset 天） */
function twDate(offsetDays: number, base = Date.now()): string {
    const d = new Date(base + 8 * 3600_000 + offsetDays * 86_400_000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

let view: ReactTestRenderer | undefined;
async function render() {
    await act(async () => { view = create(createElement(AccountPage)); });
}
async function rerender() {
    await act(async () => { view!.update(createElement(AccountPage)); });
}
const byTestId = (id: string): ReactTestInstance => view!.root.find(n => n.props['data-testid'] === id && typeof n.type === 'string');
const allByTestId = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const text = () => JSON.stringify(view!.toJSON());
const textOf = (node: ReactTestInstance): string =>
    node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
/** 依文件順序列出帶 data-testid 的 host 節點 */
const testIdOrder = (): string[] => view!.root.findAll(n => typeof n.type === 'string' && typeof n.props['data-testid'] === 'string').map(n => n.props['data-testid'] as string);
async function click(id: string) {
    await act(async () => { byTestId(id).props.onClick(); });
}
async function pickPeriod(label: string) {
    const b = byTestId('pnl-period').findAll(n => n.type === 'button').find(n => textOf(n) === label)!;
    await act(async () => { b.props.onClick(); });
}
async function setDate(id: 'pnl-begin' | 'pnl-end', value: string) {
    await act(async () => { byTestId(id).props.onChange({ target: { value } }); });
}

function stockPnl(id: number, code: string, pnl: number) {
    return { id, code, quantity: 1, pnl, date: twDate(0).replace(/-/g, ''), dseq: `D${id}`, price: 100, pr_ratio: 0, cond: 'Cash', seqno: `S${id}` };
}
function pnlSum(pnl: number, rows: number) {
    return {
        profitloss_sum: Array.from({ length: rows }, () => ({ code: 'X', quantity: 1, pnl, pr_ratio: 0, entry_price: 0, cover_price: 0, entry_cost: 0, cover_cost: 0, buy_cost: 0, sell_cost: 0, cond: 'Cash', currency: 'TWD' })),
        total: { entry_amount: 0, cover_amount: 0, quantity: 0, buy_cost: 0, sell_cost: 0, pnl, pr_ratio: 0 },
    };
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetAccountPageCacheForTest();
    resetTradingLimitsForTest();
    resetContractNamesForTest();
    resetTodayLimitsFocusForTest();
    m.contracts = {};
    m.ensureContract.mockReset().mockRejectedValue(new Error('not found'));
    Object.values(m.send).forEach(f => f.mockClear());
    Object.values(m.esunSend).forEach(f => f.mockClear());
    m.risk = { enabled: false, maxQty: 0, maxDailyLoss: 0, locked: false, escCancelAll: false, confirmManualOrders: false, orderLineLock: false };
    m.riskListeners.clear();
    m.setRiskSettings.mockClear();
    m.privMoney = false;
    m.route = { simulation: false };
    m.accounts = { accounts: [stock, fut], selectedStock: stock, selectedFutures: fut, loaded: true, loadError: false };
    m.trading = {
        positions: [],
        funds: [
            { account: stock, balance: { acc_balance: 1234567, date: twDate(0), errmsg: '' }, updatedAt: Date.now() },
            {
                account: fut,
                margin: { equity: 500000, available_margin: 300000, initial_margin: 100000, maintenance_margin: 80000, risk_indicator: 250, today_balance: 1, future_settle_profitloss: -1500 },
                updatedAt: Date.now(),
            },
        ],
    };
    m.refreshTradingState.mockClear();
    m.stream = 'live';
    m.fetchTrades.mockReset().mockResolvedValue([]);
    m.fetchSettlements.mockReset().mockResolvedValue([
        { date: twDate(1), amount: -50000, T: 1 },
        { date: twDate(0), amount: 0, T: 0 },
        { date: twDate(2), amount: 12000, T: 2 },
    ]);
    m.fetchHealth.mockReset().mockResolvedValue({ status: 'ok', version: '1.7.10', ca_expires_in_days: 120 });
    m.shareHealth.mockClear();
    m.fetchInfo.mockReset().mockResolvedValue({ version: '1.7.10', simulation: true });
    m.fetchProfitLoss.mockReset().mockImplementation(async (market: string) => (market === 'S'
        ? [stockPnl(1, '2330', 300), stockPnl(2, '2317', -900)]
        : [{ id: 1, code: 'TXFL6', quantity: 1, pnl: 2000, date: twDate(0), direction: 'Buy', entry_price: 1, cover_price: 2, fee: 0, tax: 0 }]));
    m.fetchProfitLossSummary.mockReset().mockImplementation(async (market: string) => (market === 'S' ? pnlSum(-555, 2) : pnlSum(0, 0)));
    m.fetchTradingLimits.mockReset().mockResolvedValue({
        trading_limit: 0, trading_used: 0, trading_available: 0, margin_limit: 0, margin_used: 0, margin_available: 0, short_limit: 0, short_used: 0, short_available: 0,
    });
    m.fetchStockReserveSummary.mockReset().mockResolvedValue({ stocks: [{ contract: { code: '2330' }, available_share: 2000, reserved_share: 1000 }], account: stock });
    m.fetchStockReserveDetail.mockReset().mockResolvedValue({ stocks: [], account: stock });
    m.fetchEarmarkingDetail.mockReset().mockRejectedValue(new Error('earmark down'));
    m.fetchAccountOverview.mockReset().mockResolvedValue({
        balance: { availableBalance: 88000, exchangeBalance: 0, preSaveAmount: 1000, isLatestData: false, updatedAt: '2026-11-05T01:00:00Z', cached: true, cacheAgeSec: 12, },
        tradeStatus: { tradeLimit: 500000, marginLimit: 0, shortLimit: 0, dayTradeCode: 'N', dayTradeLabel: '不可當沖', marginCode: '9', marginLabel: '未開戶', shortCode: '9', shortLabel: '未開戶' },
        marketStatus: { isTradingDay: true, lastTradingDay: '2026-11-04', nextTradingDay: '2026-11-06' },
    });
    m.fetchTransactions.mockReset().mockResolvedValue([]);
    m.refreshHealth.mockClear();
    m.esunHealth = null;
    m.esunTx = null;
    m.usage = { connections: 1, bytes: 104857600, limit_bytes: 524288000, remaining_bytes: 419430400 };
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('AccountPage risk controls', () => {
    it('one-tap lock sets locked immediately', async () => {
        await render();
        expect(textOf(byTestId('risk-lock-state'))).toContain('未鎖單');
        await act(async () => { byTestId('risk-lock').props.onClick(); });
        expect(m.setRiskSettings).toHaveBeenCalledWith({ locked: true });
        expect(textOf(byTestId('risk-lock-state'))).toContain('已鎖單');
        expect(allByTestId('risk-lock')).toHaveLength(0);
    });

    it('unlocking requires the slide confirmation, not a tap', async () => {
        m.risk = { ...m.risk, locked: true };
        await render();
        await act(async () => { byTestId('risk-unlock').props.onClick(); });
        expect(m.setRiskSettings).not.toHaveBeenCalled();
        expect(allByTestId('account-risk-unlock-sheet')).toHaveLength(1);
        expect(allByTestId('account-risk-unlock-slide')).toHaveLength(1);
        // 鍵盤操作滑動確認：End 推到底，Enter 才確認
        const slider = () => view!.root.find(n => n.type === 'div' && n.props.role === 'slider');
        await act(async () => { slider().props.onKeyDown({ key: 'End', preventDefault: () => undefined }); });
        expect(m.setRiskSettings).not.toHaveBeenCalled();
        await act(async () => { slider().props.onKeyDown({ key: 'Enter', preventDefault: () => undefined }); });
        expect(m.setRiskSettings).toHaveBeenCalledWith({ locked: false });
    });

    it('shows that the lock only applies to this device, including the desktop web page in the same browser', async () => {
        await render();
        const note = textOf(byTestId('risk-device-only'));
        expect(note).toContain('新單鎖定只對本裝置有效');
        expect(note).toContain('伺服器條件單會一併暫停');
        // sj-pro-risk 是同源 localStorage：同一瀏覽器的桌面網頁版共用，不能宣稱「不會同步到桌面」
        expect(note).toContain('同一瀏覽器開啟的桌面網頁版也會套用');
        expect(note).not.toContain('不會同步到桌面');
    });

    it('manual order confirmation is shown locked on and cannot be turned off', async () => {
        m.risk = { ...m.risk, confirmManualOrders: false }; // 桌面設定為關閉也一樣
        await render();
        const row = byTestId('risk-manual-confirm');
        expect(textOf(row)).toContain('鎖定開啟');
        const sw = byTestId('risk-manual-confirm-switch');
        expect(sw.props.role).toBe('switch');
        expect(sw.props['aria-checked']).toBe(true);
        expect(sw.props.disabled).toBe(true);
        await act(async () => { sw.props.onClick(); });
        expect(m.setRiskSettings).not.toHaveBeenCalled();
        expect(sw.props['aria-checked']).toBe(true);
    });

    it('limit inputs commit valid integers and reject invalid input', async () => {
        await render();
        const qty = () => byTestId('risk-max-qty');
        await act(async () => { qty().props.onFocus(); qty().props.onChange({ target: { value: '5' } }); });
        await act(async () => { qty().props.onBlur(); });
        expect(m.setRiskSettings).toHaveBeenCalledWith({ maxQty: 5 });
        m.setRiskSettings.mockClear();
        await act(async () => { qty().props.onFocus(); qty().props.onChange({ target: { value: '-3' } }); });
        await act(async () => { qty().props.onBlur(); });
        expect(m.setRiskSettings).not.toHaveBeenCalled();
        expect(qty().props['aria-invalid']).toBe(true);
        expect(qty().props.inputMode).toBe('numeric');
    });

    it('enable switch toggles the risk rules', async () => {
        await render();
        await act(async () => { byTestId('risk-enabled').props.onClick(); });
        expect(m.setRiskSettings).toHaveBeenCalledWith({ enabled: true });
    });
});

describe('AccountPage layout', () => {
    it('mounts the three stub sections in place and drops the coming-soon card', async () => {
        await render();
        const order = testIdOrder();
        const at = (id: string) => order.indexOf(id);
        expect(at('stub-trading-cost')).toBeGreaterThan(at('account-risk'));
        expect(at('stub-trading-cost')).toBeLessThan(at('account-connection'));
        expect(at('stub-device-settings')).toBeGreaterThan(at('account-display'));
        expect(at('stub-device-settings')).toBeLessThan(at('account-diagnostics'));
        // 玉山重新連線在連線卡的玉山 bridge 區塊內
        expect(byTestId('conn-esun-block').findAll(n => n.props['data-testid'] === 'stub-esun-reconnect')).toHaveLength(1);
        expect(byTestId('account-connection').findAll(n => n.props['data-testid'] === 'stub-env-switch')).toHaveLength(1);
        expect(text()).not.toContain('即將提供');
        expect(allByTestId('account-coming-soon')).toHaveLength(0);
    });
});

describe('AccountPage funds and settlements', () => {
    it('shows balance, futures margin details, risk bar and settle P&L', async () => {
        await render();
        expect(textOf(byTestId('funds-balance'))).toBe('$1,234,567');
        expect(textOf(byTestId('funds-equity'))).toBe('$500,000');
        expect(textOf(byTestId('funds-initial-margin'))).toBe('$100,000');
        expect(textOf(byTestId('funds-maintenance-margin'))).toBe('$80,000');
        expect(textOf(byTestId('funds-risk'))).toBe('250%（安全）');
        expect(byTestId('funds-risk-bar').props['aria-valuenow']).toBe(250);
        expect(textOf(byTestId('funds-settle-pnl'))).toBe('−$1,500');
    });

    it('shows fixed T+0/T+1/T+2 rows (sorted, signed) and the pending total', async () => {
        m.fetchSettlements.mockResolvedValue([{ date: twDate(2), amount: 12000, T: 2 }]);
        await render();
        const settle = textOf(byTestId('funds-settlements'));
        expect(settle.indexOf('T+0')).toBeLessThan(settle.indexOf('T+1'));
        expect(settle.indexOf('T+1')).toBeLessThan(settle.indexOf('T+2'));
        expect(settle).toContain('biz+0'); // 缺的列補 0
        expect(settle).toContain('+$12,000');
        expect(textOf(byTestId('settle-pending'))).toBe('+$12,000');
        expect(m.fetchSettlements).toHaveBeenCalledTimes(1);
        expect(m.fetchSettlements).toHaveBeenCalledWith(stock);
    });

    it('computes market value and total assets from liquidation value, pending settlements and cash', async () => {
        m.trading = {
            ...m.trading,
            positions: [{ code: '2330', direction: 'Buy', quantity: 2000, price: 450, last_price: 500, pnl: 100000, yd_quantity: 2000, cond: 'Cash', account: stock }],
        };
        await render();
        expect(textOf(byTestId('funds-market-value'))).toBe('$1,000,000');
        expect(textOf(byTestId('funds-pending'))).toBe('−$38,000');
        // 1,000,000 ×（1 − 0.1425% − 0.3%）＝ 995,575；＋（−38,000）＋ 1,234,567
        expect(textOf(byTestId('funds-total-assets'))).toBe('$2,192,142');
        expect(allByTestId('funds-total-reasons')).toHaveLength(0);
        await click('funds-breakdown-toggle');
        const breakdown = textOf(byTestId('funds-breakdown'));
        expect(breakdown).toContain('2330 現股 2,000 股');
        expect(breakdown).toContain('$995,575');
    });

    it('marks the totals as pending when the balance snapshot is from a prior day', async () => {
        const yesterday = Date.now() - 86_400_000;
        m.trading = { ...m.trading, funds: [{ account: stock, balance: { acc_balance: 1000, date: twDate(-1), errmsg: '' }, updatedAt: yesterday }] };
        await render();
        expect(textOf(byTestId('funds-total-assets'))).toBe('待確認');
        expect(textOf(byTestId('funds-total-reasons'))).toContain('前一日');
        expect(allByTestId('settle-prior-day')).toHaveLength(1);
    });

    it('warns that settlements are stale after positions change', async () => {
        await render();
        expect(allByTestId('settle-stale')).toHaveLength(0);
        m.trading = {
            ...m.trading,
            positions: [{ code: '2330', direction: 'Buy', quantity: 1000, price: 450, last_price: 500, pnl: 0, yd_quantity: 0, cond: 'Cash', account: stock }],
        };
        await rerender();
        expect(allByTestId('settle-stale')).toHaveLength(1);
        expect(textOf(byTestId('funds-total-assets'))).toBe('待確認');
        expect(m.fetchSettlements).toHaveBeenCalledTimes(1); // 不自動重查
    });

    describe('交割款不足提醒', () => {
        const slots = (t0: number, t1: number, t2: number) => [
            { date: twDate(0), amount: t0, T: 0 },
            { date: twDate(1), amount: t1, T: 1 },
            { date: twDate(2), amount: t2, T: 2 },
        ];
        const use = (cash: number, rows: unknown[], extra: Record<string, unknown> = {}) => {
            m.fetchSettlements.mockResolvedValue(rows);
            m.trading = {
                positions: [], trades: [], queries: { orders: { updatedAt: Date.now() } },
                funds: [{ account: stock, balance: { acc_balance: cash, date: twDate(0), errmsg: '' }, updatedAt: Date.now() }],
                ...extra,
            };
        };

        it('T+1 不夠付：合計為正也要提醒，並附餘額與兩個資料時間', async () => {
            use(200_000, slots(0, -250_000, 300_000));
            await render();
            expect(textOf(byTestId('settle-short'))).toContain(`${twDate(1)} 起不夠付，最多差約 $50,000`);
            expect(textOf(byTestId('settle-check-basis'))).toMatch(/\$200,000（\d\d:\d\d:\d\d）、交割款（\d\d:\d\d:\d\d）/);
        });

        it('足夠時說明到哪一天；沒有應付款時不顯示', async () => {
            use(200_000, slots(0, -50_000, -100_000));
            await render();
            expect(byTestId('settle-check').props['data-status']).toBe('ok');
            expect(textOf(byTestId('settle-check'))).toContain(twDate(2));
            await act(async () => view!.unmount());
            resetAccountPageCacheForTest();
            use(200_000, slots(0, 0, 5_000));
            await render();
            expect(allByTestId('settle-check')).toHaveLength(0);
        });

        it.each([
            ['餘額查詢失敗', { funds: [{ account: stock, balance: { acc_balance: 1, date: '', errmsg: '' }, error: '餘額查詢失敗', updatedAt: Date.now() }] }, '交割戶餘額尚未取得'],
            ['餘額是前一天的', { funds: [{ account: stock, balance: { acc_balance: 1, date: '', errmsg: '' }, updatedAt: Date.now() - 86_400_000 }] }, '交割戶餘額不是今天的資料'],
            ['委託還沒讀到', { queries: { orders: { updatedAt: null } } }, '委託還沒讀到'],
            ['讀過委託但回報中斷', { queries: { orders: { updatedAt: Date.now(), needsReconcile: true, reasons: ['disconnect'] } } }, '可能有還沒讀到的成交'],
            ['持倉讀取失敗', { queries: { orders: { updatedAt: Date.now(), reasons: [] }, positions: { updatedAt: Date.now(), needsReconcile: true, reasons: ['query-failed'] } } }, '可能有還沒讀到的成交'],
        ])('%s：不說足夠、也不說不足', async (_name, extra, reason) => {
            use(200_000, slots(0, -250_000, 0), extra);
            await render();
            expect(byTestId('settle-check').props['data-status']).toBe('unknown');
            expect(textOf(byTestId('settle-check'))).toContain(reason);
            expect(allByTestId('settle-short')).toHaveLength(0);
        });

        it('持倉沒變但又有成交（同量當沖）：不再說足夠', async () => {
            use(200_000, slots(0, -50_000, 0));
            await render();
            expect(byTestId('settle-check').props['data-status']).toBe('ok');
            m.trading = {
                ...m.trading,
                trades: [{ account: stock, contract: { code: '2330' }, order: { id: 'O1' }, status: { status: 'Filled', deal_quantity: 1, deals: [] } }],
            };
            await rerender();
            expect(byTestId('settle-check').props['data-status']).toBe('unknown');
        });

        it('只有成本估算待確認：和漏掉成交無關，照常判斷', async () => {
            use(200_000, slots(0, -50_000, 0), { queries: { orders: { updatedAt: Date.now(), reasons: [] }, positions: { updatedAt: Date.now(), needsReconcile: true, reasons: ['cost-estimate'] } } });
            await render();
            expect(byTestId('settle-check').props['data-status']).toBe('ok');
        });

        describe('有還沒解決的待對帳原因', () => {
            const T = Date.UTC(2026, 10, 9, 2, 0, 0); // 台北 10:00
            const status = () => byTestId('settle-check').props['data-status'];
            const note = () => textOf(byTestId('settle-check'));
            const q = (error: string, ...reasons: string[]) => ({ updatedAt: Date.now(), needsReconcile: true, reasons, error });
            const clean = () => ({ updatedAt: Date.now(), needsReconcile: false, reasons: [], error: null });
            async function press() {
                await act(async () => { await vi.advanceTimersByTimeAsync(SETTLEMENT_REUSE_MS + 5_000); });
                await click('funds-settle-refresh');
                await rerender();
            }
            /** 玉山登入過期時 lib 寫的訊息：沒有券商，分不出是哪個帳戶 */
            const ORDERS_FAILED = 'S 委託查詢失敗，保留上次資料';
            beforeEach(() => { vi.useFakeTimers({ now: T }); });
            afterEach(async () => { await act(async () => view?.unmount()); vi.useRealTimers(); });

            it('玉山回報中斷只留下持倉原因：永豐帳戶仍顯示不足，不必按任何鍵', async () => {
                use(200_000, slots(0, -250_000, 0), { queries: { orders: clean(), positions: q('玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認', 'disconnect') } });
                await render();
                expect(textOf(byTestId('settle-short'))).toContain('最多差約 $50,000');
                expect(m.fetchTrades).not.toHaveBeenCalled();
            });

            it.each([
                ['讀過委託', () => q(ORDERS_FAILED, 'query-failed')],
                ['剛打開、委託從沒整批讀好', () => ({ ...q(ORDERS_FAILED, 'query-failed'), updatedAt: null })],
            ])('玉山委託讀取失敗（%s）：按一次更新只重讀永豐的委託，永豐帳戶顯示不足', async (_name, orders) => {
                use(200_000, slots(0, -250_000, 0), { queries: { orders: orders() } });
                await render();
                expect(status()).toBe('unknown');
                expect(note()).toContain('請按「更新交割款」重讀這個帳戶的委託');
                await press();
                expect(m.fetchTrades).toHaveBeenCalledTimes(1);
                expect(m.fetchTrades).toHaveBeenCalledWith('S', stock, { refresh: true });
                expect(textOf(byTestId('settle-short'))).toContain('最多差約 $50,000');
                // 結論還有效時再按：不重複讀委託
                await press();
                expect(m.fetchTrades).toHaveBeenCalledTimes(1);
                expect(allByTestId('settle-short')).toHaveLength(1);
                // 之後又有新的原因：先前的讀取不能用
                m.trading = { ...m.trading, queries: { orders: orders() } };
                await rerender();
                expect(status()).toBe('unknown');
            });

            it('永豐自己的委託也讀不到：維持無法判斷，寫明再按哪裡', async () => {
                m.fetchTrades.mockRejectedValue(new Error('down'));
                use(200_000, slots(0, -250_000, 0), { queries: { orders: q(ORDERS_FAILED, 'query-failed') } });
                await render();
                await press();
                expect(status()).toBe('unknown');
                expect(note()).toContain('重讀這個帳戶的委託失敗，請稍後再按「更新交割款」');
                await press();
                expect(m.fetchTrades).toHaveBeenCalledTimes(2);
            });

            it('重讀委託了、交割款卻沒更新成功：之前漏掉的成交不在裡面，不說不足', async () => {
                use(200_000, slots(0, -250_000, 0), { queries: { orders: q(ORDERS_FAILED, 'query-failed') } });
                await render();
                m.fetchSettlements.mockRejectedValue(new Error('down'));
                await press();
                expect(status()).toBe('unknown');
                expect(note()).toContain('成交後交割款尚未更新，請按「更新交割款」');
            });

            it('只剩分不出帳戶的持倉原因：寫明要按哪裡，按了就有結論', async () => {
                use(200_000, slots(0, -250_000, 0), { queries: { orders: clean(), positions: q('串流曾中斷；重新連線後請手動對帳', 'disconnect') } });
                await render();
                expect(status()).toBe('unknown');
                expect(note()).toContain('請按「更新交割款」重讀這個帳戶的委託');
                await press();
                expect(allByTestId('settle-short')).toHaveLength(1);
            });

            it('永豐的連線還沒恢復：不重讀，也不下結論', async () => {
                m.stream = 'down';
                use(200_000, slots(0, -250_000, 0), { queries: { orders: q('串流曾中斷；重新連線後請手動對帳', 'disconnect') } });
                await render();
                await press();
                expect(m.fetchTrades).not.toHaveBeenCalled();
                expect(status()).toBe('unknown');
                expect(note()).toContain('連上後請按「更新交割款」');
            });

            it('玉山帳戶、永豐委託讀取失敗：重讀後還要等交割款快取過期才下結論', async () => {
                const date = new Date(T - 60_000).toISOString();
                m.accounts = { ...m.accounts, selectedStock: esunStock };
                use(200_000, slots(0, -250_000, 0), {
                    funds: [{ account: esunStock, balance: { acc_balance: 200_000, date, errmsg: '' }, updatedAt: Date.now() }],
                    queries: { orders: q(ORDERS_FAILED, 'query-failed') },
                });
                m.fetchAccountOverview.mockResolvedValue({ balance: { availableBalance: 200_000, isLatestData: true, updatedAt: date, cached: false, cacheAgeSec: 0 }, tradeStatus: {}, marketStatus: null });
                await render();
                await press();
                expect(m.fetchTrades).toHaveBeenCalledWith('S', esunStock, { refresh: true });
                expect(status()).toBe('unknown');
                expect(note()).toContain('請等 30 秒再按「更新交割款」');
                await press();
                expect(m.fetchTrades).toHaveBeenCalledTimes(1);
                expect(allByTestId('settle-short')).toHaveLength(1);
            });
        });

        it('其他無法判斷的原因也寫明要按哪裡', async () => {
            use(200_000, slots(0, -250_000, 0), { funds: [{ account: stock, balance: { acc_balance: 1, date: '', errmsg: '' }, error: '餘額查詢失敗', updatedAt: Date.now() }] });
            await render();
            expect(textOf(byTestId('settle-check'))).toContain('請稍後按「更新交割款」');
        });

        describe('玉山', () => {
            const T = Date.UTC(2026, 10, 9, 2, 0, 0); // 台北 10:00
            const filled = (n: number) => [{ account: esunStock, contract: { code: '2330' }, order: { id: 'O1' }, status: { status: 'Filled', deal_quantity: n, deals: [] } }];
            const status = () => byTestId('settle-check').props['data-status'];
            /** 餘額與概覽是同一份資料 */
            function useEsun(cash: number, rows: unknown[], detail: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
                const date = new Date(T - 60_000).toISOString();
                const read = () => [{ account: esunStock, balance: { acc_balance: cash, date, errmsg: '' }, updatedAt: Date.now() }];
                m.accounts = { ...m.accounts, selectedStock: esunStock };
                use(cash, rows, { funds: read(), ...extra });
                m.refreshTradingState.mockImplementation(async () => { m.trading = { ...m.trading, funds: read() }; });
                m.fetchAccountOverview.mockResolvedValue({ balance: { availableBalance: cash, isLatestData: true, updatedAt: date, cached: false, cacheAgeSec: 0, ...detail }, tradeStatus: {}, marketStatus: null });
            }
            /** 等冷卻過後按一次「更新交割款」 */
            async function update() {
                await act(async () => { await vi.advanceTimersByTimeAsync(SETTLEMENT_REUSE_MS + 5_000); });
                await click('funds-settle-refresh');
                await rerender();
            }
            beforeEach(() => { vi.useFakeTimers({ now: T }); });
            afterEach(async () => { await act(async () => view?.unmount()); m.refreshTradingState.mockReset().mockResolvedValue(undefined); vi.useRealTimers(); });

            it('還沒確認餘額是最新：不說足夠；按一次更新、概覽確認後才下結論，不自動查詢', async () => {
                useEsun(200_000, slots(0, -50_000, 0));
                await render();
                expect(status()).toBe('unknown');
                expect(textOf(byTestId('settle-check'))).toContain('還沒確認玉山餘額');
                expect(m.fetchAccountOverview).not.toHaveBeenCalled();
                await update();
                expect(m.fetchAccountOverview).toHaveBeenCalledTimes(1);
                expect(status()).toBe('ok');
                const basis = textOf(byTestId('settle-check-basis'));
                expect(basis).toContain('內容最多可能早 25 秒');
                expect(basis).toContain('玉山餘額最多每 3 分鐘更新一次');
            });

            it('券商說不是最新資料：不說足夠', async () => {
                useEsun(200_000, slots(0, -50_000, 0), { isLatestData: false });
                await render();
                await update();
                expect(status()).toBe('unknown');
                expect(textOf(byTestId('settle-check'))).toContain('交割戶餘額不是最新資料');
            });

            it('回應沒有餘額欄位：0 不當成餘額，不說不足', async () => {
                useEsun(0, slots(0, -50_000, 0), { availableBalance: null });
                await render();
                expect(allByTestId('settle-short')).toHaveLength(0);
                await update();
                expect(allByTestId('settle-short')).toHaveLength(0);
                expect(textOf(byTestId('settle-check'))).toContain('玉山沒有回傳可用餘額');
                expect(textOf(byTestId('settle-check-basis'))).toContain('交割戶餘額 —');
            });

            it('概覽確認的不是同一份餘額（資金在快取過期後重讀）：回到無法判斷', async () => {
                useEsun(200_000, slots(0, -50_000, 0));
                await render();
                await update();
                expect(status()).toBe('ok');
                const funds = m.trading.funds as { updatedAt: number }[];
                m.trading = { ...m.trading, funds: [{ ...funds[0]!, updatedAt: Date.now() + 181_000 }] };
                await rerender();
                expect(status()).toBe('unknown');
            });

            it('查詢前 25 秒內的成交可能不在快取裡：沒有應付款也要說；過後再更新才下結論', async () => {
                useEsun(200_000, slots(0, 0, 0), {}, { trades: filled(1) });
                await render();
                expect(status()).toBe('unknown');
                expect(textOf(byTestId('settle-check'))).toContain('玉山交割款可能是 25 秒前的資料');
                await update();
                expect(allByTestId('settle-check')).toHaveLength(0);
                // 更新前 10 秒又有成交：剛查到的仍可能是成交前的快取
                await act(async () => { await vi.advanceTimersByTimeAsync(SETTLEMENT_REUSE_MS - 5_000); });
                m.trading = { ...m.trading, trades: filled(2) };
                await rerender();
                await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
                await click('funds-settle-refresh');
                await rerender();
                expect(textOf(byTestId('settle-check'))).toContain('玉山交割款可能是 25 秒前的資料');
            });
        });

        it('玉山的餘額用券商給的更新時間；昨天的餘額不下結論', async () => {
            m.accounts = { ...m.accounts, selectedStock: esunStock };
            use(10, slots(0, -50_000, 0), {
                funds: [{ account: esunStock, balance: { acc_balance: 10, date: new Date(Date.now() - 86_400_000).toISOString(), errmsg: '' }, updatedAt: Date.now() }],
            });
            await render();
            expect(byTestId('settle-check').props['data-status']).toBe('unknown');
            expect(textOf(byTestId('settle-check-basis'))).toContain(twDate(-1));
        });

        it('模擬環境不提醒', async () => {
            m.route = { simulation: true };
            use(0, slots(0, -250_000, 0));
            await render();
            expect(allByTestId('settle-check')).toHaveLength(0);
        });

        it('遮蔽金額時看不到餘額與差額', async () => {
            m.privMoney = true;
            use(200_000, slots(0, -250_000, 0));
            await render();
            expect(textOf(byTestId('settle-check'))).not.toMatch(/\$\d/);
            expect(textOf(byTestId('settle-short'))).toContain('•••••');
        });

        it('更新鍵一併重讀餘額；只在按下時讀', async () => {
            vi.useFakeTimers();
            try {
                use(200_000, slots(0, -250_000, 0));
                await render();
                expect(m.refreshTradingState).not.toHaveBeenCalled();
                await act(async () => { await vi.advanceTimersByTimeAsync(SETTLEMENT_REUSE_MS + 5_000); });
                expect(m.refreshTradingState).not.toHaveBeenCalled();
                await click('funds-settle-refresh');
                expect(m.refreshTradingState).toHaveBeenCalledTimes(1);
                expect(m.refreshTradingState).toHaveBeenCalledWith('account');
            } finally {
                vi.useRealTimers();
            }
        });
    });

    it('masks money when privacy money is on', async () => {
        m.privMoney = true;
        await render();
        expect(textOf(byTestId('funds-balance'))).toBe('•••••');
        expect(textOf(byTestId('funds-equity'))).toBe('•••••');
        expect(text()).not.toContain('1,234,567');
        expect(text()).not.toContain('50,000');
        expect(byTestId('risk-max-loss').props.disabled).toBe(true);
    });

    it(`reuses settlements within ${SETTLEMENT_REUSE_MS} ms when the page reopens and blocks refresh`, async () => {
        await render();
        expect(byTestId('funds-settle-refresh').props.disabled).toBe(true);
        await act(async () => view!.unmount());
        await render();
        expect(m.fetchSettlements).toHaveBeenCalledTimes(1);
    });

    // X3 F4:F6：失敗也套用冷卻（不可連按、切回帳戶頁不重查）
    it('a failed settlement query also starts the cooldown: no double tap and no re-query on reopen', async () => {
        let t = Date.now();
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => t);
        try {
            m.fetchSettlements.mockReset().mockRejectedValue(new Error('settle down'));
            await render();
            expect(m.fetchSettlements).toHaveBeenCalledTimes(1);
            expect(text()).toContain('settle down');
            const button = () => byTestId('funds-settle-refresh');
            expect(button().props.disabled).toBe(true);
            expect(textOf(button())).toBe(`更新交割款（${SETTLEMENT_REUSE_MS / 1000} 秒）`);
            // 即使直接觸發也不重查
            await click('funds-settle-refresh');
            expect(m.fetchSettlements).toHaveBeenCalledTimes(1);
            // 切回帳戶頁（重新掛載）：冷卻內不重查，仍顯示上次的錯誤
            t += 5_000;
            await act(async () => view!.unmount());
            await render();
            expect(m.fetchSettlements).toHaveBeenCalledTimes(1);
            expect(text()).toContain('settle down');
            expect(textOf(button())).toBe(`更新交割款（${SETTLEMENT_REUSE_MS / 1000 - 5} 秒）`);
            // 冷卻結束：再進頁面才查
            t += SETTLEMENT_REUSE_MS;
            m.fetchSettlements.mockResolvedValue([{ date: twDate(2), amount: 12000, T: 2 }]);
            await act(async () => view!.unmount());
            await render();
            expect(m.fetchSettlements).toHaveBeenCalledTimes(2);
            expect(text()).not.toContain('settle down');
        } finally {
            spy.mockRestore();
        }
    });

    it('shows the simulation note for an all-zero futures margin', async () => {
        m.route = { simulation: true };
        m.trading = { ...m.trading, funds: [{ account: fut, margin: { equity: 0, available_margin: 0, initial_margin: 0, maintenance_margin: 0, risk_indicator: 0, today_balance: 0, future_settle_profitloss: 0 }, updatedAt: Date.now() }] };
        await render();
        expect(text()).toContain('模擬環境無法查詢保證金');
    });
});

describe('AccountPage trading limits', () => {
    it('explains empty limits (simulation or outside 08:30–15:00) instead of showing $0', async () => {
        await render();
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        expect(textOf(byTestId('limits-empty'))).toContain('08:30–15:00');
        expect(allByTestId('limits-values')).toHaveLength(0);
        // 剛查過：重新整理受最短間隔限制
        expect(byTestId('limits-refresh').props.disabled).toBe(true);
    });

    it('shows the simulation-specific note', async () => {
        m.route = { simulation: true };
        await render();
        expect(textOf(byTestId('limits-empty'))).toContain('模擬環境不提供交易額度');
    });

    // X3 F4:F1：玉山只提供額度上限，不可顯示可用／剩餘
    it('E.SUN accounts show only the caps, never available / remaining', async () => {
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        // lib 對玉山把缺的可用補成上限
        m.fetchTradingLimits.mockResolvedValue({
            trading_limit: 2000000, trading_used: 0, trading_available: 2000000, margin_limit: 500000, margin_used: 0, margin_available: 500000, short_limit: 300000, short_used: 0, short_available: 300000,
        });
        await render();
        const v = textOf(byTestId('limits-values'));
        expect(v).toContain('現股 上限$2,000,000');
        expect(v).toContain('融資 上限$500,000');
        expect(v).toContain('融券 上限$300,000');
        expect(v).not.toContain('可用');
        expect(v).not.toContain(' / ');
        expect(textOf(byTestId('limits-caps-only'))).toContain('玉山只提供額度上限');
        expect(textOf(byTestId('limits-caps-only'))).toContain('融資、融券只列上限');
    });

    // X3 F4:F7：冷卻與 hook 的 TRADING_LIMITS_MIN_REFRESH_MS（以發出時間計）一致
    it('after a failed auto query the refresh cooldown follows the hook attempt time', async () => {
        let t = 5_000_000;
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => t);
        try {
            m.fetchTradingLimits.mockRejectedValue(new Error('limits down'));
            await render();
            expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
            expect(text()).toContain('limits down');
            // 自動查詢剛發出（失敗也算）：hook 在最短間隔內不會再查 → 停用並倒數
            expect(byTestId('limits-refresh').props.disabled).toBe(true);
            expect(textOf(byTestId('limits-refresh'))).toBe(`重新整理（${TRADING_LIMITS_MIN_REFRESH_MS / 1000} 秒）`);
            t += TRADING_LIMITS_MIN_REFRESH_MS;
            await rerender();
            expect(byTestId('limits-refresh').props.disabled).toBe(false);
            await click('limits-refresh');
            expect(m.fetchTradingLimits).toHaveBeenCalledTimes(2);
        } finally {
            spy.mockRestore();
        }
    });

    it('a press the hook ignores (queried elsewhere moments ago) shows a note instead of a fake countdown', async () => {
        let t = 7_000_000;
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => t);
        try {
            m.fetchTradingLimits.mockRejectedValue(new Error('limits down'));
            // 下單面板剛查過（失敗）
            await loadTradingLimits(stock);
            t += 3_000;
            await render();
            expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
            await click('limits-refresh');
            // hook 忽略：沒有請求、不進入倒數，改顯示說明
            expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
            expect(textOf(byTestId('limits-refresh'))).toBe('重新整理');
            expect(textOf(byTestId('limits-throttled'))).toContain(`至少 ${TRADING_LIMITS_MIN_REFRESH_MS / 1000} 秒`);
        } finally {
            spy.mockRestore();
        }
    });

    it('shows available / limit for cash, margin and short', async () => {
        m.fetchTradingLimits.mockResolvedValue({
            trading_limit: 1000000, trading_used: 0, trading_available: 800000, margin_limit: 500000, margin_used: 0, margin_available: 400000, short_limit: 300000, short_used: 0, short_available: 200000,
        });
        await render();
        const v = textOf(byTestId('limits-values'));
        expect(v).toContain('$800,000 / $1,000,000');
        expect(v).toContain('$400,000 / $500,000');
        expect(v).toContain('$200,000 / $300,000');
    });
});

describe('AccountPage realized P&L', () => {
    it('does not query until opened, then applies sum-first / list-fallback totals per account', async () => {
        await render();
        expect(m.fetchProfitLoss).not.toHaveBeenCalled();
        expect(m.fetchProfitLossSummary).not.toHaveBeenCalled();
        await click('account-pnl-toggle');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(2);
        const today = twDate(0);
        expect(m.fetchProfitLoss).toHaveBeenCalledWith('S', stock, today, today, 'Share');
        expect(m.fetchProfitLoss).toHaveBeenCalledWith('F', fut, today, today);
        // 證券 sum −555（有彙總列）；期貨 sum 空 → 列表加總 2,000
        expect(textOf(byTestId('pnl-total'))).toContain('+$1,445');
        // 依 |損益| 排序：TXFL6 2,000 → 2317 −900 → 2330 300
        const rows = allByTestId('pnl-row').map(textOf);
        expect(rows[0]).toContain('TXFL6');
        expect(rows[1]).toContain('2317');
        expect(rows[1]).toContain('−$900');
        expect(rows[2]).toContain('2330');
    });

    it('enforces the cooldown: query and re-open do not refetch', async () => {
        await render();
        await click('account-pnl-toggle');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(2);
        expect(byTestId('pnl-query').props.disabled).toBe(true);
        await click('pnl-query');
        await click('account-pnl-toggle'); // 收合
        await click('account-pnl-toggle'); // 再展開（已有資料）
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(2);
    });

    it('changing the period waits for the query button', async () => {
        await render();
        await click('account-pnl-toggle');
        // 用「近 30 天」（範圍一定與今日不同）：原本點「本週」，星期一時本週＝今日，範圍沒變就不會等查詢，每到週一必失敗
        const last30 = byTestId('pnl-period').findAll(n => n.type === 'button').find(b => textOf(b).includes('30'))!;
        expect(last30).toBeDefined();
        await act(async () => { last30.props.onClick(); });
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(2);
        expect(allByTestId('pnl-idle')).toHaveLength(1);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(4);
    });

    it('keeps other accounts when one account fails', async () => {
        m.fetchProfitLoss.mockImplementation(async (market: string) => {
            if (market === 'F') throw new Error('期貨逾時');
            return [stockPnl(1, '2330', 300)];
        });
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => {
            if (market === 'F') throw new Error('期貨逾時');
            return pnlSum(0, 0);
        });
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-total'))).toContain('+$300');
        expect(text()).toContain('部分帳戶查詢失敗');
        expect(text()).toContain('期貨逾時');
    });

    it('expands E.SUN rows into fills and trading costs', async () => {
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        m.esunTx = {
            fetchedAt: Date.now(),
            details: [{
                rowId: 1, code: '2330', name: '台積電', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '現股', cond: 'Cash', marketCode: '', market: null,
                tradeDate: twDate(0), settleDate: twDate(2), profitLossDate: twDate(0).replace(/-/g, ''), shares: 1000, avgPrice: 600, priceQty: 600000, cost: -500000, income: 598000, realizedPnl: 98000, realizedPnlPct: 19.6,
                fills: [
                    { code: '2330', name: '', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '', marketCode: '', market: null, orderNo: 'A1234', tradeDate: twDate(0), tradeTime: '09:01:02', settleDate: '', price: 600, shares: 1000, priceQty: 600000, fee: 855, shortFee: null, tax: 1800, capitalGainsTax: null, netAmount: 597345, realizedPnl: 98000, realizedPnlPct: 19.6, userDef: '' },
                ],
            }],
        };
        m.fetchProfitLoss.mockResolvedValue([stockPnl(1, '2330', 98000)]);
        m.fetchProfitLossSummary.mockResolvedValue(pnlSum(98000, 1));
        await render();
        await click('account-pnl-toggle');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(1);
        expect(allByTestId('pnl-esun-limit')).toHaveLength(1);
        await click('pnl-esun-detail-toggle');
        expect(textOf(byTestId('pnl-esun-cost-total'))).toBe('$2,655');
        expect(textOf(byTestId('pnl-esun-detail'))).toContain('09:01:02');
    });
});

describe('AccountPage realized P&L 期貨費稅與匯出 CSV', () => {
    const share = vi.fn();
    const futRow = (id: number, code: string, pnl: number, over: object) =>
        ({ id, code, quantity: 1, pnl, date: twDate(0).replace(/-/g, ''), direction: 'Buy', entry_price: 27000, cover_price: 27010, ...over });
    const setFutures = (...rows: object[]) => {
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S' ? [{ ...stockPnl(1, '0050', 300), quantity: 0.2 }] : rows));
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => (market === 'S' ? pnlSum(300, 1) : pnlSum(0, 0)));
    };
    beforeEach(() => {
        share.mockReset().mockResolvedValue(undefined);
        m.notify.mockClear();
        vi.stubGlobal('navigator', { share, canShare: () => true });
        m.contracts = { TXFL6: { code: 'TXFL6', name: '臺股期貨12' } };
    });
    async function openCard() {
        await render();
        await click('account-pnl-toggle');
        await act(async () => { await vi.dynamicImportSettled(); });
    }

    it('期貨列顯示手續費、期交稅、淨損益；合計與各列一致', async () => {
        setFutures(futRow(1, 'TXFL6', 2000, { fee: 40, tax: 108 }), futRow(2, 'TXFL6', -1000, { fee: 40, tax: 107 }));
        await openCard();
        expect(allByTestId('pnl-row-cost').map(textOf)).toEqual(['手續費 $40・期交稅 $108・淨損益 +$1,852', '手續費 $40・期交稅 $107・淨損益 −$1,147']);
        expect(textOf(byTestId('pnl-total'))).toContain('+$1,300');
        expect(['pnl-cost-fee', 'pnl-cost-tax', 'pnl-cost-net'].map(id => textOf(byTestId(id)))).toEqual(['$80', '$215', '+$1,005']); // 1852−1147＋300
        expect(textOf(byTestId('pnl-cost-note'))).toContain('證券損益已含費稅');
    });

    it('缺手續費：該列與合計的淨損益顯示 —，不當成 0', async () => {
        setFutures(futRow(1, 'TXFL6', 2000, { tax: 108 }));
        await openCard();
        expect(textOf(byTestId('pnl-row-cost'))).toBe('手續費 —・期交稅 $108・淨損益 —');
        expect(['pnl-cost-fee', 'pnl-cost-tax', 'pnl-cost-net'].map(id => textOf(byTestId(id)))).toEqual(['—', '—', '—']);
        expect(textOf(byTestId('pnl-cost-note'))).toContain('無法計算淨損益');
    });

    it('遮蔽金額時費稅與淨損益不露數字；沒有期貨列時不顯示', async () => {
        m.privMoney = true;
        setFutures(futRow(1, 'TXFL6', 2000, { fee: 40, tax: 108 }));
        await openCard();
        for (const id of ['pnl-row-cost', 'pnl-cost-fee', 'pnl-cost-tax', 'pnl-cost-net']) expect(textOf(byTestId(id))).not.toMatch(/\d/);
        await act(async () => view!.unmount());
        resetAccountPageCacheForTest();
        resetOnDemandForTest();
        setFutures();
        await openCard();
        expect(allByTestId('pnl-cost')).toHaveLength(0);
        expect(allByTestId('pnl-row-cost')).toHaveLength(0);
    });

    it('匯出：畫面一列一筆，零股以股數寫出，帶名稱與淨損益；按下當下就開分享面板', async () => {
        setFutures(futRow(1, 'TXFL6', 2000, { fee: 40, tax: 108 }));
        await openCard();
        await click('pnl-export');
        const file = (share.mock.calls[0]![0] as { files: File[] }).files[0]!;
        expect(file.name).toMatch(/^已實現損益-\d{8}-\d{4}\.csv$/);
        const rows = (await file.text()).trim().split('\r\n').slice(1).map(l => l.split(','));
        // 市場、帳號、代碼、名稱、數量、單位、損益、手續費、期交稅、淨損益
        expect(rows.map(r => [1, 2, 3, 4, 7, 8, 11, 12, 13, 14].map(i => r[i]))).toEqual(expect.arrayContaining([
            ['期貨', 'F002000-7654321', 'TXFL6', '臺股期貨12', '1', '口', '2000', '40', '108', '1852'],
            ['證券', '9A95-1234567', '="0050"', '', '200', '股', '300', '', '', '300'],
        ]));
        expect(rows).toHaveLength(2);
    });

    it('部分帳戶查詢失敗：說明、不匯出', async () => {
        m.fetchProfitLoss.mockImplementation(async (market: string) => {
            if (market === 'F') throw new Error('期貨逾時');
            return [stockPnl(1, '2330', 300)];
        });
        await openCard();
        await click('pnl-export');
        expect(share).not.toHaveBeenCalled();
        expect(m.notify).toHaveBeenCalledWith({ kind: 'warn', title: '已實現損益不完整，未匯出', body: expect.stringContaining('部分帳戶') });
    });
});

describe('AccountPage realized P&L fee rebate', () => {
    beforeEach(() => {
        resetTradingCostSettings();
        resetBrokerCostSettings();
    });
    afterEach(() => {
        resetTradingCostSettings();
        resetBrokerCostSettings();
    });
    /** 永豐現股 2 張 × 100、損益 5,000（2.8 折月退 → 退 405） */
    const sinoRow = { ...stockPnl(1, '2330', 5000), quantity: 2, price: 100 };

    it('永豐 2.8 折月退：合計下方顯示退佣合計、退佣後損益、設定；股票列有退佣小字，期貨列沒有', async () => {
        setBrokerFeeSettings('sinopac', { feeDiscount: 0.28, rebateMode: 'monthly' });
        setBrokerFeeSettings('esun', { feeDiscount: 0.6, rebateMode: 'monthly' });
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S'
            ? [sinoRow]
            : [{ id: 1, code: 'TXFL6', quantity: 1, pnl: 2000, date: twDate(0), direction: 'Buy', entry_price: 1, cover_price: 2, fee: 0, tax: 0 }]));
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => (market === 'S' ? pnlSum(5000, 1) : pnlSum(0, 0)));
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-total'))).toContain('+$7,000');
        expect(textOf(byTestId('pnl-rebate-total'))).toBe('$405');
        expect(textOf(byTestId('pnl-total-after-rebate'))).toBe('+$7,405');
        expect(textOf(byTestId('pnl-rebate-split'))).toBe('$200／$205');
        // 只列出本次查詢有的股票券商（玉山沒有列 → 不列）
        expect(textOf(byTestId('pnl-rebate-settings'))).toBe('永豐：月退 2.8 折');
        expect(text()).toContain('期貨不計退佣');
        expect(allByTestId('pnl-rebate-unknown')).toHaveLength(0);
        expect(allByTestId('pnl-rebate-off')).toHaveLength(0);
        const lines = allByTestId('pnl-row-rebate');
        expect(lines).toHaveLength(1);
        expect(textOf(lines[0]!)).toBe('退佣 ≈ $405（買 200＋賣 205）・退佣後 ≈ +$5,405');
        // 三段各自不拆行：「退佣 ≈ 金額」「（買 X＋賣 Y）」「退佣後 ≈ 金額」
        expect(lines[0]!.findAllByType('span').map(n => textOf(n))).toEqual(['退佣 ≈ $405', '（買 200＋賣 205）', '退佣後 ≈ +$5,405']);
        const rows = allByTestId('pnl-row');
        expect(rows.find(r => textOf(r).includes('TXFL6'))!.findAll(n => n.props['data-testid'] === 'pnl-row-rebate')).toHaveLength(0);
        // 退佣只顯示，不呼叫任何送單、改單、刪單
        Object.values(m.send).forEach(f => expect(f).not.toHaveBeenCalled());
    });

    it('缺成交價的列不計入並說明筆數', async () => {
        setTradingCostSettings({ feeDiscount: 0.28, rebateMode: 'monthly' });
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S' ? [sinoRow, { ...stockPnl(2, '2317', 100), price: 0 }] : []));
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => (market === 'S' ? pnlSum(5100, 2) : pnlSum(0, 0)));
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-rebate-total'))).toBe('$405');
        expect(textOf(byTestId('pnl-total-after-rebate'))).toBe('+$5,505');
        expect(textOf(byTestId('pnl-rebate-unknown'))).toBe('1 筆缺成交價或數量，無法估算退佣，未計入。');
        expect(allByTestId('pnl-row-rebate')).toHaveLength(1);
    });

    it('沒有月退（預設 10 折）：只顯示提示，沒有退佣數字', async () => {
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-rebate-off'))).toContain('沒有月退');
        expect(allByTestId('pnl-rebate-total')).toHaveLength(0);
        expect(allByTestId('pnl-total-after-rebate')).toHaveLength(0);
        expect(allByTestId('pnl-row-rebate')).toHaveLength(0);
    });

    it('成交即折也視為沒有退佣', async () => {
        setBrokerFeeSettings('sinopac', { feeDiscount: 0.28, rebateMode: 'instant' });
        await render();
        await click('account-pnl-toggle');
        expect(allByTestId('pnl-rebate-off')).toHaveLength(1);
    });

    it('遮蔽金額時退佣、退佣後損益與列小字都不露數字', async () => {
        m.privMoney = true;
        setBrokerFeeSettings('sinopac', { feeDiscount: 0.28, rebateMode: 'monthly' });
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S' ? [sinoRow] : []));
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => (market === 'S' ? pnlSum(5000, 1) : pnlSum(0, 0)));
        await render();
        await click('account-pnl-toggle');
        for (const id of ['pnl-rebate-total', 'pnl-rebate-split', 'pnl-total-after-rebate', 'pnl-row-rebate']) {
            expect(textOf(byTestId(id))).not.toMatch(/\d/);
            expect(textOf(byTestId(id))).toContain('•••••');
        }
    });

    it('玉山列用玉山的設定與成交明細：列、合計、展開明細三處一致', async () => {
        setBrokerFeeSettings('sinopac', { feeDiscount: 0.6, rebateMode: 'monthly' });
        setBrokerFeeSettings('esun', { feeDiscount: 0.28, rebateMode: 'monthly' });
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        m.esunTx = {
            fetchedAt: Date.now(),
            details: [{
                rowId: 1, code: '2330', name: '台積電', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '現股', cond: 'Cash', marketCode: '', market: null,
                tradeDate: twDate(0), settleDate: twDate(2), profitLossDate: twDate(0).replace(/-/g, ''), shares: 1000, avgPrice: 600, priceQty: 600000, cost: -500000, income: 598000, realizedPnl: 98000, realizedPnlPct: 19.6,
                fills: [
                    { code: '2330', name: '', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '', marketCode: '', market: null, orderNo: 'A1234', tradeDate: twDate(0), tradeTime: '09:01:02', settleDate: '', price: 600, shares: 1000, priceQty: 600000, fee: 855, shortFee: null, tax: 1800, capitalGainsTax: null, netAmount: 597345, realizedPnl: 98000, realizedPnlPct: 19.6, userDef: '' },
                ],
            }],
        };
        m.fetchProfitLoss.mockResolvedValue([stockPnl(1, '2330', 98000)]);
        m.fetchProfitLossSummary.mockResolvedValue(pnlSum(98000, 1));
        await render();
        await click('account-pnl-toggle');
        // 平倉手續費 855（明細）退 616；開倉 502,000 估 715 退 515
        expect(textOf(byTestId('pnl-rebate-total'))).toBe('$1,131');
        expect(textOf(byTestId('pnl-total-after-rebate'))).toBe('+$99,131');
        expect(textOf(byTestId('pnl-rebate-settings'))).toBe('玉山：月退 2.8 折');
        expect(textOf(byTestId('pnl-rebate-split'))).toBe('$515／$616');
        expect(textOf(byTestId('pnl-row-rebate'))).toBe('退佣 ≈ $1,131（買 515＋賣 616）・退佣後 ≈ +$99,131');
        await click('pnl-esun-detail-toggle');
        expect(textOf(byTestId('pnl-esun-rebate'))).toBe('$1,131');
        expect(textOf(byTestId('pnl-esun-rebate-buy'))).toBe('$515');
        expect(textOf(byTestId('pnl-esun-rebate-sell'))).toBe('$616');
        expect(textOf(byTestId('pnl-esun-rebate-source'))).toBe('賣出手續費依成交明細，買進手續費以價金估算（明細未列）。');
        expect(textOf(byTestId('pnl-esun-after-rebate'))).toBe('+$99,131');
        expect(textOf(byTestId('pnl-esun-detail'))).toContain('預估退佣（月退 2.8 折）');
        expect(textOf(byTestId('pnl-esun-detail'))).toContain('退佣後損益');
    });

    it('遮蔽金額時玉山明細的買進、賣出退佣也不露數字', async () => {
        m.privMoney = true;
        setBrokerFeeSettings('esun', { feeDiscount: 0.28, rebateMode: 'monthly' });
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        m.esunTx = {
            fetchedAt: Date.now(),
            details: [{
                rowId: 1, code: '2330', name: '台積電', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '現股', cond: 'Cash', marketCode: '', market: null,
                tradeDate: twDate(0), settleDate: twDate(2), profitLossDate: twDate(0).replace(/-/g, ''), shares: 1000, avgPrice: 600, priceQty: 600000, cost: -500000, income: 598000, realizedPnl: 98000, realizedPnlPct: 19.6,
                fills: [
                    { code: '2330', name: '', buySell: 'S', action: 'Sell', tradeType: '0', tradeTypeLabel: '', marketCode: '', market: null, orderNo: 'A1234', tradeDate: twDate(0), tradeTime: '09:01:02', settleDate: '', price: 600, shares: 1000, priceQty: 600000, fee: 855, shortFee: null, tax: 1800, capitalGainsTax: null, netAmount: 597345, realizedPnl: 98000, realizedPnlPct: 19.6, userDef: '' },
                ],
            }],
        };
        m.fetchProfitLoss.mockResolvedValue([stockPnl(1, '2330', 98000)]);
        m.fetchProfitLossSummary.mockResolvedValue(pnlSum(98000, 1));
        await render();
        await click('account-pnl-toggle');
        await click('pnl-esun-detail-toggle');
        for (const id of ['pnl-rebate-split', 'pnl-row-rebate', 'pnl-esun-rebate', 'pnl-esun-rebate-buy', 'pnl-esun-rebate-sell', 'pnl-esun-after-rebate']) {
            expect(textOf(byTestId(id))).not.toMatch(/\d/);
            expect(textOf(byTestId(id))).toContain('•••••');
        }
    });

    it('永豐 6 折三列驗算：合計買 868＋賣 920＝1,788；融券回補的買＝回補', async () => {
        setBrokerFeeSettings('sinopac', { feeDiscount: 0.6, rebateMode: 'monthly' });
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S'
            ? [
                { ...stockPnl(1, '2330', 82_000), quantity: 1, price: 1085 },
                { ...stockPnl(2, '2317', 13_000), quantity: 2, price: 212.5, cond: 'ShortSelling' },
                { ...stockPnl(3, '0050', -4600), quantity: 0.5, price: 181 },
            ]
            : []));
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => (market === 'S' ? pnlSum(90_400, 3) : pnlSum(0, 0)));
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-rebate-total'))).toBe('$1,788');
        expect(textOf(byTestId('pnl-rebate-split'))).toBe('$868／$920');
        expect(allByTestId('pnl-row-rebate').map(n => textOf(n))).toEqual([
            '退佣 ≈ $1,190（買 572＋賣 618）・退佣後 ≈ +$83,190',
            '退佣 ≈ $492（買 242＋賣 250）・退佣後 ≈ +$13,492',
            '退佣 ≈ $106（買 54＋賣 52）・退佣後 ≈ −$4,494',
        ]);
    });
});

describe('AccountPage realized P&L custom range', () => {
    // 固定系統日期（不依賴今天是星期幾或月初）：2026-11-09 10:00 台北；冷卻／全域間隔用注入的時鐘
    const NOW = Date.UTC(2026, 10, 9, 2, 0, 0);
    let t = 0;
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        t = NOW;
        resetOnDemandForTest(() => t);
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    const pnlCalls = () => m.fetchProfitLoss.mock.calls.length + m.fetchProfitLossSummary.mock.calls.length;
    const queryButton = () => byTestId('pnl-query');
    async function openCustom() {
        await render();
        await click('account-pnl-toggle'); // 展開：讀取「今日」（2 帳戶 × 列表＋彙總）
        expect(pnlCalls()).toBe(4);
        await pickPeriod('自訂');
    }

    it('first switch defaults to the last 30 days, waits for 查詢, then sends exactly the displayed range', async () => {
        await openCustom();
        expect(byTestId('pnl-begin').props.value).toBe('2026-10-11');
        expect(byTestId('pnl-end').props.value).toBe('2026-11-09');
        expect(textOf(byTestId('pnl-range'))).toBe('2026-10-11 ～ 2026-11-09（台北日期，共 30 天）');
        expect(allByTestId('pnl-idle')).toHaveLength(1);
        expect(pnlCalls()).toBe(4);
        expect(queryButton().props.disabled).toBe(false);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenCalledWith('S', stock, '2026-10-11', '2026-11-09', 'Share');
        expect(m.fetchProfitLoss).toHaveBeenCalledWith('F', fut, '2026-10-11', '2026-11-09');
        expect(m.fetchProfitLossSummary).toHaveBeenCalledWith('S', stock, '2026-10-11', '2026-11-09');
        expect(m.fetchProfitLossSummary).toHaveBeenCalledWith('F', fut, '2026-10-11', '2026-11-09');
        expect(pnlCalls()).toBe(8);
        expect(allByTestId('pnl-total')).toHaveLength(1);
    });

    it('labels the native date fields and sets min / max (end ≤ today, begin ≤ end, begin ≥ end − 179)', async () => {
        await openCustom();
        const begin = byTestId('pnl-begin');
        const end = byTestId('pnl-end');
        expect(begin.props.type).toBe('date');
        expect(end.props.type).toBe('date');
        // 可見標籤＝無障礙名稱（label 包住 input）
        expect(begin.parent!.type).toBe('label');
        expect(textOf(begin.parent!)).toBe('起日');
        expect(textOf(end.parent!)).toBe('迄日');
        expect(end.props.max).toBe('2026-11-09');
        expect(begin.props.max).toBe('2026-11-09');
        expect(begin.props.min).toBe('2026-05-14');
        await setDate('pnl-end', '2026-10-01');
        expect(byTestId('pnl-begin').props.max).toBe('2026-10-01');
        expect(byTestId('pnl-begin').props.min).toBe('2026-04-05');
    });

    it('changing a date returns to idle; the next query uses the new dates', async () => {
        await openCustom();
        await click('pnl-query');
        expect(allByTestId('pnl-total')).toHaveLength(1);
        await setDate('pnl-begin', '2026-10-01');
        expect(allByTestId('pnl-idle')).toHaveLength(1);
        expect(allByTestId('pnl-total')).toHaveLength(0);
        expect(textOf(byTestId('pnl-range'))).toBe('2026-10-01 ～ 2026-11-09（台北日期，共 40 天）');
        expect(pnlCalls()).toBe(8);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenLastCalledWith('F', fut, '2026-10-01', '2026-11-09');
        expect(pnlCalls()).toBe(12);
    });

    it('invalid ranges disable 查詢 with a role=status reason, keep the typed dates, and send nothing', async () => {
        await openCustom();
        const cases: [Partial<Record<'pnl-begin' | 'pnl-end', string>>, string][] = [
            [{ 'pnl-begin': '2026-05-13', 'pnl-end': '2026-11-09' }, '區間最多 180 天（目前 181 天）。'],
            [{ 'pnl-begin': '2026-11-05', 'pnl-end': '2026-11-01' }, '起日不能晚於迄日。'],
            [{ 'pnl-begin': '2026-11-01', 'pnl-end': '2026-11-10' }, '迄日不能晚於今天（2026-11-09）。'],
            [{ 'pnl-begin': '' }, '請選擇起日。'],
        ];
        for (const [dates, reason] of cases) {
            for (const [id, value] of Object.entries(dates)) await setDate(id as 'pnl-begin' | 'pnl-end', value);
            const status = byTestId('pnl-range-problem');
            expect(status.props.role).toBe('status');
            expect(textOf(status)).toBe(reason);
            expect(byTestId('pnl-begin').props['aria-describedby']).toBe(status.props.id);
            expect(queryButton().props.disabled).toBe(true);
            expect(textOf(queryButton())).toBe('查詢');
            expect(allByTestId('pnl-idle')).toHaveLength(0);
            // 不偷偷修正
            for (const [id, value] of Object.entries(dates)) expect(byTestId(id).props.value).toBe(value);
            await click('pnl-query');
        }
        expect(pnlCalls()).toBe(4);
        // 改成剛好 180 天：原因消失、可以查詢
        await setDate('pnl-begin', '2026-05-14');
        await setDate('pnl-end', '2026-11-09');
        expect(allByTestId('pnl-range-problem')).toHaveLength(0);
        expect(textOf(byTestId('pnl-range'))).toContain('共 180 天');
        expect(queryButton().props.disabled).toBe(false);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenLastCalledWith('F', fut, '2026-05-14', '2026-11-09');
    });

    it('E.SUN: 4 queries per minute across ranges; the 5th waits for the oldest to leave the window', async () => {
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        const start = t;
        await render();
        await click('account-pnl-toggle'); // 第 1 次：今日（t+0）
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(1);
        expect(textOf(byTestId('pnl-esun-limit'))).toBe(`玉山已實現損益最長查詢 180 天，每分鐘最多查詢 ${PNL_ESUN_QUERIES_PER_MIN} 次。`);
        await pickPeriod('自訂');
        for (const [i, begin] of ['2026-10-12', '2026-10-13', '2026-10-14'].entries()) {
            t = start + (i + 1) * 10_000; // 第 2～4 次：t+10s、t+20s、t+30s，各一個不同區間
            await setDate('pnl-begin', begin);
            await click('pnl-query');
        }
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(4);
        expect(m.fetchProfitLoss).toHaveBeenLastCalledWith('S', esunStock, '2026-10-14', '2026-11-09', 'Share');
        // 第 5 次（另一個區間）：等 t+0 那次滑出視窗 → 還有 30 秒
        await setDate('pnl-begin', '2026-10-15');
        expect(queryButton().props.disabled).toBe(true);
        expect(textOf(queryButton())).toBe('查詢（30 秒）');
        await click('pnl-query'); // 強按也不送出
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(4);
        t = start + 50_000;
        await rerender();
        expect(textOf(queryButton())).toBe('查詢（10 秒）');
        t = start + 60_000;
        await rerender();
        expect(textOf(queryButton())).toBe('查詢');
        expect(queryButton().props.disabled).toBe(false);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(5);
        expect(m.fetchProfitLoss).toHaveBeenLastCalledWith('S', esunStock, '2026-10-15', '2026-11-09', 'Share');
        // 視窗又滿：下一個區間要等 t+10s 那次滑出
        await setDate('pnl-begin', '2026-10-16');
        expect(textOf(queryButton())).toBe('查詢（10 秒）');
    });

    it('SinoPac only: a different range can be queried right away (no E.SUN window)', async () => {
        await openCustom(); // 展開時已查「今日」
        expect(queryButton().props.disabled).toBe(false);
        expect(textOf(queryButton())).toBe('查詢');
        await click('pnl-query');
        expect(pnlCalls()).toBe(8);
        for (const begin of ['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24']) {
            await setDate('pnl-begin', begin);
            expect(textOf(queryButton())).toBe('查詢');
            await click('pnl-query');
        }
        expect(pnlCalls()).toBe(28);
        expect(m.fetchProfitLoss).toHaveBeenLastCalledWith('F', fut, '2026-10-24', '2026-11-09');
        expect(textOf(byTestId('pnl-range'))).toContain('2026-10-24');
    });

    it('keeps the custom dates for the session (period switch and remount), without storage', async () => {
        await openCustom();
        await setDate('pnl-begin', '2026-09-01');
        await setDate('pnl-end', '2026-09-30');
        await pickPeriod('今日');
        expect(allByTestId('pnl-begin')).toHaveLength(0);
        await pickPeriod('自訂');
        expect(byTestId('pnl-begin').props.value).toBe('2026-09-01');
        expect(byTestId('pnl-end').props.value).toBe('2026-09-30');
        await act(async () => view?.unmount());
        await render();
        await click('account-pnl-toggle');
        await pickPeriod('自訂');
        expect(byTestId('pnl-begin').props.value).toBe('2026-09-01');
        expect(byTestId('pnl-end').props.value).toBe('2026-09-30');
        // 只存在模組層：卡片不讀寫任何 storage
        const src = readFileSync(new URL('../components/account/realized-pnl-card.tsx', import.meta.url), 'utf8');
        expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    });

    it('S1: every control in the custom range flow sends, amends or cancels no order', async () => {
        await openCustom();
        await click('pnl-query');
        await setDate('pnl-begin', '2026-01-01'); // 不合法（> 180 天）
        await click('pnl-query');
        await setDate('pnl-begin', '2026-08-01');
        await click('pnl-query');
        const buttons = () => byTestId('account-pnl').findAll(n => n.type === 'button');
        const count = buttons().length;
        for (let i = 0; i < count; i++) {
            const b = buttons()[i];
            if (!b || b.props.disabled) continue;
            await act(async () => b.props.onClick?.());
        }
        for (const f of [...Object.values(m.send), ...Object.values(m.esunSend)]) expect(f).not.toHaveBeenCalled();
        // 只呼叫唯讀查詢
        expect(m.fetchProfitLoss).toHaveBeenCalled();
    });
});

describe('AccountPage E.SUN overview and reserves', () => {
    it('reads the E.SUN overview on demand with a cooldown and hides the SinoPac reserve card', async () => {
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        await render();
        expect(allByTestId('account-reserve')).toHaveLength(0);
        expect(m.fetchAccountOverview).not.toHaveBeenCalled();
        await click('account-esun-overview-toggle');
        expect(m.fetchAccountOverview).toHaveBeenCalledTimes(1);
        expect(m.fetchAccountOverview).toHaveBeenCalledWith(esunStock);
        expect(textOf(byTestId('esun-available-balance'))).toBe('$88,000');
        const body = textOf(byTestId('esun-overview-body'));
        expect(body).toContain('非最新資料');
        expect(body).toContain('不可當沖');
        expect(body).toContain('2026-11-06');
        expect(byTestId('esun-overview-query').props.disabled).toBe(true);
        await click('esun-overview-query');
        expect(m.fetchAccountOverview).toHaveBeenCalledTimes(1);
    });

    it('does not query reserves in simulation and explains why', async () => {
        m.route = { simulation: true };
        await render();
        expect(allByTestId('account-esun-overview')).toHaveLength(0);
        await click('account-reserve-toggle');
        expect(textOf(byTestId('reserve-sim'))).toContain('模擬環境不支援');
        expect(m.fetchStockReserveSummary).not.toHaveBeenCalled();
        expect(m.fetchEarmarkingDetail).not.toHaveBeenCalled();
    });

    it('reads SinoPac reserves on demand (read-only) and tolerates a partial failure', async () => {
        await render();
        expect(m.fetchStockReserveSummary).not.toHaveBeenCalled();
        await click('account-reserve-toggle');
        expect(m.fetchStockReserveSummary).toHaveBeenCalledTimes(1);
        expect(m.fetchStockReserveDetail).toHaveBeenCalledTimes(1);
        expect(m.fetchEarmarkingDetail).toHaveBeenCalledTimes(1);
        const body = textOf(byTestId('reserve-body'));
        expect(body).toContain('2,000 股 / 1,000 股');
        expect(body).toContain('圈存明細暫時無法查詢');
        // 不提供任何申請動作
        const buttons = view!.root.findAll(n => n.type === 'button').map(textOf).join('|');
        expect(buttons).not.toMatch(/申請|預收股票|圈存申請/);
        await click('reserve-query');
        expect(m.fetchStockReserveSummary).toHaveBeenCalledTimes(1);
    });
});

describe('AccountPage status', () => {
    it('shows server mode, usage and diagnostics', async () => {
        await render();
        expect(textOf(byTestId('server-mode'))).toBe('模擬');
        expect(textOf(byTestId('server-usage'))).toContain('100 MiB');
        expect(allByTestId('diag-build')).toHaveLength(1);
        expect(m.refreshHealth).toHaveBeenCalledTimes(1);
        expect(m.fetchHealth).toHaveBeenCalledTimes(1);
        // 伺服器卡的 health 讀取登記給前景憑證提醒沿用（同一個 promise，不另發）
        expect(m.shareHealth).toHaveBeenCalledTimes(1);
        expect(m.shareHealth.mock.calls[0]![0]).toBe(m.fetchHealth.mock.results[0]!.value);
    });

    it('shows E.SUN bridge session state from the service health', async () => {
        m.esunHealth = { ok: true, configured: true, problems: [], environment: 'SIMULATION', account: null, loggedIn: true, loginError: null, sessionExpired: true, wsConnected: false };
        await render();
        const esun = textOf(byTestId('conn-esun'));
        expect(esun).toContain('已登入');
        expect(esun).toContain('模擬');
        expect(esun).toContain('已失效');
        expect(esun).toContain('未連線');
    });
});

describe('AccountPage realized P&L names', () => {
    it('shows name first and code second: own name field, contract cache, lookup, or the code alone on failure', async () => {
        m.contracts = { '2330': { code: '2330', name: '台積電' } };
        m.ensureContract.mockImplementation(async (code: string) => {
            if (code === 'TXFL6') {
                m.contracts = { ...m.contracts, TXFL6: { code: 'TXFL6', name: '臺股期貨12' } };
                return m.contracts.TXFL6;
            }
            throw new Error('not found');
        });
        m.fetchProfitLoss.mockImplementation(async (market: string) => (market === 'S'
            ? [stockPnl(1, '2330', 300), stockPnl(2, '2317', -900), stockPnl(3, '2317', -100), { ...stockPnl(4, '1101', 50), name: '台泥' }]
            : [{ id: 1, code: 'TXFL6', quantity: 1, pnl: 2000, date: twDate(0), direction: 'Buy', entry_price: 1, cover_price: 2, fee: 0, tax: 0 }]));
        await render();
        await click('account-pnl-toggle');
        await rerender(); // 合約查詢完成後重繪（測試的 useContract 不訂閱）
        const rows = allByTestId('pnl-row');
        const byCode = (code: string) => rows.filter(r => textOf(r).includes(code));
        const nameOf = (node: ReactTestInstance) => textOf(node.find(n => n.props['data-testid'] === 'pnl-name'));
        // 依 |損益|：TXFL6 → 2317 → 2330 → 2317 → 1101
        expect(nameOf(rows[0]!)).toBe('臺股期貨12');
        expect(textOf(rows[0]!)).toContain('TXFL6 · 期貨');
        expect(nameOf(byCode('2330')[0]!)).toBe('台積電');
        expect(byCode('2330')[0]!.props['aria-label']).toBe('台積電 2330 已實現損益');
        expect(nameOf(byCode('1101')[0]!)).toBe('台泥');
        // 查詢失敗：只顯示代碼
        expect(nameOf(byCode('2317')[0]!)).toBe('2317');
        expect(byCode('2317')[0]!.props['aria-label']).toBe('2317 已實現損益');
        // 已有名稱（快取 2330、列帶 1101）不查；其餘每個不重複代碼一次（2317 兩列只查一次）
        expect(m.ensureContract.mock.calls.map(c => c[0]).sort()).toEqual(['2317', 'TXFL6']);
    });

    it('uses the E.SUN transaction detail name for E.SUN rows without querying', async () => {
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        m.fetchProfitLoss.mockResolvedValue([stockPnl(1, '2884', 120)]);
        m.fetchProfitLossSummary.mockResolvedValue(pnlSum(120, 1));
        m.esunTx = { details: [{ rowId: 1, code: '2884', name: '玉山金', fills: [] }] };
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-name'))).toBe('玉山金');
        expect(m.ensureContract).not.toHaveBeenCalled();
    });
});

describe('AccountPage today trading limit card', () => {
    const sinopacLimits = {
        trading_limit: 1000000, trading_used: 200000, trading_available: 800000, margin_limit: 0, margin_used: 0, margin_available: 0, short_limit: 0, short_used: 0, short_available: 0,
    };

    it('sits at the top of the page', async () => {
        await render();
        const order = testIdOrder();
        expect(order.indexOf('account-limits')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('account-limits')).toBeLessThan(order.indexOf('account-accounts'));
    });

    it('永豐: available is the main value with used and total', async () => {
        m.fetchTradingLimits.mockResolvedValue(sinopacLimits);
        await render();
        expect(byTestId('account-limits').props['aria-label']).toBe('今日剩餘交易額度（永豐）');
        expect(textOf(byTestId('limits-today'))).toContain('現股今日剩餘（可用）');
        expect(textOf(byTestId('limits-today-value'))).toBe('$800,000');
        expect(textOf(byTestId('limits-today-sub'))).toBe('已用 $200,000 · 總額度 $1,000,000');
        expect(text()).toContain('資料時間');
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
    });

    it('玉山: shows 估算剩餘 (cap − today buys, filled + pending) with the breakdown and the note; no extra query', async () => {
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        m.fetchTradingLimits.mockResolvedValue({
            trading_limit: 2000000, trading_used: 0, trading_available: 2000000, margin_limit: 0, margin_used: 0, margin_available: 0, short_limit: 0, short_used: 0, short_available: 0,
        });
        const acct = { broker_id: 'ESUN', account_id: '0011223', account_type: 'S' };
        const row = (id: string, action: string, status: string, qty: number, deal: number, cancel: number, price: number, lot = 'Common', deals: unknown[] = []) => ({
            account: esunStock,
            contract: { code: '2884', security_type: 'STK', exchange: 'TSE', target_code: null },
            order: { id, seqno: id, ordno: id, action, price, quantity: qty, price_type: 'LMT', order_lot: lot, account: acct },
            status: { id, status, status_code: '', order_quantity: qty, deal_quantity: deal, cancel_quantity: cancel, modified_price: 0, msg: '', deals },
        });
        m.trading = {
            ...m.trading,
            queries: { orders: { updatedAt: 1, needsReconcile: false } },
            trades: [
                // 部分成交後刪單：只計已成交 1 張 × 30 = 30,000
                row('A', 'Buy', 'Cancelled', 3, 1, 2, 30, 'Common', [{ seq: '1', price: 30, quantity: 1, ts: 0 }]),
                // 盤中零股 500 股 × 40 未成交 = 20,000
                row('B', 'Buy', 'Submitted', 500, 0, 0, 40, 'IntradayOdd'),
                // 賣出不計
                row('C', 'Sell', 'Submitted', 5, 0, 0, 30),
            ],
        };
        await render();
        expect(byTestId('account-limits').props['aria-label']).toBe('今日剩餘交易額度（玉山）');
        const hero = textOf(byTestId('limits-today'));
        expect(hero).toContain('現股 估算剩餘');
        expect(hero).toContain('估算');
        expect(hero).not.toContain('可用');
        expect(hero).not.toContain('已用');
        expect(textOf(byTestId('limits-today-value'))).toBe('$1,950,000');
        expect(textOf(byTestId('limits-today-sub'))).toBe('上限 $2,000,000；今日買進 已成交 $30,000＋未成交 $20,000');
        expect(allByTestId('limits-estimate-flags')).toHaveLength(0);
        expect(textOf(byTestId('limits-caps-only'))).toContain('可能與券商數字不同');
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        // S1：估算只讀既有委託資料，不送、不改、不刪任何委託
        for (const f of Object.values(m.send)) expect(f).not.toHaveBeenCalled();
    });

    it('玉山: masks the estimate and flags unknown-outcome orders', async () => {
        m.privMoney = true;
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        m.fetchTradingLimits.mockResolvedValue({
            trading_limit: 2000000, trading_used: 0, trading_available: 2000000, margin_limit: 0, margin_used: 0, margin_available: 0, short_limit: 0, short_used: 0, short_available: 0,
        });
        m.trading = {
            ...m.trading,
            queries: { orders: { updatedAt: 1, needsReconcile: true } },
            trades: [{
                account: esunStock,
                contract: { code: '2884', security_type: 'STK', exchange: 'TSE', target_code: null },
                order: { id: 'U', seqno: 'U', ordno: '', action: 'Buy', price: 30, quantity: 1, price_type: 'LMT', order_lot: 'Common' },
                status: { id: 'U', status: 'PendingSubmit', status_code: '', order_quantity: 1, deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [] },
            }],
        };
        await render();
        expect(textOf(byTestId('limits-today-value'))).toBe('•••••');
        expect(textOf(byTestId('limits-today-sub'))).toBe('上限 •••••；今日買進 已成交 •••••＋未成交 •••••');
        expect(textOf(byTestId('limits-estimate-flags'))).toBe('含 1 筆結果未知的委託（以未成交計）；委託待對帳，估算可能不完整');
    });

    it('no data (simulation / outside hours): no main value, explains instead of $0', async () => {
        await render();
        expect(allByTestId('limits-today')).toHaveLength(0);
        expect(textOf(byTestId('limits-empty'))).toContain('08:30–15:00');
    });

    it('loading and error states', async () => {
        let reject!: (e: Error) => void;
        m.fetchTradingLimits.mockImplementation(() => new Promise((_, r) => { reject = r; }));
        await render();
        expect(text()).toContain('交易額度查詢中…');
        expect(allByTestId('limits-today')).toHaveLength(0);
        await act(async () => { reject(new Error('limits down')); });
        expect(text()).toContain('交易額度查詢失敗');
        expect(text()).toContain('limits down');
        expect(allByTestId('limits-today')).toHaveLength(0);
    });

    it('masks amounts when 遮蔽金額 is on', async () => {
        m.privMoney = true;
        m.fetchTradingLimits.mockResolvedValue(sinopacLimits);
        await render();
        expect(textOf(byTestId('limits-today-value'))).toBe('•••••');
        expect(textOf(byTestId('limits-today-sub'))).toBe('已用 ••••• · 總額度 •••••');
    });

    it('futures-only selection explains that futures have no daily trading limit and sends no query', async () => {
        m.accounts = { accounts: [fut], selectedStock: null, selectedFutures: fut, loaded: true, loadError: false };
        await render();
        expect(textOf(byTestId('limits-no-stock'))).toContain('期貨／選擇權帳戶沒有每日交易額度');
        expect(m.fetchTradingLimits).not.toHaveBeenCalled();
    });

    it('arriving from the positions summary scrolls to and focuses the card once', async () => {
        const el = { scrollIntoView: vi.fn(), focus: vi.fn() };
        vi.stubGlobal('document', {
            getElementById: (id: string) => (id === TODAY_LIMITS_ID ? el : null),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            visibilityState: 'visible',
        });
        openTodayLimits();
        await render();
        expect(el.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
        expect(el.focus).toHaveBeenCalledTimes(1);
        await act(async () => view!.unmount());
        await render();
        expect(el.focus).toHaveBeenCalledTimes(1);
    });

    it('with the shell ScrollRestorer after the page and a remembered account scroll, the card wins (scroll lands on the card)', async () => {
        // 殼層：main 是唯一捲動容器；帳戶頁先前捲到 1,500px，之後切到持倉頁
        const main = { scrollTop: 0 };
        const memory = createScrollMemory();
        memory.restore('account', main);
        expect(memory.record('account', 1500)).toBe(true);
        memory.restore('positions', main);
        const CARD_TOP = 120;
        const el = { scrollIntoView: vi.fn(() => { main.scrollTop = CARD_TOP; }), focus: vi.fn(() => { order.push('focus'); }) };
        const order: string[] = [];
        const restore = memory.restore.bind(memory);
        memory.restore = (key, target) => { order.push(`restore:${key}`); restore(key, target); };
        vi.stubGlobal('document', {
            getElementById: (id: string) => (id === TODAY_LIMITS_ID ? el : null),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            visibilityState: 'visible',
        });
        openTodayLimits();
        // 同殼層順序：RoutePage 之後才是 ScrollRestorer（layout effect 依序執行）；StrictMode 會重跑 effect
        await act(async () => {
            view = create(createElement(StrictMode, null,
                createElement(AccountPage),
                createElement(ScrollRestorer, { routeKey: 'account', memory, getTarget: () => main })));
        });
        expect(order[0]).toBe('restore:account');
        expect(main.scrollTop).toBe(CARD_TOP);
        expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(el.focus).toHaveBeenCalledTimes(1);
        expect(el.focus).toHaveBeenCalledWith({ preventScroll: true });
    });
});

describe('AccountPage fill history (成交明細)', () => {
    const NOW = Date.UTC(2026, 10, 9, 2, 0, 0); // 2026-11-09 10:00 台北
    let t = 0;
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        t = NOW;
        resetOnDemandForTest(() => t);
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    const esunOnly = () => {
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
    };
    async function pickIn(groupId: string, label: string) {
        const b = byTestId(groupId).findAll(n => n.type === 'button').find(n => textOf(n) === label)!;
        await act(async () => { b.props.onClick(); });
    }
    async function setFillsDate(id: 'fills-begin' | 'fills-end', value: string) {
        await act(async () => { byTestId(id).props.onChange({ target: { value } }); });
    }
    function esunFill(i: number, p: Record<string, unknown> = {}) {
        return {
            code: '', name: '', buySell: '', action: null, tradeType: '', tradeTypeLabel: '', marketCode: '', market: null,
            orderNo: `A${String(1000 + i)}`, tradeDate: '2026-11-09', tradeTime: `09:${String(i % 60).padStart(2, '0')}:00`, settleDate: '',
            price: 600, shares: 1000, priceQty: 600000, fee: 855, shortFee: null, tax: 0, capitalGainsTax: null, netAmount: -600855,
            realizedPnl: null, realizedPnlPct: null, userDef: '', ...p,
        };
    }
    function esunRow(p: Record<string, unknown>) {
        return {
            rowId: 1, code: '2330', name: '台積電', buySell: 'B', action: 'Buy', tradeType: '0', tradeTypeLabel: '現股', cond: 'Cash', marketCode: 'H', market: 'TSE',
            tradeDate: '2026-11-09', settleDate: '2026-11-11', profitLossDate: '20261109', shares: 1000, avgPrice: 600, priceQty: 600000,
            cost: null, income: null, realizedPnl: null, realizedPnlPct: null, realized: false, fills: [esunFill(1)], ...p,
        };
    }
    const twoRows = () => [
        esunRow({}),
        esunRow({
            rowId: 2, code: '2884', name: '玉山金', buySell: 'S', action: 'Sell', tradeDate: '2026-11-06', realized: true, realizedPnl: 1000,
            fills: [esunFill(2, { tradeDate: '2026-11-06', price: 26, shares: 1000, priceQty: 26000, fee: 37, tax: 78, netAmount: 25885, realizedPnl: 1000 })],
        }),
    ];

    it('mounts below the realized P&L card and only reads when opened', async () => {
        esunOnly();
        await render();
        const order = testIdOrder();
        expect(order.indexOf('account-fills')).toBeGreaterThan(order.indexOf('account-pnl'));
        expect(order.indexOf('account-fills')).toBeLessThan(order.indexOf('account-esun-overview'));
        expect(m.fetchTransactions).not.toHaveBeenCalled();
    });

    it('E.SUN: opening reads once, then the cooldown blocks 查詢 and re-open', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue(twoRows());
        await render();
        await click('account-fills-toggle');
        expect(m.fetchTransactions).toHaveBeenCalledTimes(1);
        expect(m.fetchTransactions).toHaveBeenCalledWith(esunStock, '2026-11-09', '2026-11-09');
        expect(byTestId('fills-query').props.disabled).toBe(true);
        expect(textOf(byTestId('fills-query'))).toBe('查詢（30 秒）');
        await click('fills-query');
        await click('account-fills-toggle');
        await click('account-fills-toggle');
        expect(m.fetchTransactions).toHaveBeenCalledTimes(1);
        // 總計：買進、賣出、手續費、交易稅、淨收付、已實現損益（玉山才有）
        const totals = textOf(byTestId('fills-totals'));
        expect(totals).toContain('（2 筆）');
        expect(totals).toContain('−$574,970'); // −600,855 + 25,885
        expect(totals).toContain('$600,000（1,000 股）');
        expect(totals).toContain('$26,000（1,000 股）');
        expect(totals).toContain('$892'); // 手續費 855 + 37
        expect(totals).toContain('$78');
        expect(totals).toContain('已實現損益');
        expect(totals).toContain('+$1,000');
        expect(totals).not.toContain('（估）');
        expect(allByTestId('fills-sinopac-note')).toHaveLength(0);
        // 明細：日期新的在前、名稱為主、買／賣徽章與交易類別、書號
        const rows = allByTestId('fills-row').map(textOf);
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain('台積電');
        expect(rows[0]).toContain('買');
        expect(rows[0]).toContain('現股');
        expect(rows[0]).toContain('600 × 1,000 股');
        expect(rows[0]).toContain('書號 A1001');
        expect(rows[1]).toContain('玉山金');
        expect(rows[1]).toContain('+$25,885');
        t = NOW + 30_000;
        await rerender();
        expect(byTestId('fills-query').props.disabled).toBe(false);
        await click('fills-query');
        expect(m.fetchTransactions).toHaveBeenCalledTimes(2);
    });

    it('展開時只在冷卻倒數期間每秒重繪（1 秒計時器只在倒數中存在）', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue(twoRows());
        const active = new Map<unknown, number>();
        const realSet = globalThis.setInterval;
        const realClear = globalThis.clearInterval;
        vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
            const id = realSet(fn, ms);
            active.set(id, ms ?? 0);
            return id;
        }) as typeof setInterval);
        vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id?: Parameters<typeof clearInterval>[0]) => {
            active.delete(id);
            realClear(id);
        }) as typeof clearInterval);
        const perSecond = () => [...active.values()].filter(ms => ms === 1_000).length;
        await render();
        const base = perSecond(); // 其他卡片（例如玉山重新連線）自己的每秒計時器
        await click('account-fills-toggle'); // 展開即讀取一次 → 冷卻 30 秒
        expect(textOf(byTestId('fills-query'))).toBe('查詢（30 秒）');
        expect(perSecond() - base).toBe(1);
        t = NOW + 30_000;
        await rerender();
        expect(byTestId('fills-query').props.disabled).toBe(false);
        // 修正前：展開期間一律每秒重繪（+1）；修正後冷卻結束即停止
        expect(perSecond() - base).toBe(0);
    });

    it('E.SUN: switches between 明細／依股票／依日期', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue(twoRows());
        await render();
        await click('account-fills-toggle');
        expect(allByTestId('fills-row')).toHaveLength(2);
        await pickIn('fills-view', '依股票');
        expect(allByTestId('fills-row')).toHaveLength(0);
        const stocks = allByTestId('fills-stock-row').map(textOf);
        expect(stocks).toHaveLength(2);
        expect(stocks[0]).toContain('台積電'); // |−600,855| > |25,885|
        expect(stocks[1]).toContain('玉山金');
        expect(stocks[1]).toContain('已實現損益 +$1,000');
        await pickIn('fills-view', '依日期');
        const dates = allByTestId('fills-date-row').map(textOf);
        expect(dates.map(d => d.slice(0, 10))).toEqual(['2026-11-09', '2026-11-06']);
        expect(allByTestId('fills-totals')).toHaveLength(1);
    });

    it('E.SUN: uses the signed pay_n (short-sale margin is a debit); credit rows without pay_n show — and a count note', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue([
            // 融券賣出：繳保證金（pay_n 負數）→ 扣款（原本會被顯示成收款）
            esunRow({ code: '2317', name: '鴻海', buySell: 'S', action: 'Sell', tradeType: '4', tradeTypeLabel: '融券', cond: 'ShortSelling',
                fills: [esunFill(1, { price: 200, shares: 1000, priceQty: 200000, fee: 285, tax: 600, shortFee: 160, netAmount: -180000 })] }),
            // 融資買進、缺 pay_n → 自備款無從推算，顯示「—」、不計入合計
            esunRow({ rowId: 2, code: '2454', name: '聯發科', tradeType: '3', tradeTypeLabel: '融資', cond: 'MarginTrading',
                fills: [esunFill(2, { price: 1400, shares: 1000, priceQty: 1400000, fee: 1995, netAmount: null })] }),
        ]);
        await render();
        await click('account-fills-toggle');
        const rows = allByTestId('fills-row').map(textOf);
        expect(rows.find(r => r.includes('鴻海'))).toContain('−$180,000');
        expect(rows.find(r => r.includes('聯發科'))).toContain('—');
        expect(textOf(byTestId('fills-totals'))).toContain('淨收付（2 筆）−$180,000');
        expect(textOf(byTestId('fills-net-unknown'))).toContain('1 筆信用交易沒有交割金額資料');
    });

    it('E.SUN: shows 100 rows at a time with 再顯示 100 筆', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue([esunRow({ fills: Array.from({ length: 230 }, (_, i) => esunFill(i)) })]);
        await render();
        await click('account-fills-toggle');
        expect(allByTestId('fills-row')).toHaveLength(100);
        expect(textOf(byTestId('fills-more'))).toBe('再顯示 100 筆');
        await click('fills-more');
        expect(allByTestId('fills-row')).toHaveLength(200);
        expect(textOf(byTestId('fills-more'))).toBe('再顯示 30 筆');
        await click('fills-more');
        expect(allByTestId('fills-row')).toHaveLength(230);
        expect(allByTestId('fills-more')).toHaveLength(0);
    });

    it('E.SUN: shares the 4-per-minute window with the realized P&L card', async () => {
        esunOnly();
        await render();
        await click('account-pnl-toggle'); // 1：已實現損益（今日）
        await click('account-fills-toggle'); // 2：成交明細（今日）
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(1);
        expect(m.fetchTransactions).toHaveBeenCalledTimes(1);
        await pickIn('fills-period', '自訂');
        for (const [i, begin] of ['2026-10-12', '2026-10-13'].entries()) {
            t = NOW + (i + 1) * 10_000; // 3、4：成交明細兩個不同區間
            await setFillsDate('fills-begin', begin);
            await click('fills-query');
        }
        expect(m.fetchTransactions).toHaveBeenCalledTimes(3);
        expect(m.fetchTransactions).toHaveBeenLastCalledWith(esunStock, '2026-10-13', '2026-11-09');
        // 第 5 次：兩張卡都被擋（視窗最舊一次在 t+0）
        await setFillsDate('fills-begin', '2026-10-14');
        expect(byTestId('fills-query').props.disabled).toBe(true);
        expect(textOf(byTestId('fills-query'))).toBe('查詢（40 秒）');
        await click('fills-query');
        await pickPeriod('自訂');
        await setDate('pnl-begin', '2026-10-20');
        expect(byTestId('pnl-query').props.disabled).toBe(true);
        await click('pnl-query');
        expect(m.fetchTransactions).toHaveBeenCalledTimes(3);
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(1);
        t = NOW + 60_000;
        await rerender();
        expect(byTestId('fills-query').props.disabled).toBe(false);
        await click('fills-query');
        expect(m.fetchTransactions).toHaveBeenCalledTimes(4);
        // t+0 的兩次滑出、成交明細占 1 次 → 視窗內 3 次：已實現損益還能查 1 次（實際由 useNow 每秒重繪；這裡手動重繪）
        await rerender();
        expect(byTestId('pnl-query').props.disabled).toBe(false);
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(2);
        // 視窗又滿：成交明細的下一個區間要等 t+10s 那次滑出
        await setFillsDate('fills-begin', '2026-10-15');
        expect(textOf(byTestId('fills-query'))).toBe('查詢（10 秒）');
        expect(textOf(byTestId('fills-esun-limit'))).toContain(`每分鐘最多查詢 ${PNL_ESUN_QUERIES_PER_MIN} 次`);
    });

    it('masks amounts and shares when money privacy is on', async () => {
        esunOnly();
        m.privMoney = true;
        m.fetchTransactions.mockResolvedValue(twoRows());
        await render();
        await click('account-fills-toggle');
        const totals = textOf(byTestId('fills-totals'));
        const rows = allByTestId('fills-row').map(textOf).join('|');
        for (const secret of ['600,000', '600,855', '1,000', '25,885', '26,000', '855', '574,970', '892']) {
            expect(totals).not.toContain(secret);
            expect(rows).not.toContain(secret);
        }
        expect(totals).toContain('•••••');
        expect(rows).toContain('書號 ••01');
        await pickIn('fills-view', '依股票');
        expect(allByTestId('fills-stock-row').map(textOf).join('|')).not.toMatch(/\$\d/);
        await pickIn('fills-view', '依日期');
        expect(allByTestId('fills-date-row').map(textOf).join('|')).not.toMatch(/\$\d/);
    });

    describe('SinoPac', () => {
        function sinoTrade(p: { code: string; action: 'Buy' | 'Sell'; price: number; qty: number; type?: string; account?: Record<string, string> }) {
            return {
                account: p.account ?? stock,
                contract: { code: p.code, security_type: p.type ?? 'STK', exchange: 'TSE', target_code: null },
                order: { id: `o-${p.code}`, seqno: 's', ordno: `N${p.code}`, action: p.action, price: p.price, quantity: p.qty, order_type: 'ROD', price_type: 'LMT', order_lot: 'Common' },
                status: {
                    id: 'x', status: 'Filled', status_code: '', msg: '', order_quantity: p.qty, deal_quantity: p.qty, cancel_quantity: 0, modified_price: 0, order_ts: NOW / 1000 - 7200,
                    deals: [{ seq: '1', price: p.price, quantity: p.qty, ts: NOW / 1000 - 3600 }],
                },
            };
        }
        beforeEach(() => {
            m.trading = {
                ...m.trading,
                trades: [
                    sinoTrade({ code: '2330', action: 'Sell', price: 600, qty: 1 }),
                    sinoTrade({ code: 'TXFL6', action: 'Buy', price: 23000, qty: 1, type: 'FUT', account: fut }),
                    sinoTrade({ code: '2317', action: 'Buy', price: 150, qty: 1, account: { ...stock, account_id: '9999999' } }),
                ],
            };
        });

        it('shows today\'s stock fills of the selected account (estimated) without any request', async () => {
            await render();
            await click('account-fills-toggle');
            expect(m.fetchTransactions).not.toHaveBeenCalled();
            expect(textOf(byTestId('fills-sinopac-note'))).toBe('永豐不提供歷史成交查詢，只顯示今日成交（來自委託回報；手續費與交易稅為估算）。');
            expect(allByTestId('fills-query')).toHaveLength(0);
            const rows = allByTestId('fills-row').map(textOf);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toContain('2330');
            expect(rows[0]).toContain('09:00:00');
            const totals = textOf(byTestId('fills-totals'));
            expect(totals).toContain('手續費（估）');
            expect(totals).toContain('交易稅（估）');
            expect(totals).toContain('$855');
            expect(totals).toContain('$1,800');
            expect(totals).toContain('+$597,345');
            expect(totals).not.toContain('已實現損益');
            expect(text()).toContain('期貨成交請看委託頁');
        });

        it('a past range shows only the note and sends nothing', async () => {
            await render();
            await click('account-fills-toggle');
            await pickIn('fills-period', '自訂');
            await setFillsDate('fills-end', '2026-11-08');
            expect(allByTestId('fills-row')).toHaveLength(0);
            expect(allByTestId('fills-totals')).toHaveLength(0);
            expect(allByTestId('fills-sinopac-note')).toHaveLength(1);
            expect(allByTestId('fills-empty')).toHaveLength(1);
            await setFillsDate('fills-end', '2026-11-09');
            expect(allByTestId('fills-row')).toHaveLength(1);
            expect(m.fetchTransactions).not.toHaveBeenCalled();
        });

        it('without a selected stock account shows a hint', async () => {
            m.accounts = { accounts: [fut], selectedStock: null, selectedFutures: fut, loaded: true, loadError: false };
            await render();
            await click('account-fills-toggle');
            expect(textOf(byTestId('account-fills'))).toContain('尚未選擇證券帳戶。');
        });
    });

    it('S1: every control in the card sends, amends or cancels no order', async () => {
        esunOnly();
        m.fetchTransactions.mockResolvedValue([esunRow({ fills: Array.from({ length: 120 }, (_, i) => esunFill(i)) })]);
        await render();
        await click('account-fills-toggle');
        for (const view of ['明細', '依股票', '依日期', '明細']) {
            await pickIn('fills-view', view);
            const buttons = () => byTestId('account-fills').findAll(n => n.type === 'button');
            const count = buttons().length;
            for (let i = 0; i < count; i++) {
                const b = buttons()[i];
                if (!b || b.props.disabled || b.props['data-testid'] === 'account-fills-toggle') continue;
                await act(async () => b.props.onClick?.());
            }
        }
        for (const f of [...Object.values(m.send), ...Object.values(m.esunSend)]) expect(f).not.toHaveBeenCalled();
        expect(m.fetchTransactions).toHaveBeenCalled();
    });
});

describe('AccountPage realized P&L：永豐沖銷明細（tw-pnl-detail，延遲載入）', () => {
    const close = {
        market: 'S', date: '2026-11-18', code: '2330', quantity: 1000, price: 100, cost: 100020, fee: 20, tax: 0, interest: 0, ex_dividend_amt: 0,
        shortselling_fee: 0, rep_margintrading_amt: 0, rep_collateral: 0, rep_margin: 0, cond: 'Cash', trade_type: 'Common', dseq: 'X1',
    };
    beforeEach(() => {
        m.fetchTwProfitDetail.mockReset().mockResolvedValue([close]);
    });
    const rowByCode = (code: string) => allByTestId('pnl-row').find(r => textOf(r).includes(code))!;
    const twToggle = (code: string) => rowByCode(code).findAll(n => n.props['data-testid'] === 'pnl-tw-detail-toggle' && typeof n.type === 'string');
    async function settle() {
        for (let i = 0; i < 50 && allByTestId('pnl-tw-detail').length === 0; i++) {
            await act(async () => { await new Promise(r => setTimeout(r, 10)); });
        }
        await act(async () => { await Promise.resolve(); });
    }

    it('永豐股票與期貨列有入口；展開才查（參數為帳戶、市場與手機的列），收合不查', async () => {
        await render();
        await click('account-pnl-toggle');
        expect(twToggle('2330')).toHaveLength(1);
        expect(twToggle('2317')).toHaveLength(1);
        expect(twToggle('TXFL6')).toHaveLength(1);
        expect(m.fetchTwProfitDetail).not.toHaveBeenCalled();

        await act(async () => { twToggle('2330')[0]!.props.onClick(); });
        await settle();
        expect(twToggle('2330')[0]!.props['aria-expanded']).toBe(true);
        expect(m.fetchTwProfitDetail).toHaveBeenCalledTimes(1);
        const [account, market, row] = m.fetchTwProfitDetail.mock.calls[0]!;
        expect(account).toBe(stock);
        expect(market).toBe('S');
        // 手機的列原樣（數量為張、日期 YYYYMMDD），只去掉手機附加的 market／accountKey
        expect(row).toEqual(stockPnl(1, '2330', 300));
        expect(textOf(byTestId('pnl-tw-detail'))).toContain('1張');
        expect(byTestId('pnl-tw-detail').findAll(n => n.type === 'button')).toHaveLength(0);

        await act(async () => { twToggle('2330')[0]!.props.onClick(); });
        expect(allByTestId('pnl-tw-detail')).toHaveLength(0);
        expect(m.fetchTwProfitDetail).toHaveBeenCalledTimes(1);

        await act(async () => { twToggle('TXFL6')[0]!.props.onClick(); });
        await settle();
        expect(m.fetchTwProfitDetail).toHaveBeenCalledTimes(2);
        expect(m.fetchTwProfitDetail.mock.calls[1]!.slice(0, 2)).toEqual([fut, 'F']);
        expect(m.fetchTwProfitDetail.mock.calls[1]![2]).toEqual({ id: 1, code: 'TXFL6', quantity: 1, pnl: 2000, date: twDate(0), direction: 'Buy', entry_price: 1, cover_price: 2, fee: 0, tax: 0 });
        // S1：沒有任何送單／改單／刪單
        Object.values(m.send).forEach(f => expect(f).not.toHaveBeenCalled());
    });

    it('玉山列沒有沖銷明細入口（維持交易成本明細）', async () => {
        m.accounts = { accounts: [esunStock], selectedStock: esunStock, selectedFutures: null, loaded: true, loadError: false };
        m.fetchProfitLoss.mockResolvedValue([stockPnl(1, '2330', 98000)]);
        m.fetchProfitLossSummary.mockResolvedValue(pnlSum(98000, 1));
        await render();
        await click('account-pnl-toggle');
        expect(allByTestId('pnl-row')).toHaveLength(1);
        expect(allByTestId('pnl-tw-detail-toggle')).toHaveLength(0);
        expect(allByTestId('pnl-esun-detail-toggle')).toHaveLength(1);
    });

    it('損益重新查詢（版本改變）後已展開的沖銷明細收合、不自動重查', async () => {
        let t = Date.now();
        resetOnDemandForTest(() => t);
        await render();
        await click('account-pnl-toggle');
        await act(async () => { twToggle('2330')[0]!.props.onClick(); });
        await settle();
        expect(m.fetchTwProfitDetail).toHaveBeenCalledTimes(1);
        t += 60_000; // 過了冷卻
        await rerender();
        await click('pnl-query');
        expect(m.fetchProfitLoss).toHaveBeenCalledTimes(4);
        expect(twToggle('2330')[0]!.props['aria-expanded']).toBe(false);
        expect(allByTestId('pnl-tw-detail')).toHaveLength(0);
        expect(m.fetchTwProfitDetail).toHaveBeenCalledTimes(1);
        resetOnDemandForTest();
    });
});

// 永豐交易額度的服務時段（正式環境 08:30–15:00）與帳務查詢的暫時性錯誤：中性說明（role=status、不是 styles.warning），
// 未分類的錯誤維持警示（role=alert）；模擬環境與玉山帳戶不分類。時間以 Date.UTC 建立（台北 = UTC+8），只假造 Date。
describe('AccountPage 永豐服務時段與暫時性錯誤', () => {
    const tw = (day: number, h: number, min = 0) => Date.UTC(2026, 10, day, h - 8, min); // 2026-11-27 週五
    const LIMITS = {
        trading_limit: 1_000_000, trading_used: 200_000, trading_available: 800_000,
        margin_limit: 500_000, margin_used: 0, margin_available: 500_000, short_limit: 0, short_used: 0, short_available: 0,
    };
    const T503 = '503 Service Unavailable';
    const AS400 = '500 Query error: QCredit:Query fail{no AS400Query Connection (RouteID=M|N, WebID=094, MachineID=H05)}';
    const setNow = (ms: number) => vi.setSystemTime(ms);
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        m.info = { version: '1.7.10', simulation: false };
    });
    afterEach(() => { vi.useRealTimers(); });

    it('正式環境時段外：不查額度、中性說明、重新整理停用，沒有錯誤或「模擬環境」說明', async () => {
        setNow(tw(27, 16));
        m.fetchTradingLimits.mockResolvedValue(LIMITS);
        await render();
        expect(m.fetchTradingLimits).not.toHaveBeenCalled();
        const notice = byTestId('limits-notice');
        expect(textOf(notice)).toBe('非交易時段無交易額度資料（交易日 08:30–15:00 提供）');
        expect(notice.props.role).toBe('status');
        expect(notice.props['data-notice']).toBe('closed');
        expect(allByTestId('limits-empty')).toHaveLength(0);
        expect(allByTestId('limits-today')).toHaveLength(0);
        expect(text()).not.toContain('查詢失敗');
        expect(byTestId('limits-refresh').props.disabled).toBe(true);
        await click('limits-refresh');
        expect(m.fetchTradingLimits).not.toHaveBeenCalled();
    });

    it('時段內照常查；收盤後重新進頁面：列出今天的上一份並標示非即時（主值不當成今日剩餘）', async () => {
        setNow(tw(27, 14, 59));
        m.fetchTradingLimits.mockResolvedValue(LIMITS);
        await render();
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        expect(textOf(byTestId('limits-today-value'))).toBe('$800,000');
        expect(allByTestId('limits-notice')).toHaveLength(0);
        await act(async () => view!.unmount());
        setNow(tw(27, 15, 1));
        await render();
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        expect(allByTestId('limits-today')).toHaveLength(0);
        expect(textOf(byTestId('limits-values'))).toContain('$800,000 / $1,000,000');
        expect(textOf(byTestId('limits-notice'))).toMatch(/^非交易時段無交易額度資料（交易日 08:30–15:00 提供） 以下為 14:59(:00)? 的資料，非即時。$/);
        // 隔日（仍在時段外）：前一天的額度已重設，不再列出
        await act(async () => view!.unmount());
        setNow(tw(28, 9));
        await render();
        expect(allByTestId('limits-values')).toHaveLength(0);
        expect(textOf(byTestId('limits-notice'))).toBe('非交易時段無交易額度資料（交易日 08:30–15:00 提供）');
    });

    it('模式未知時不查也不顯示錯誤（顯示查詢中）', async () => {
        m.info = undefined;
        setNow(tw(27, 10));
        await render();
        expect(m.fetchTradingLimits).not.toHaveBeenCalled();
        expect(text()).toContain('交易額度查詢中…');
        expect(allByTestId('limits-notice')).toHaveLength(0);
        expect(text()).not.toContain('查詢失敗');
    });

    it('模擬環境時段外照常查', async () => {
        m.info = { version: '1.7.10', simulation: true };
        setNow(tw(28, 23));
        await render();
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        expect(allByTestId('limits-notice')).toHaveLength(0);
    });

    it('玉山帳戶在正式環境時段外照常查，沒有時段說明', async () => {
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        setNow(tw(27, 20));
        await render();
        expect(m.fetchTradingLimits).toHaveBeenCalledTimes(1);
        expect(allByTestId('limits-notice')).toHaveLength(0);
    });

    it('券商回時段錯誤／AS400 未連線：中性說明（附原始訊息）；其他錯誤仍是警示', async () => {
        setNow(tw(27, 10));
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('500 Query error: QCredit:Query fail{StartTime=83000, EndTime=150000}'));
        await render();
        expect(byTestId('limits-notice').props['data-notice']).toBe('closed');
        expect(textOf(byTestId('limits-notice'))).toContain('券商回應：500 Query error');
        expect(text()).not.toContain('交易額度查詢失敗');

        setNow(tw(27, 10) + TRADING_LIMITS_MIN_REFRESH_MS);
        m.fetchTradingLimits.mockRejectedValueOnce(new Error(AS400));
        await click('limits-refresh');
        expect(textOf(byTestId('limits-notice'))).toBe(`券商額度服務目前未開放（券商回應：${AS400}）`);
        expect(byTestId('limits-notice').props.title).toBe(AS400);
        expect(text()).not.toContain('交易額度查詢失敗');

        setNow(tw(27, 10) + TRADING_LIMITS_MIN_REFRESH_MS * 2);
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('limits down'));
        await click('limits-refresh');
        expect(allByTestId('limits-notice')).toHaveLength(0);
        expect(text()).toContain('交易額度查詢失敗');
        expect(text()).toContain('limits down');
    });

    it('交割：503 是中性說明（附原始訊息），未分類的錯誤是警示', async () => {
        m.fetchSettlements.mockReset().mockRejectedValue(new Error(T503));
        await render();
        const hint = byTestId('settle-error');
        expect(hint.props.role).toBe('status');
        expect(hint.props['data-hint']).toBe('temporary');
        expect(textOf(hint)).toBe(`券商交割暫時查不到資料，稍後再試（券商回應：${T503}）`);
        await act(async () => view!.unmount());
        resetAccountPageCacheForTest();
        m.fetchSettlements.mockReset().mockRejectedValue(new Error('settle down'));
        await render();
        expect(byTestId('settle-error').props.role).toBe('alert');
        expect(textOf(byTestId('settle-error'))).toBe('settle down');
    });

    it('交割：模擬環境與玉山帳戶不分類（仍是警示）', async () => {
        m.info = { version: '1.7.10', simulation: true };
        m.fetchSettlements.mockReset().mockRejectedValue(new Error(T503));
        await render();
        expect(byTestId('settle-error').props.role).toBe('alert');
        await act(async () => view!.unmount());
        resetAccountPageCacheForTest();
        m.info = { version: '1.7.10', simulation: false };
        m.accounts = { accounts: [esunStock, fut], selectedStock: esunStock, selectedFutures: fut, loaded: true, loadError: false };
        await render();
        expect(byTestId('settle-error').props.role).toBe('alert');
        expect(textOf(byTestId('settle-error'))).toBe(T503);
    });

    it('期貨保證金：lib 已分類（errorKind）是中性說明，未分類維持原樣', async () => {
        const stockFunds = (m.trading.funds as unknown[])[0];
        m.trading = { ...m.trading, funds: [
            stockFunds,
            { account: fut, error: '券商保證金暫時查不到資料，稍後再試，保留此帳戶上次資料', rawError: T503, errorKind: 'temporary', updatedAt: Date.now() },
        ] };
        await render();
        const hint = byTestId('funds-futures-hint');
        expect(hint.props.role).toBe('status');
        expect(textOf(hint)).toBe(`券商保證金暫時查不到資料，稍後再試，保留此帳戶上次資料（券商回應：${T503}）`);
        await act(async () => view!.unmount());
        m.trading = { ...m.trading, funds: [
            stockFunds,
            { account: fut, error: '保證金查詢失敗，保留此帳戶上次資料', rawError: 'boom', updatedAt: Date.now() },
        ] };
        await render();
        expect(allByTestId('funds-futures-hint')).toHaveLength(0);
        expect(text()).toContain('保證金查詢失敗，保留此帳戶上次資料');
    });

    it('已實現損益：永豐的 6044（裸 500）是中性說明；期貨的真錯誤仍是警示', async () => {
        m.fetchProfitLoss.mockImplementation(async (market: string) => {
            if (market === 'S') throw new Error('500 Internal Server Error');
            throw new Error('期貨逾時');
        });
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => {
            if (market === 'S') throw new Error('500 Internal Server Error');
            throw new Error('期貨逾時');
        });
        await render();
        await click('account-pnl-toggle');
        const hints = allByTestId('pnl-hint');
        expect(hints).toHaveLength(1); // 明細與彙總同一句只列一次
        expect(textOf(hints[0]!)).toBe('永豐證券：券商損益暫時查不到資料，稍後再試（券商回應：500 Internal Server Error）');
        expect(hints[0]!.props.role).toBe('status');
        expect(text()).toContain('永豐期貨損益明細查詢失敗：期貨逾時');
        expect(textOf(byTestId('pnl-incomplete'))).toBe('部分帳戶查詢失敗，合計只含成功的帳戶。');
    });

    it('已實現損益：只有暫時性失敗時合計說明是中性；模擬環境不分類', async () => {
        m.fetchProfitLoss.mockImplementation(async (market: string) => {
            if (market === 'S') throw new Error(T503);
            return [];
        });
        m.fetchProfitLossSummary.mockImplementation(async (market: string) => {
            if (market === 'S') throw new Error(T503);
            return pnlSum(0, 0);
        });
        await render();
        await click('account-pnl-toggle');
        expect(textOf(byTestId('pnl-incomplete'))).toBe('部分帳戶暫時查不到資料，合計只含成功的帳戶。');
        expect(byTestId('pnl-incomplete').props.role).toBe('status');
        expect(text()).not.toContain('損益明細查詢失敗');
        await act(async () => view!.unmount());
        resetAccountPageCacheForTest();
        m.info = { version: '1.7.10', simulation: true };
        await render();
        await click('account-pnl-toggle');
        expect(allByTestId('pnl-hint')).toHaveLength(0);
        expect(text()).toContain(`永豐證券損益明細查詢失敗：${T503}`);
    });

    it('預收：AS400 未連線是中性說明（服務未開放），未分類的錯誤仍是警示', async () => {
        m.fetchStockReserveSummary.mockReset().mockRejectedValue(new Error(AS400));
        m.fetchStockReserveDetail.mockReset().mockRejectedValue(new Error(AS400));
        m.fetchEarmarkingDetail.mockReset().mockRejectedValue(new Error(AS400));
        await render();
        await click('account-reserve-toggle');
        const hint = byTestId('reserve-error');
        expect(hint.props.role).toBe('status');
        expect(hint.props['data-hint']).toBe('unavailable');
        expect(textOf(hint)).toBe(`券商預收服務目前未開放（券商回應：${AS400}）`);
        await act(async () => view!.unmount());
        resetAccountPageCacheForTest();
        m.fetchStockReserveSummary.mockReset().mockRejectedValue(new Error('reserve down'));
        await render();
        await click('account-reserve-toggle');
        expect(byTestId('reserve-error').props.role).toBe('alert');
        expect(textOf(byTestId('reserve-error'))).toBe('預收資訊查詢失敗：reserve down');
    });
});

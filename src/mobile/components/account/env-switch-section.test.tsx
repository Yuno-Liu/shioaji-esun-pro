// 帳戶 › 連線「交易環境」：永豐唯讀說明；玉山切換至模擬（按鈕確認）／正式（必須滑動）、取消不送出；
// 每個擋下條件（含面板開啟後、確認當下才出現的條件）；成功後的呼叫（同桌面）；失敗回饋；連點／並行防護；S1（不送任何委託）。
// 以 vi.mock 隔離 src/lib，不打任何真實 API。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Env = 'SIMULATION' | 'PRODUCTION';
type Profile = { available: boolean; fileName: string | null; expectedFileName: string };

const m = vi.hoisted(() => {
    const profiles = (sim = true, prod = true): Record<'SIMULATION' | 'PRODUCTION', Profile> => ({
        SIMULATION: { available: sim, fileName: sim ? 'esun-config.simulation.ini' : null, expectedFileName: 'esun-config.simulation.ini' },
        PRODUCTION: { available: prod, fileName: prod ? 'esun-config.production.ini' : null, expectedFileName: 'esun-config.production.ini' },
    });
    return {
        profiles,
        health: null as Record<string, unknown> | null,
        env: 'SIMULATION' as Env,
        known: true,
        switching: false,
        reconnecting: false,
        configProfiles: profiles(),
        info: { simulation: true } as { simulation?: boolean } | null,
        pendingConfirm: null as unknown,
        confirmListeners: new Set<() => void>(),
        serviceListeners: new Set<() => void>(),
        mutationListener: null as null | ((e: { token: string; phase: 'begin' | 'settled'; tradeId: string; base: string }) => void),
        /** 每次渲染 SlideToConfirm 時的 disabled（觀察第一次渲染，act 會把中間狀態合併） */
        slideDisabled: [] as boolean[],
        switchEnvironment: vi.fn(),
        refreshHealth: vi.fn(),
        reconnect: vi.fn(),
        notify: vi.fn(),
        invalidate: vi.fn(),
        refreshMode: vi.fn(async () => undefined),
        trading: null as unknown as { queries: Record<'orders' | 'positions', { needsReconcile: boolean; reasons: string[]; error: string | null }>; trades: { account: { broker_id: string } }[] },
        // S1：任何委託函式都不得被呼叫
        orderFns: {
            placeStockOrder: vi.fn(), placeFuturesOrder: vi.fn(), cancelOrder: vi.fn(), cancelOrders: vi.fn(),
            updateOrderPrice: vi.fn(), updateOrderQty: vi.fn(),
        },
        esunOrderFns: { placeOrder: vi.fn(), cancelOrder: vi.fn(), replacePrice: vi.fn(), replaceQty: vi.fn() },
    };
});

vi.mock('../../../lib/esun', () => ({
    isEsunAccount: (a?: { broker_id?: string } | null) => !!a?.broker_id?.startsWith('884'),
    useEsunEnvironment: () => ({
        environment: m.env, isSimulation: m.env === 'SIMULATION', environmentKnown: m.known, configProfiles: m.configProfiles,
    }),
    esunTradeService: {
        subscribe: (l: () => void) => { m.serviceListeners.add(l); return () => { m.serviceListeners.delete(l); }; },
        getBridgeHealth: () => m.health,
        getSnapshot: () => ({ environment: m.env, environmentKnown: m.known, switching: m.switching }),
        isReconnecting: () => m.reconnecting,
        isEnvironmentAvailable: (t: Env) => !!m.configProfiles[t]?.available,
        getConfigProfiles: () => m.configProfiles,
        getEnvironment: () => m.env,
        getEntryUrl: () => 'entry',
        switchEnvironment: m.switchEnvironment,
        refreshHealth: m.refreshHealth,
        reconnect: m.reconnect,
        ...m.esunOrderFns,
    },
}));
vi.mock('../../../lib/esun/stream', () => ({ ensureEsunOrderStream: () => undefined, onEsunStreamSignal: () => () => undefined }));
vi.mock('../../../lib/order-confirm', () => ({
    getPendingOrderConfirm: () => m.pendingConfirm,
    subscribeOrderConfirm: (l: () => void) => { m.confirmListeners.add(l); return () => { m.confirmListeners.delete(l); }; },
    accountConfirmLabel: () => '',
}));
vi.mock('../../../lib/trade-mutations', () => ({
    onTradeMutation: (l: typeof m.mutationListener) => { m.mutationListener = l; return () => undefined; },
}));
vi.mock('../../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../../../hooks/use-query', () => ({ invalidateAllQueries: m.invalidate }));
vi.mock('../../../lib/trading-state', () => ({
    refreshTradingStateForModeChange: m.refreshMode,
    getTradingState: () => m.trading,
    subscribeTradingState: () => () => undefined,
}));
vi.mock('../../../lib/server-info-store', () => ({ useServerInfo: () => m.info }));
vi.mock('../../../lib/shioaji', () => m.orderFns);
vi.mock('../slide-to-confirm', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../slide-to-confirm')>();
    const { createElement: h } = await import('react');
    return {
        ...actual,
        SlideToConfirm: (p: Parameters<typeof actual.SlideToConfirm>[0]) => {
            m.slideDisabled.push(!!p.disabled);
            return h(actual.SlideToConfirm, p);
        },
    };
});

import { tradingLimitsKey } from '../../hooks/use-trading-limits';
import { setBatchExit } from '../../lib/batch-exit-auth';
import { esunSwitchBlock, esunSwitchBlockText, resetEsunSwitchFailuresForTest, runEsunEnvSwitch } from '../../lib/esun-env-switch';
import { resetEsunLinkForTest } from '../../lib/esun-link';
import { resetEsunReconnectForTest } from '../../lib/esun-reconnect';
import { closeOrderAction, closeTicket, getMobileUi, openOrderAction, openTicket, resetMobileUiForTest } from '../../lib/mobile-store';
import { beginOrderDispatch, envSwitchBlocks, getEnvSwitch, resetTradingActivityForTest } from '../../lib/trading-activity';
import { BottomSheet } from '../bottom-sheet';
import { SlideToConfirm } from '../slide-to-confirm';
import { EnvSwitchSection } from './env-switch-section';

const HEALTH = { ok: true, configured: true, problems: [], environment: 'SIMULATION', account: null, loggedIn: true, loginError: null, loginLocked: false };

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer | undefined;
const find = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => find(id)[0]!;
const sheet = () => view!.root.findAll(n => n.type === BottomSheet && n.props.testId === 'env-switch-sheet')[0]!;
const slide = () => view!.root.findAll(n => n.type === SlideToConfirm && n.props.testId === 'env-switch-slide')[0];
const click = (id: string) => act(async () => { one(id).props.onClick(); });
const flush = () => act(async () => { await Promise.resolve(); });
const emitService = (change: () => void = () => undefined) => act(async () => { change(); m.serviceListeners.forEach(l => l()); });

async function mount() {
    await act(async () => { view = create(createElement(EnvSwitchSection)); });
}

function expectNoOrders() {
    for (const fn of [...Object.values(m.orderFns), ...Object.values(m.esunOrderFns)]) expect(fn).not.toHaveBeenCalled();
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetEsunLinkForTest();
    resetTradingActivityForTest();
    m.slideDisabled = [];
    resetEsunSwitchFailuresForTest();
    resetEsunReconnectForTest();
    resetMobileUiForTest();
    setBatchExit(false);
    m.health = { ...HEALTH };
    m.env = 'SIMULATION';
    m.known = true;
    m.switching = false;
    m.reconnecting = false;
    m.configProfiles = m.profiles();
    m.info = { simulation: true };
    m.pendingConfirm = null;
    m.trading = {
        queries: { orders: { needsReconcile: false, reasons: [], error: null }, positions: { needsReconcile: false, reasons: [], error: null } },
        trades: [],
    };
    m.switchEnvironment.mockReset();
    m.switchEnvironment.mockImplementation(async (t: Env) => {
        m.env = t;
        return { ok: true, environment: t, entry: 'e', bridgeUpdated: true, activeConfigFile: m.configProfiles[t].fileName };
    });
    m.refreshHealth.mockReset();
    m.refreshHealth.mockImplementation(async () => m.health);
    m.reconnect.mockReset();
    m.notify.mockReset();
    m.invalidate.mockReset();
    m.refreshMode.mockReset();
    m.refreshMode.mockImplementation(async () => undefined);
    for (const fn of [...Object.values(m.orderFns), ...Object.values(m.esunOrderFns)]) fn.mockClear();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    setBatchExit(false);
    resetTradingActivityForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('EnvSwitchSection — display', () => {
    it('SinoPac is read-only with the server-side instructions', async () => {
        await mount();
        expect(text(one('env-sinopac'))).toBe('模擬環境');
        const note = text(one('env-sinopac-note'));
        expect(note).toContain('SJ_PRODUCTION');
        expect(note).toContain('docker compose up -d');
        expect(note).toContain('不能切換');
        m.info = { simulation: false };
        await act(async () => { view!.update(createElement(EnvSwitchSection)); });
        expect(text(one('env-sinopac'))).toBe('正式環境');
    });

    it('shows the current E.SUN environment; the current option is disabled and marked', async () => {
        await mount();
        expect(text(one('env-esun'))).toBe('模擬環境');
        expect(one('env-option-simulation').props.disabled).toBe(true);
        expect(one('env-option-simulation').props['aria-pressed']).toBe(true);
        expect(text(one('env-option-simulation'))).toContain('目前使用中');
        expect(one('env-option-production').props.disabled).toBe(false);
        expect(text(one('env-option-production'))).toContain('esun-config.production.ini');
    });

    it('a missing profile disables its option and says why', async () => {
        m.configProfiles = m.profiles(true, false);
        await mount();
        expect(one('env-option-production').props.disabled).toBe(true);
        expect(text(one('env-option-production'))).toContain('未提供 esun-config.production.ini（不可選）');
    });
});

describe('EnvSwitchSection — to SIMULATION (button confirm)', () => {
    beforeEach(() => { m.env = 'PRODUCTION'; });

    it('confirm switches, then refreshes like the desktop and closes', async () => {
        await mount();
        await click('env-option-simulation');
        expect(sheet().props.open).toBe(true);
        expect(m.refreshHealth).toHaveBeenCalled();
        expect(slide()).toBeUndefined(); // 模擬：按鈕確認，不用滑動
        expect(one('env-switch-confirm').props.disabled).toBe(false);
        await click('env-switch-confirm');
        expect(m.switchEnvironment).toHaveBeenCalledExactlyOnceWith('SIMULATION');
        expect(m.invalidate).toHaveBeenCalledTimes(1);
        expect(m.refreshMode).toHaveBeenCalledTimes(1);
        expect(m.notify).toHaveBeenCalledWith({ kind: 'ok', title: '環境切換', body: '已切換玉山證券至模擬環境（esun-config.simulation.ini）' });
        expect(sheet().props.open).toBe(false);
        expectNoOrders();
    });

    it('cancel sends nothing', async () => {
        await mount();
        await click('env-option-simulation');
        await click('env-switch-cancel');
        expect(sheet().props.open).toBe(false);
        expect(m.switchEnvironment).not.toHaveBeenCalled();
        expect(m.invalidate).not.toHaveBeenCalled();
    });
});

describe('EnvSwitchSection — to PRODUCTION (slide required)', () => {
    it('shows the real-money warning; only the slide confirms; cancel does nothing', async () => {
        await mount();
        await click('env-option-production');
        expect(sheet().props.open).toBe(true);
        expect(text(one('env-switch-warning'))).toContain('正式環境的委託是真實下單，會動用真實資金與庫存');
        expect(find('env-switch-confirm')).toHaveLength(0); // 沒有按鈕可以直接切換
        expect(slide()!.props.disabled).toBe(false);
        expect(slide()!.props.tone).toBe('danger');
        await click('env-switch-cancel');
        expect(sheet().props.open).toBe(false);
        expect(m.switchEnvironment).not.toHaveBeenCalled();
    });

    it('slide switches to PRODUCTION', async () => {
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(m.switchEnvironment).toHaveBeenCalledExactlyOnceWith('PRODUCTION');
        expect(m.invalidate).toHaveBeenCalledTimes(1);
        expect(m.refreshMode).toHaveBeenCalledTimes(1);
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ok', body: '已切換玉山證券至正式環境（esun-config.production.ini）' }));
        expect(sheet().props.open).toBe(false);
        expectNoOrders();
    });

    it('not dismissible while switching; double slide / concurrent calls switch once', async () => {
        let resolve!: (v: unknown) => void;
        m.switchEnvironment.mockReturnValue(new Promise(r => { resolve = r; }));
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); slide()!.props.onConfirm(); });
        expect(sheet().props.dismissible).toBe(false);
        expect(one('env-switch-cancel').props.disabled).toBe(true);
        expect(find('env-switch-running')).toHaveLength(1);
        expect(slide()!.props.disabled).toBe(true);
        // 其他入口同時呼叫也不會送第二次
        expect(await runEsunEnvSwitch('PRODUCTION', 'ok')).toBeNull();
        expect(m.switchEnvironment).toHaveBeenCalledTimes(1);
        await act(async () => { resolve({ ok: true, environment: 'PRODUCTION', entry: 'e', bridgeUpdated: true }); });
        expect(sheet().props.open).toBe(false);
        expect(m.switchEnvironment).toHaveBeenCalledTimes(1);
    });

    it('failure: notifies with the bridge error, keeps the sheet open, no refresh', async () => {
        m.switchEnvironment.mockResolvedValue({ ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: '登入失敗（LOGIN_FAILED）' });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(m.notify).toHaveBeenCalledWith({ kind: 'err', title: '環境切換失敗', body: '登入失敗（LOGIN_FAILED）' });
        expect(text(one('env-switch-error'))).toContain('登入失敗');
        expect(sheet().props.open).toBe(true);
        expect(sheet().props.dismissible).toBe(true);
        expect(m.invalidate).not.toHaveBeenCalled();
        expect(m.refreshMode).not.toHaveBeenCalled();
        expectNoOrders();
    });

    it('a thrown error is not a definite failure: health is re-read before reporting', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        m.switchEnvironment.mockRejectedValue(new Error('network down'));
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(getEnvSwitch()).toEqual({ target: 'PRODUCTION', phase: 'checking' });
        expect(m.notify).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(m.notify).toHaveBeenCalledWith({ kind: 'err', title: '環境切換失敗', body: 'network down（已由 bridge 狀態確認仍為原環境）' });
        expect(text(one('env-switch-error'))).toContain('network down');
        expect(getEnvSwitch()).toBeNull();
    });
});

describe('EnvSwitchSection — blocking conditions', () => {
    // 每個條件：選項列（或面板）停用並顯示原因
    const cases: [string, () => void, string][] = [
        ['bridge not connected', () => { m.health = null; }, 'bridge 未連線或已停止'],
        ['bridge unhealthy', () => { m.health = { ...HEALTH, ok: false, problems: ['設定不完整'] }; }, '狀態異常（設定不完整）'],
        ['login locked', () => { m.health = { ...HEALTH, loginLocked: true, loginLockReason: 'LOGIN_FAILED' }; }, '熔斷鎖定中（LOGIN_FAILED）'],
        ['switch already in progress', () => { m.switching = true; }, '環境切換中'],
        ['reconnect in progress', () => { m.reconnecting = true; }, '重新連線進行中'],
        ['order ticket open', () => { openTicket({ code: '2330' }); }, '下單面板開啟中'],
        ['order action sheet open', () => { openOrderAction('T1'); }, '委託操作面板開啟中'],
        ['order confirm pending', () => { m.pendingConfirm = { code: '2330' }; }, '委託確認進行中'],
        ['batch exit running', () => { setBatchExit(true); }, '多選出清進行中'],
        ['cancel / modify in flight', () => { m.mutationListener!({ token: 'k1', phase: 'begin', tradeId: 'T1', base: '' }); }, '刪單／改單送出中'],
        ['order or close dispatch in flight (平倉)', () => { beginOrderDispatch(); }, '委託送出中（下單或平倉）'],
        ['another device is switching (health envSwitchInProgress)', () => { m.health = { ...HEALTH, envSwitchInProgress: true }; }, '另一個裝置或分頁正在切換'],
        ['E.SUN reconciliation pending (玉山 message)', () => {
            m.trading.queries.orders = { needsReconcile: true, reasons: ['snapshot-boundary'], error: '玉山 bridge 未能重讀委託，快取可能缺少部分成交／取消；請按更新確認' };
        }, '待對帳'],
        ['mutation outcome pending with E.SUN orders', () => {
            m.trading.queries.orders = { needsReconcile: true, reasons: ['mutation-outcome'], error: '刪單／改單結果待確認；請手動更新委託，不要自動重送' };
            m.trading.trades = [{ account: { broker_id: '8840-SIM' } }];
        }, '待對帳'],
    ];

    it.each(cases)('%s: the option is disabled with the reason', async (_name, apply, reason) => {
        await mount();
        await emitService(apply);
        expect(one('env-option-production').props.disabled).toBe(true);
        expect(text(one('env-switch-block'))).toContain(reason);
    });

    it.each(cases.filter(([name]) => name !== 'switch already in progress'))('%s: appearing after the sheet opened disables the confirm', async (_name, apply, reason) => {
        m.env = 'PRODUCTION';
        await mount();
        await click('env-option-simulation');
        expect(one('env-switch-confirm').props.disabled).toBe(false);
        await emitService(apply);
        expect(one('env-switch-confirm').props.disabled).toBe(true);
        expect(text(one('env-switch-reason'))).toContain(reason);
    });

    it.each(cases)('%s: re-checked at the moment of the slide (no re-render in between)', async (_name, apply) => {
        await mount();
        await click('env-option-production');
        expect(slide()!.props.disabled).toBe(false);
        const onConfirm = slide()!.props.onConfirm as () => void;
        // 同一個 tick 內條件出現並滑動：用的是條件出現前畫面上的 onConfirm（重繪之前）
        await act(async () => { apply(); onConfirm(); });
        expect(m.switchEnvironment).not.toHaveBeenCalled();
        expectNoOrders();
    });

    it('bridge stopped (stale health, fresh probe fails) blocks the sheet', async () => {
        m.refreshHealth.mockResolvedValue(null);
        await mount();
        await click('env-option-production');
        await flush();
        expect(slide()!.props.disabled).toBe(true);
        expect(slide()!.props.disabledReason).toContain('bridge 未連線或已停止');
    });

    it('known to be stopped: the last health is not shown as current and nothing can be chosen', async () => {
        await mount();
        await act(async () => { resetEsunLinkForTest({ issue: 'stopped' }); });
        expect(text(one('env-esun'))).toContain('未連線');
        expect(text(one('env-switch-section'))).not.toContain('目前使用中');
        expect(one('env-option-production').props.disabled).toBe(true);
        expect(one('env-option-simulation').props.disabled).toBe(true);
        expect(text(one('env-switch-block'))).toContain('已停止');
    });

    it('while the probe is pending the slide is disabled', async () => {
        m.refreshHealth.mockReturnValue(new Promise(() => undefined));
        await mount();
        await click('env-option-production');
        expect(slide()!.props.disabled).toBe(true);
        expect(slide()!.props.disabledReason).toContain('確認玉山 bridge 狀態');
    });

    it('a settled cancel / modify releases the block', async () => {
        await mount();
        await emitService(() => m.mutationListener!({ token: 'k1', phase: 'begin', tradeId: 'T1', base: '' }));
        expect(one('env-option-production').props.disabled).toBe(true);
        await emitService(() => m.mutationListener!({ token: 'k1', phase: 'settled', tradeId: 'T1', base: '' }));
        expect(one('env-option-production').props.disabled).toBe(false);
    });

    it('closing the ticket / action sheet releases the block', async () => {
        await mount();
        await emitService(() => openTicket({ code: '2330' }));
        expect(one('env-option-production').props.disabled).toBe(true);
        await emitService(() => { closeTicket(); openOrderAction('T1'); });
        expect(one('env-option-production').props.disabled).toBe(true);
        await emitService(closeOrderAction);
        expect(one('env-option-production').props.disabled).toBe(false);
    });
});

describe('S1 and environment-keyed caches', () => {
    it('switching back and forth sends no order of any kind', async () => {
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        await act(async () => { view!.update(createElement(EnvSwitchSection)); });
        await click('env-option-simulation');
        await click('env-switch-confirm');
        expect(m.switchEnvironment.mock.calls).toEqual([['PRODUCTION'], ['SIMULATION']]);
        expectNoOrders();
    });

    it('trading-limits cache keys differ between the simulation and production E.SUN account', () => {
        expect(tradingLimitsKey({ broker_id: '8840-SIM', account_id: '1234567' })).not.toBe(tradingLimitsKey({ broker_id: '8840', account_id: '1234567' }));
    });
});

describe('EnvSwitchSection — lost response / timeout (MEDIUM-2)', () => {
    const TIMEOUT = '玉山環境切換失敗：玉山下單服務 (esun-bridge) 回應逾時（30 秒）';
    async function slideToProduction() {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        m.switchEnvironment.mockResolvedValue({ ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: TIMEOUT });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
    }

    it('keeps the E.SUN gates while checking (sheet becomes dismissible, root banner shows status); bridge did switch → reported as switched', async () => {
        await slideToProduction();
        expect(getEnvSwitch()).toEqual({ target: 'PRODUCTION', phase: 'checking' });
        // round 4：結果確認中面板可關閉（殼層橫幅顯示狀態），滑塊仍停用
        expect(sheet().props.dismissible).toBe(true);
        expect(one('env-switch-cancel').props.disabled).toBe(false);
        expect(find('env-switch-checking')).toHaveLength(1);
        expect(find('env-switch-running')).toHaveLength(0);
        expect(slide()!.props.disabled).toBe(true);
        // 只擋玉山：玉山帳戶的送單被擋，永豐照常
        expect(envSwitchBlocks({ broker_id: '8840' })).toBe(true);
        expect(envSwitchBlocks({ broker_id: '9A95' })).toBe(false);
        expect(m.notify).not.toHaveBeenCalled();
        m.health = { ...HEALTH, environment: 'PRODUCTION' }; // bridge 其實已切換
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(getEnvSwitch()).toBeNull();
        expect(m.invalidate).toHaveBeenCalledTimes(1);
        expect(m.refreshMode).toHaveBeenCalledTimes(1);
        expect(m.notify).toHaveBeenCalledTimes(1);
        expect(m.notify.mock.calls[0]![0]).toMatchObject({ kind: 'ok', title: '環境切換' });
        expect(m.notify.mock.calls[0]![0].body).toContain('已由 bridge 狀態確認');
        expect(sheet().props.open).toBe(false);
        expectNoOrders();
    });

    it('bridge stays on the old environment for the whole recheck → failed (confirmed), then the gate opens', async () => {
        await slideToProduction();
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        expect(getEnvSwitch()?.phase).toBe('checking'); // 還在確認，不提早宣告
        expect(m.notify).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        expect(getEnvSwitch()).toBeNull();
        expect(m.notify).toHaveBeenCalledWith({ kind: 'err', title: '環境切換失敗', body: `${TIMEOUT}（已由 bridge 狀態確認仍為原環境）` });
        expect(text(one('env-switch-error'))).toContain('仍為原環境');
        expect(sheet().props.dismissible).toBe(true);
        expect(m.invalidate).not.toHaveBeenCalled();
    });

    it('health never readable → unknown, tells the user to check 帳戶 › 連線', async () => {
        await slideToProduction();
        m.refreshHealth.mockResolvedValue(null);
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(getEnvSwitch()).toBeNull();
        const call = m.notify.mock.calls.at(-1)![0];
        expect(call).toMatchObject({ kind: 'err', title: '環境切換結果未知' });
        expect(call.body).toContain('帳戶 › 連線');
        expect(text(one('env-switch-error'))).toContain('無法確認');
        expect(m.invalidate).not.toHaveBeenCalled();
    });

    it('bridge 409 (mutations in flight) is a definite failure shown with the bridge text, after one health check', async () => {
        const busy = '玉山環境切換失敗：玉山委託處理中（1 筆），暫時不能切換環境；請等委託結果回來後再試';
        m.switchEnvironment.mockResolvedValue({ ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: busy });
        await mount();
        await click('env-option-production');
        const probes = m.refreshHealth.mock.calls.length;
        await act(async () => { slide()!.props.onConfirm(); });
        expect(m.refreshHealth.mock.calls.length).toBe(probes + 1);
        expect(m.notify).toHaveBeenCalledWith({ kind: 'err', title: '環境切換失敗', body: busy });
        expect(text(one('env-switch-error'))).toContain('委託處理中');
        expect(getEnvSwitch()).toBeNull();
    });
});

describe('EnvSwitchSection — LOW findings', () => {
    it('LOW-1: reopening never renders with the previous probe result', async () => {
        await mount();
        await click('env-option-production');
        await flush();
        expect(slide()!.props.disabled).toBe(false);
        await click('env-switch-cancel');
        m.refreshHealth.mockReturnValue(new Promise(() => undefined));
        m.slideDisabled = [];
        await click('env-option-production');
        expect(m.slideDisabled.length).toBeGreaterThan(0);
        expect(m.slideDisabled.every(Boolean)).toBe(true); // 第一次渲染就停用（不沿用上次的 ok）
        expect(slide()!.props.disabledReason).toContain('確認玉山 bridge 狀態');
    });

    it('LOW-2: a throw after a successful switch is not reported as 失敗', async () => {
        m.invalidate.mockImplementationOnce(() => { throw new Error('listener boom'); });
        m.refreshMode.mockImplementationOnce(() => { throw new Error('refresh boom'); });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ok', title: '環境切換' }));
        expect(m.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'err' }));
        expect(sheet().props.open).toBe(false);
        expect(m.switchEnvironment).toHaveBeenCalledTimes(1);
    });

    it('LOW-2: a throwing notify after success still closes as switched', async () => {
        m.notify.mockImplementationOnce(() => { throw new Error('toast boom'); });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(sheet().props.open).toBe(false);
        expect(find('env-switch-error')).toHaveLength(0);
    });
});

describe('EnvSwitchSection — route change during a switch (CRITICAL-1)', () => {
    it('unmounting the account page keeps the switch gate until the bridge answers', async () => {
        let resolve!: (v: unknown) => void;
        m.switchEnvironment.mockReturnValue(new Promise(r => { resolve = r; }));
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        await act(async () => view!.unmount()); // 系統返回手勢：帳戶頁卸載
        view = undefined;
        expect(getEnvSwitch()).toEqual({ target: 'PRODUCTION', phase: 'switching' });
        expect(envSwitchBlocks({ broker_id: '8840-SIM' })).toBe(true); // 玉山送單閘門仍在
        expect(envSwitchBlocks({ broker_id: '9A95' })).toBe(false); // 永豐照常
        openTicket({ code: '2330' });
        expect(getMobileUi().ticket).not.toBeNull(); // 面板可開（玉山帳戶在面板內由 ticketProblem 擋下）
        await act(async () => { resolve({ ok: true, environment: 'PRODUCTION', entry: 'e', bridgeUpdated: true }); });
        expect(getEnvSwitch()).toBeNull();
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ok', title: '環境切換' }));
        expectNoOrders();
    });
});

describe('EnvSwitchSection — round 3', () => {
    it('restarted bridge, simulation without a login: pending E.SUN results do not block going back to production, and only that', async () => {
        m.trading.queries.orders = { needsReconcile: true, reasons: ['disconnect', 'pending-report'], error: '玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認' };
        m.health = { ...HEALTH, loggedIn: false };
        expect(esunSwitchBlock('PRODUCTION', 'ok')).toBeNull();
        beginOrderDispatch(); // 送出中仍然擋
        expect(esunSwitchBlock('PRODUCTION', 'ok')).toBe('dispatch');
        resetTradingActivityForTest();
        m.health = { ...HEALTH };
        expect(esunSwitchBlock('PRODUCTION', 'ok')).toBe('reconcile'); // 模擬已登入：照舊先核對
        m.env = 'PRODUCTION';
        m.health = { ...HEALTH, environment: 'PRODUCTION', loggedIn: false };
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBe('reconcile'); // 離開正式環境：照舊先核對
    });

    it('the reconcile reason names the page whose 「更新」 clears it', async () => {
        const pending = { needsReconcile: true, reasons: ['sequence-gap'], error: '玉山回報可能有缺漏' };
        m.trading.queries.positions = pending;
        expect(esunSwitchBlockText('reconcile', 'PRODUCTION')).toContain('請先到持倉頁按「更新」');
        m.trading.queries.orders = pending;
        expect(esunSwitchBlockText('reconcile', 'PRODUCTION')).toContain('請先到委託頁與持倉頁各按「更新」');
    });

    it('SinoPac-only reconciliation does not block the E.SUN switch', async () => {
        m.trading.queries.orders = { needsReconcile: true, reasons: ['mutation-outcome'], error: '刪單／改單結果待確認；請手動更新委託，不要自動重送' };
        m.trading.trades = [{ account: { broker_id: '9A95' } }];
        await mount();
        expect(one('env-option-production').props.disabled).toBe(false);
    });

    it('2b: while health reports envSwitchInProgress the result is never "failed"; failed only once the bridge is idle on the old env', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const TIMEOUT = '玉山環境切換失敗：玉山下單服務 (esun-bridge) 回應逾時（30 秒）';
        m.switchEnvironment.mockImplementation(async () => {
            m.health = { ...HEALTH, envSwitchInProgress: true }; // 前端逾時時 bridge 仍在切換（登入中）
            return { ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: TIMEOUT };
        });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        const call = m.notify.mock.calls.at(-1)![0];
        expect(call).toMatchObject({ kind: 'err', title: '環境切換結果未知' });
        expect(getEnvSwitch()).toBeNull();
        // 同樣逾時，但 bridge 已不在切換、仍是原環境 → 失敗
        m.notify.mockReset();
        m.health = { ...HEALTH, envSwitchInProgress: false };
        m.switchEnvironment.mockResolvedValue({ ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: TIMEOUT });
        await click('env-switch-cancel');
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(m.notify.mock.calls.at(-1)![0]).toMatchObject({ kind: 'err', title: '環境切換失敗' });
    });
});

describe('EnvSwitchSection — round 4', () => {
    it('3: closing the sheet during checking keeps the gate; the result is still notified', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        m.switchEnvironment.mockResolvedValue({ ok: false, environment: 'SIMULATION', entry: 'e', bridgeUpdated: false, error: '玉山環境切換失敗：玉山下單服務 (esun-bridge) 回應逾時（30 秒）' });
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(getEnvSwitch()?.phase).toBe('checking');
        await click('env-switch-cancel');
        expect(sheet().props.open).toBe(false);
        expect(envSwitchBlocks({ broker_id: '8840' })).toBe(true); // 閘門不因關面板而放開
        m.health = { ...HEALTH, environment: 'PRODUCTION' };
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(getEnvSwitch()).toBeNull();
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ok', title: '環境切換' }));
    });

    it('4: trades with no account count as E.SUN for the pending-result reconcile block', async () => {
        m.trading.queries.orders = { needsReconcile: true, reasons: ['mutation-outcome'], error: '刪單／改單結果待確認；請手動更新委託，不要自動重送' };
        m.trading.trades = [{ account: undefined as never }];
        await mount();
        expect(one('env-option-production').props.disabled).toBe(true);
        expect(text(one('env-switch-block'))).toContain('待對帳');
    });

    it('4: only the E.SUN report-stream disconnect → still blocked, with the stream reason', async () => {
        const DOWN = '玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認';
        m.trading.queries.orders = { needsReconcile: true, reasons: ['disconnect'], error: DOWN };
        m.trading.queries.positions = { needsReconcile: true, reasons: ['disconnect'], error: DOWN };
        await mount();
        expect(one('env-option-production').props.disabled).toBe(true);
        expect(text(one('env-switch-block'))).toContain('玉山回報串流中斷，恢復連線（或按『重新檢查玉山』）後才能切換');
        // 另有其他待對帳原因：一般的待對帳說明
        m.trading.queries.orders = { needsReconcile: true, reasons: ['disconnect', 'snapshot-boundary'], error: `${DOWN}；玉山 bridge 未能重讀委託` };
        await emitService();
        expect(text(one('env-switch-block'))).toContain('待對帳');
    });
});

describe('EnvSwitchSection — 失敗原因與等候時間', () => {
    const CERT = '玉山環境切換失敗：玉山設定不完整：找不到憑證檔案：cert.p12';
    const CERT_TEXT = '模擬環境缺少憑證檔（找不到 cert.p12），沒有切換，玉山仍在正式環境。'
        + '請在電腦上把檔案放到 esun-config.simulation.ini 的 [Cert] Path 指定的位置，再試一次。';
    const fail = (error: string) => m.switchEnvironment.mockImplementation(async () => ({ ok: false, environment: m.env, entry: 'e', bridgeUpdated: false, error }));
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const failures = () => m.notify.mock.calls.filter(([n]) => n.title === '環境切換失敗');
    async function failToSimulation(error = CERT) {
        fail(error);
        await mount();
        await click('env-option-simulation');
        await click('env-switch-confirm');
    }
    /** 倒數文字的所有祖先都不是 live region */
    function expectQuiet(id: string) {
        const nodes = find(id);
        expect(nodes.length).toBeGreaterThan(0);
        for (let n: ReactTestInstance | null = nodes[0]!; n; n = n.parent) {
            expect(['status', 'alert', 'timer']).not.toContain(n.props.role);
            expect(n.props['aria-live']).toBeUndefined();
        }
    }

    beforeEach(() => {
        vi.useFakeTimers();
        m.env = 'PRODUCTION';
        m.health = { ...HEALTH, environment: 'PRODUCTION' };
    });

    it('nine quick presses send one request, one notification; the message stays and the button counts down', async () => {
        fail(CERT);
        await mount();
        await click('env-option-simulation');
        const press = one('env-switch-confirm').props.onClick as () => void; // 重繪前的舊 handler，連按都用它
        for (let i = 0; i < 9; i++) await act(async () => { press(); });
        expect(m.switchEnvironment).toHaveBeenCalledTimes(1);
        expect(m.notify.mock.calls).toEqual([[{ kind: 'err', title: '環境切換失敗', body: CERT_TEXT }]]);
        expect(text(one('env-switch-error'))).toBe(CERT_TEXT);
        expect(find('env-switch-prior')).toHaveLength(0); // 同一則說明不重複
        expect(one('env-switch-confirm').props.disabled).toBe(true);
        expect(text(one('env-switch-reason'))).toBe('剛才沒有切換成功，30 秒後可以再試。');
        expect(text(one('env-option-simulation'))).toContain('上次沒有切換成功：缺少憑證檔 cert.p12');
        expect(find('env-switch-block')).toHaveLength(0); // 只屬於這個選項
        await advance(5_000);
        expect(text(one('env-switch-reason'))).toBe('剛才沒有切換成功，25 秒後可以再試。');
        expect(text(one('env-option-cooldown'))).toContain('25 秒');
        expect(text(one('env-switch-error'))).toBe(CERT_TEXT);
        expectQuiet('env-switch-reason');
        expectQuiet('env-option-cooldown');
        expectNoOrders();
    });

    it('the waiting time ends by itself and is not prolonged by blocked presses; the next press sends again', async () => {
        await failToSimulation();
        await advance(29_000);
        expect(one('env-switch-confirm').props.disabled).toBe(true);
        expect(await runEsunEnvSwitch('SIMULATION', 'ok')).toBeNull(); // 直接呼叫也不送
        await click('env-switch-confirm');
        expect(m.switchEnvironment).toHaveBeenCalledTimes(1);
        expect(failures()).toHaveLength(1);
        await advance(1_000);
        expect(one('env-switch-confirm').props.disabled).toBe(false);
        expect(find('env-switch-reason')).toHaveLength(0);
        expect(find('env-option-cooldown')).toHaveLength(0);
        expect(one('env-option-simulation').props.disabled).toBe(false);
        await click('env-switch-confirm');
        expect(m.switchEnvironment).toHaveBeenCalledTimes(2);
        expect(failures()).toHaveLength(2);
        expect(text(one('env-switch-reason'))).toContain('30 秒');
    });

    it('closing and reopening the sheet, or leaving the page, does not get round it; later the sheet shows the remembered reason', async () => {
        await failToSimulation();
        await click('env-switch-cancel');
        expect(one('env-option-simulation').props.disabled).toBe(true);
        await click('env-option-simulation');
        expect(sheet().props.open).toBe(false);
        await act(async () => view!.unmount());
        expect(vi.getTimerCount()).toBe(0);
        await advance(10_000);
        await mount();
        expect(one('env-option-simulation').props.disabled).toBe(true);
        expect(text(one('env-option-simulation'))).toContain('20 秒後可以再試');
        await advance(20_000);
        expect(one('env-option-simulation').props.disabled).toBe(false);
        expect(vi.getTimerCount()).toBe(0); // 沒有等候時不計時
        expect(text(one('env-option-simulation'))).toContain('上次沒有切換成功：缺少憑證檔 cert.p12');
        await click('env-option-simulation');
        expect(sheet().props.open).toBe(true);
        const prior = one('env-switch-prior');
        expect(text(prior)).toBe('上次沒有切換成功：模擬環境缺少憑證檔（找不到 cert.p12）。請在電腦上把檔案放到 esun-config.simulation.ini 的 [Cert] Path 指定的位置，再試一次。');
        expect(prior.props.role).toBe('note');
        expect(find('env-switch-error')).toHaveLength(0);
        expect(one('env-switch-confirm').props.disabled).toBe(false);
        expect(failures()).toHaveLength(1);
    });

    it('a clock set back ends the waiting time for good', async () => {
        await failToSimulation();
        const failedAt = Date.now();
        vi.setSystemTime(failedAt - 60_000);
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBeNull();
        vi.setSystemTime(failedAt + 1_000);
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBeNull();
    });

    it('success clears the remembered reason and the waiting time', async () => {
        await failToSimulation();
        await advance(30_000);
        // 目前環境的狀態還沒更新（m.env 不變）：清除靠的是切換成功本身
        m.switchEnvironment.mockImplementation(async (t: Env) => ({ ok: true, environment: t, entry: 'e', bridgeUpdated: true }));
        await click('env-switch-confirm');
        expect(sheet().props.open).toBe(false);
        expect(find('env-option-missing-cert')).toHaveLength(0);
        expect(one('env-option-simulation').props.disabled).toBe(false);
    });

    it('a switch made elsewhere to that environment also clears it', async () => {
        await failToSimulation();
        expect(find('env-switch-error')).toHaveLength(1);
        await emitService(() => { m.env = 'SIMULATION'; });
        expect(find('env-switch-error')).toHaveLength(0); // 「玉山仍在正式環境」已不是事實
        expect(find('env-option-missing-cert')).toHaveLength(0);
        await emitService(() => { m.env = 'PRODUCTION'; });
        expect(find('env-switch-error')).toHaveLength(0); // 又切走時也不再出現
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBeNull();
    });

    it('switching away from that environment clears it too (the page was not open when it was reached elsewhere)', async () => {
        fail(CERT);
        await runEsunEnvSwitch('SIMULATION', 'ok');
        m.env = 'SIMULATION'; // 在別的裝置切到模擬，手機沒有開著這一頁
        m.switchEnvironment.mockImplementation(async (t: Env) => { m.env = t; return { ok: true, environment: t, entry: 'e', bridgeUpdated: true }; });
        await runEsunEnvSwitch('PRODUCTION', 'ok');
        await mount();
        expect(find('env-option-missing-cert')).toHaveLength(0);
        expect(one('env-option-simulation').props.disabled).toBe(false);
    });

    it('a failed switch to simulation does not block production', async () => {
        await failToSimulation();
        m.known = false; // 目前環境不明：兩個選項都可選
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBe('cooldown');
        expect(esunSwitchBlock('PRODUCTION', 'ok')).toBeNull();
        await emitService();
        expect(one('env-option-simulation').props.disabled).toBe(true);
        expect(one('env-option-production').props.disabled).toBe(false);
        m.switchEnvironment.mockImplementation(async (t: Env) => ({ ok: true, environment: t, entry: 'e', bridgeUpdated: true }));
        expect(await runEsunEnvSwitch('PRODUCTION', 'ok')).toEqual({ outcome: 'switched' });
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBe('cooldown'); // 另一個目標成功不清掉
    });

    it('present-state reasons come before the waiting time', async () => {
        await failToSimulation();
        m.health = { ...HEALTH, loginLocked: true };
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBe('locked');
        expect(esunSwitchBlock('SIMULATION', 'checking')).toBe('checking');
        m.health = null;
        expect(esunSwitchBlock('SIMULATION')).toBe('no-bridge');
    });

    it('production: own file name, several problems, the slide waits; its live region never carries the seconds', async () => {
        m.env = 'SIMULATION';
        m.health = { ...HEALTH };
        fail('玉山設定不完整：設定檔缺少 [Api] Key；找不到憑證檔案：prod.p12；未設定 ESUN_CERT_PASSWORD（憑證密碼）');
        await mount();
        await click('env-option-production');
        await act(async () => { slide()!.props.onConfirm(); });
        expect(text(one('env-switch-error'))).toBe('正式環境缺少憑證檔（找不到 prod.p12），沒有切換，玉山仍在模擬環境。'
            + '請在電腦上把檔案放到 esun-config.production.ini 的 [Cert] Path 指定的位置。'
            + '設定還有其他問題：設定檔缺少 [Api] Key；未設定 ESUN_CERT_PASSWORD（憑證密碼）。都處理好後再試一次。');
        expect(slide()!.props.disabled).toBe(true);
        const announced = slide()!.props.disabledReason;
        expect(announced).not.toMatch(/\d/);
        expect(text(one('env-switch-reason'))).toContain('30 秒後可以再試');
        expectQuiet('env-switch-reason');
        await advance(12_000);
        expect(slide()!.props.disabledReason).toBe(announced);
        expect(text(one('env-switch-reason'))).toContain('18 秒後可以再試');
        await advance(18_000);
        expect(slide()!.props.disabled).toBe(false);
        expect(one('env-switch-slide').props['data-done']).toBe('false'); // 可以再滑一次
        await act(async () => { slide()!.props.onConfirm(); });
        expect(m.switchEnvironment).toHaveBeenCalledTimes(2);
    });

    it('current environment unknown → 維持原本的環境', async () => {
        m.known = false;
        await failToSimulation();
        expect(text(one('env-switch-error'))).toContain('沒有切換，維持原本的環境。');
    });

    it('another failure keeps the bridge text, waits 10 s and leaves no missing-file line', async () => {
        const LOGIN = '玉山環境切換失敗：切換至 SIMULATION 失敗（登入未成功，維持原環境）：密碼錯誤';
        await failToSimulation(LOGIN);
        expect(m.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'err', title: '環境切換失敗', body: LOGIN });
        expect(text(one('env-switch-error'))).toBe(LOGIN);
        expect(find('env-option-missing-cert')).toHaveLength(0);
        expect(text(one('env-switch-reason'))).toContain('10 秒');
        await advance(10_000);
        expect(one('env-switch-confirm').props.disabled).toBe(false);
    });

    it('an unknown outcome starts no waiting time', async () => {
        fail('玉山環境切換失敗：玉山下單服務 (esun-bridge) 回應逾時（30 秒）');
        await mount();
        await click('env-option-simulation');
        await click('env-switch-confirm');
        m.refreshHealth.mockResolvedValue(null);
        await advance(60_000);
        expect(m.notify.mock.calls.at(-1)![0].title).toBe('環境切換結果未知');
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBeNull();
        expect(one('env-switch-confirm').props.disabled).toBe(false);
    });

    it('a press blocked by another reason starts no waiting time', async () => {
        m.pendingConfirm = { code: '2330' };
        expect(await runEsunEnvSwitch('SIMULATION', 'ok')).toBeNull();
        m.pendingConfirm = null;
        expect(esunSwitchBlock('SIMULATION', 'ok')).toBeNull();
        expect(m.switchEnvironment).not.toHaveBeenCalled();
    });
});

// 手機版 R1：非 secure context 只顯示「需要 HTTPS」說明，不呼叫 bootstrap()、不開串流、不讀交易狀態
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    bootstrap: vi.fn(),
    startCondMobile: vi.fn(),
    initTheme: vi.fn(),
    ensureStream: vi.fn(),
    trading: { trades: [] },
    useTradingState: vi.fn(() => ({ trades: [] })),
    risk: { confirmManualOrders: false },
    setRiskSettings: vi.fn(),
    subscribeRiskSettings: vi.fn(() => () => undefined),
    watchlistMounts: 0,
    fillSoundMounts: 0,
    wakeLockMounts: 0,
}));
vi.mock('../../lib/contract-refresh', () => ({ startContractRefresh: () => undefined }));
vi.mock('../../lib/boot', () => ({ bootstrap: m.bootstrap }));
vi.mock('../../cond/client/mobile', () => ({ startCondMobile: m.startCondMobile }));
// useThemeSettings：殼層的 useHtmlAttributes 讀字級寫入 html[data-sj-font-scale]（設計規格 §6.6）
vi.mock('../../lib/theme-store', () => ({ initTheme: m.initTheme, useThemeSettings: () => ({ mode: 'dark', convention: 'tw', fontScale: 1 }) }));
vi.mock('../../lib/risk', () => ({
    getRiskSettings: () => m.risk,
    setRiskSettings: (next: object) => { m.setRiskSettings(next); Object.assign(m.risk, next); },
    subscribeRiskSettings: m.subscribeRiskSettings,
}));
vi.mock('../../lib/stream', () => ({ ensureStream: m.ensureStream, setReconnectRefreshWait: () => undefined }));
vi.mock('../../lib/trading-state', () => ({ useTradingState: m.useTradingState, getTradingState: () => m.trading, subscribeTradingState: () => () => undefined }));
// 交易殼層的元件各自連到 src/lib：這裡以空元件隔離，只驗證殼層是否被掛載
vi.mock('../components/status-bar', () => ({ StatusBar: () => createElement('div', { 'data-testid': 'mock-status-bar' }) }));
vi.mock('../components/toast-host', () => ({ ToastHost: () => null }));
vi.mock('../components/away-summary-host', () => ({ AwaySummaryHost: () => null }));
vi.mock('../components/order-confirm-sheet', () => ({ OrderConfirmSheet: () => null }));
vi.mock('../components/order-ticket-sheet', () => ({ OrderTicketSheet: () => null }));
vi.mock('../components/order-action-sheet', () => ({ OrderActionSheet: () => null }));
// 各分頁與根層 hook 也各自讀 src/lib（串流狀態、持倉、ResumeGate）：一併隔離，殼層測試只看掛載與否
vi.mock('../routes/watchlist-page', () => ({ WatchlistPage: () => null, preloadWatchEditControls: async () => undefined }));
vi.mock('../routes/trade-page', () => ({ TradePage: () => null }));
vi.mock('../routes/orders-page', () => ({ OrdersPage: () => null }));
vi.mock('../routes/positions-page', () => ({ PositionsPage: () => null }));
vi.mock('../routes/account-page', () => ({ AccountPage: () => null }));
vi.mock('../hooks/use-risk-pnl-feed', () => ({ useRiskPnlFeed: () => undefined }));
// 成交音效（onOrderEvent、AudioContext）與螢幕常亮（navigator.wakeLock）：殼層測試只看掛載與否
vi.mock('../hooks/use-fill-sound', () => ({ useFillSound: () => { m.fillSoundMounts++; } }));
vi.mock('../hooks/use-wake-lock', () => ({ useWakeLock: () => { m.wakeLockMounts++; } }));
vi.mock('../lib/resume-gate-runtime', () => ({ startResumeGate: () => () => undefined }));
// 常駐自選狀態（殼層掛載 useWatchlist）：記錄是否被掛載，驗證非 secure context 不讀自選清單
vi.mock('../lib/watchlist-context', () => ({
    WatchlistProvider: ({ children }: { children?: unknown }) => {
        m.watchlistMounts++;
        return children;
    },
}));

import { MobileApp } from '../app';
import { isMobileSecure, readSecureContextDiagnostics } from '../lib/secure-context';
import { startMobile } from '../start';
import { SELECTABLE, SELECTABLE_RESTORE_SELECTOR } from '../styles/layout.css';
import { SecureContextGate } from './secure-context-gate';

const lanHttp = {
    isSecureContext: false,
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)' },
    BroadcastChannel: function BroadcastChannel() { /* stub */ },
    location: { origin: 'http://192.168.1.20:8080' },
};
const https = {
    isSecureContext: true,
    navigator: { locks: { request: () => Promise.resolve() }, userAgent: 'test' },
    BroadcastChannel: function BroadcastChannel() { /* stub */ },
    location: { origin: 'https://trade.example.ts.net' },
};

const text = (view: ReactTestRenderer) => JSON.stringify(view.toJSON());
let view: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.bootstrap.mockClear();
    m.initTheme.mockClear();
    m.ensureStream.mockClear();
    m.useTradingState.mockClear();
    m.setRiskSettings.mockClear();
    m.risk.confirmManualOrders = false;
    m.watchlistMounts = 0;
    m.fillSoundMounts = 0;
    m.wakeLockMounts = 0;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('secure context detection', () => {
    it('LAN HTTP is not a secure context (no Web Locks)', () => {
        const d = readSecureContextDiagnostics(lanHttp);
        expect(d).toMatchObject({ isSecureContext: false, webLocks: false, broadcastChannel: true, origin: 'http://192.168.1.20:8080' });
        expect(isMobileSecure(d)).toBe(false);
    });

    it('HTTPS with Web Locks and BroadcastChannel is secure', () => {
        expect(isMobileSecure(readSecureContextDiagnostics(https))).toBe(true);
    });

    it('HTTPS without BroadcastChannel (old iOS) is still not usable', () => {
        expect(isMobileSecure(readSecureContextDiagnostics({ ...https, BroadcastChannel: undefined }))).toBe(false);
    });
});

describe('startMobile', () => {
    it('does not bootstrap outside a secure context but still forces manual order confirm', () => {
        startMobile(false);
        expect(m.bootstrap).not.toHaveBeenCalled();
        expect(m.startCondMobile).not.toHaveBeenCalled();
        expect(m.initTheme).toHaveBeenCalledOnce();
        expect(m.setRiskSettings).toHaveBeenCalledWith({ confirmManualOrders: true });
    });

    it('bootstraps in a secure context', () => {
        startMobile(true);
        expect(m.bootstrap).toHaveBeenCalledOnce();
    });
});

describe('SecureContextGate', () => {
    it('shows the HTTPS explanation and diagnostics', async () => {
        await act(async () => { view = create(createElement(SecureContextGate, { diagnostics: readSecureContextDiagnostics(lanHttp) })); });
        const out = text(view!);
        expect(out).toContain('需要 HTTPS');
        expect(out).toContain('無法下單');
        expect(out).toContain('isSecureContext');
        expect(out).toContain('http://192.168.1.20:8080');
        expect(out).toContain('iPhone OS 17_5');
    });

    // M-PLAT-6：全域 user-select: none 之下，網址與診斷值要加 .selectable 才能長按選取複製
    it('marks the URLs and the origin／UA／build diagnostics as selectable', async () => {
        await act(async () => { view = create(createElement(SecureContextGate, { diagnostics: readSecureContextDiagnostics(lanHttp) })); });
        const selectable = view!.root.findAll(n => typeof n.type === 'string' && typeof n.props.className === 'string'
            && n.props.className.split(' ').includes(SELECTABLE));
        const texts = selectable.map(n => JSON.stringify(n.children));
        const has = (needle: string) => texts.some(t => t.includes(needle));
        expect(has('http://192.168.1.20:8080')).toBe(true); // 來源
        expect(has('iPhone OS 17_5')).toBe(true); // UA
        expect(has('ts.net/mobile.html')).toBe(true); // Tailscale 網址
        expect(has('docs/fork/mobile.md')).toBe(true); // 文件路徑
        expect(has('http://192.168.x.x:8080')).toBe(true);
        expect(selectable.some(n => n.type === 'dd' && n.props.children === readSecureContextDiagnostics(lanHttp).buildVersion)).toBe(true);
        // 全域恢復選取的規則確實涵蓋這個類別與其子孫
        expect(SELECTABLE_RESTORE_SELECTOR.split(',').map(x => x.trim())).toEqual(expect.arrayContaining([`.${SELECTABLE}`, `.${SELECTABLE} *`]));
    });

    // 設計規格 §7.8：步驟為編號卡（ol 保留清單語意）、診斷表不溢出；靜態、無材質、無動畫、不連線
    it('renders the HTTPS options as a numbered list of cards and keeps the diagnostics list', async () => {
        await act(async () => { view = create(createElement(SecureContextGate, { diagnostics: readSecureContextDiagnostics(lanHttp) })); });
        const lists = view!.root.findAll(n => n.type === 'ol');
        expect(lists).toHaveLength(1);
        expect(lists[0]!.findAll(n => n.type === 'li')).toHaveLength(4);
        expect(view!.root.findAll(n => n.type === 'dl' && n.props['data-testid'] === 'secure-context-diagnostics')).toHaveLength(1);
        expect(view!.root.findAll(n => n.type === 'main')).toHaveLength(1);
    });

    it('gate styles: no horizontal overflow, minmax(0, 1fr) diagnostics, static (no material / motion)', () => {
        const css = readFileSync(new URL('../styles/gate.css.ts', import.meta.url), 'utf8');
        expect(css).toContain("overflowX: 'hidden'");
        expect(css).toContain("overflowWrap: 'anywhere'");
        expect(css).toContain("gridTemplateColumns: 'auto minmax(0, 1fr)'");
        expect(css).not.toMatch(/backdropFilter|BackdropFilter|transition|animation|transform|willChange|filter:/);
        // 說明頁不 import src/lib（不建立任何連線）
        const tsx = readFileSync(new URL('./secure-context-gate.tsx', import.meta.url), 'utf8');
        expect(tsx).not.toMatch(/from '\.\.\/\.\.\/lib\//);
    });

    it('MobileApp outside a secure context renders only the gate: no bootstrap, no stream, no trading state', async () => {
        await act(async () => { view = create(createElement(MobileApp, { secure: false, diagnostics: readSecureContextDiagnostics(lanHttp) })); });
        expect(text(view!)).toContain('需要 HTTPS');
        // 說明頁延遲載入（首屏不帶）：載入完成後是完整的說明與診斷
        await vi.waitFor(async () => {
            await act(async () => { await Promise.resolve(); });
            expect(view!.root.findAll(n => n.props['data-testid'] === 'secure-context-gate')).toHaveLength(1);
        });
        expect(view!.root.findAll(n => n.props['data-testid'] === 'secure-context-diagnostics')).toHaveLength(1);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'secure-context-gate-fallback')).toHaveLength(0);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'mock-status-bar')).toHaveLength(0);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'mobile-shell')).toHaveLength(0);
        expect(m.bootstrap).not.toHaveBeenCalled();
        expect(m.ensureStream).not.toHaveBeenCalled();
        expect(m.useTradingState).not.toHaveBeenCalled();
        expect(m.watchlistMounts).toBe(0);
        expect(m.fillSoundMounts).toBe(0);
        expect(m.wakeLockMounts).toBe(0);
    });

    it('MobileApp in a secure context mounts the trading shell and opens the stream', async () => {
        await act(async () => { view = create(createElement(MobileApp, { secure: true })); });
        expect(text(view!)).not.toContain('需要 HTTPS');
        expect(view!.root.findAll(n => n.props['data-testid'] === 'mock-status-bar').length).toBeGreaterThan(0);
        expect(m.ensureStream).toHaveBeenCalled();
        expect(m.watchlistMounts).toBeGreaterThan(0);
        expect(m.fillSoundMounts).toBeGreaterThan(0);
        expect(m.wakeLockMounts).toBeGreaterThan(0);
    });
});

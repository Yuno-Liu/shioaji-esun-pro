// 風控卡：現在計入上限的損益、還剩多少、沒有計入什麼（用真的 lib/risk，確認和封鎖判斷是同一個數字）
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
    const store = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    g.window ??= { addEventListener: () => undefined, removeEventListener: () => undefined };
    g.localStorage ??= { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
    return { priv: false, accounts: { loaded: true, loadError: false, selectedFutures: {} as object | null }, trading: { positionsAt: null as number | null, margin: undefined as object | undefined } };
});
vi.mock('../../../lib/privacy', async original => ({ ...await original<typeof import('../../../lib/privacy')>(), usePrivacyMoney: () => m.priv }));
vi.mock('../../../lib/account-store', () => ({ useAccounts: () => m.accounts }));
vi.mock('../../../lib/trading-state', () => ({
    getTradingState: () => ({ queries: { positions: { updatedAt: m.trading.positionsAt } }, margin: m.trading.margin }),
    subscribeTradingState: () => () => undefined,
}));

import { checkOrderAllowed, reportDailyPnl, setRiskSettings } from '../../../lib/risk';
import { RISK_LOSS_TEXT, RiskLossNow } from './risk-loss-now';

let view: ReactTestRenderer;
const text = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : text(c))).join('');
const show = (id: string) => text(view.root.findByProps({ 'data-testid': id }));
const report = (pnl: number, known = true) => act(async () => { reportDailyPnl(pnl, known); });
const settings = (s: Parameters<typeof setRiskSettings>[0]) => act(async () => { setRiskSettings(s); });

beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.priv = false;
    m.accounts = { loaded: true, loadError: false, selectedFutures: {} };
    m.trading = { positionsAt: 1, margin: undefined };
    reportDailyPnl(0, false);
    setRiskSettings({ enabled: true, maxDailyLoss: 10_000, maxQty: 0, locked: false });
    await act(async () => { view = create(<RiskLossNow />); });
});
afterEach(async () => {
    await act(async () => view.unmount());
    vi.unstubAllGlobals();
});

it('還沒讀到：寫尚未讀取，不顯示 0', () => {
    expect(show('risk-loss-now')).toBe(RISK_LOSS_TEXT.unread);
    expect(show('risk-loss-left')).toBe(RISK_LOSS_TEXT.unread);
});

it('損益變動時跟著更新；剩餘＝上限＋損益；和實際封鎖同一個時點', async () => {
    await report(-3_000);
    expect(show('risk-loss-now')).toBe('-3,000');
    expect(show('risk-loss-left')).toBe('還剩 7,000 元');
    expect(checkOrderAllowed(1)).toBeNull();
    await report(-10_000);
    expect(show('risk-loss-left')).toBe(RISK_LOSS_TEXT.reached);
    expect(checkOrderAllowed(1)).not.toBeNull();
    await settings({ enabled: false });
    expect(show('risk-loss-left')).toBe(RISK_LOSS_TEXT.off);
});

it('只讀到一部分：照實顯示並註明不完整；寫明沒有計入已實現的股票損益', async () => {
    await report(-3_000, false);
    expect(show('risk-loss-now')).toBe('-3,000');
    expect(show('risk-loss-scope')).toContain('期貨帳務還沒讀到');
    expect(show('risk-loss-scope')).not.toContain('持倉和');
    // 沒讀到的是持倉時就寫持倉
    m.trading = { positionsAt: null, margin: {} };
    await report(-3_001, false);
    expect(show('risk-loss-scope')).toMatch(/^持倉還沒讀到/);
    await report(-3_000);
    expect(show('risk-loss-scope')).not.toContain('還沒讀到');
    expect(show('risk-loss-scope')).toContain('沒有計入：今天已實現的股票損益');
});

it('沒有期貨帳戶：讀到持倉就算完整，不會一直寫尚未讀取；帳戶還沒讀到或讀取失敗時不算', async () => {
    m.accounts.selectedFutures = null;
    const redraw = () => act(async () => { view.update(<RiskLossNow />); });
    await redraw();
    expect(show('risk-loss-now')).not.toBe(RISK_LOSS_TEXT.unread);
    expect(show('risk-loss-left')).toBe('還剩 10,000 元');
    await report(-3_000, false);
    expect(show('risk-loss-scope')).not.toContain('還沒讀到');
    for (const more of [{ loaded: false }, { loadError: true }]) {
        m.accounts = { loaded: true, loadError: false, selectedFutures: null, ...more };
        await redraw();
        expect(show('risk-loss-scope')).toContain('期貨帳務還沒讀到');
    }
});

it('遮蔽金額：損益與剩餘都遮住', async () => {
    m.priv = true;
    await report(-3_000);
    expect(show('risk-loss-now')).not.toMatch(/\d/);
    expect(show('risk-loss-left')).not.toMatch(/\d/);
});

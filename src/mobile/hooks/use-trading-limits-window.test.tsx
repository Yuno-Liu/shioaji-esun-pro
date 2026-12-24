// 永豐交易額度的服務時段閘門（正式環境 QCredit 只在交易日 08:30–15:00 有服務）：
// 時段外不送（TTL、手動、委託事件重查都一樣）並回 notice 'closed'；時段內照常；時段開始時自動查一次；
// 模擬環境不受限；模式未知時不查也不報錯；玉山不受影響；送出當下 guard 再確認；券商回時段錯誤／AS400 未連線是 notice。
// 時間一律以 Date.UTC 建立（台北 = UTC+8），本機時區與 CI（UTC）結果相同。不打任何 API。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    fetchTradingLimits: vi.fn(),
    info: { simulation: false } as { simulation?: boolean } | undefined,
    trading: { trades: [] as unknown[], queries: { orders: { updatedAt: 1 as number | null } } },
}));
vi.mock('../../lib/shioaji', () => ({ fetchTradingLimits: m.fetchTradingLimits }));
vi.mock('../../lib/trading-state', () => ({ useTradingState: () => m.trading, getTradingState: () => m.trading, subscribeTradingState: () => () => undefined }));
vi.mock('../../lib/server-info-store', () => ({ useServerInfo: () => m.info, knownServerInfo: () => m.info }));

import { TRADING_LIMITS_NOT_SENT } from '../../lib/trading-limits-error';
import {
    LIMITS_EVENT_DEBOUNCE_MS,
    LIMITS_NOTICE_TEXT,
    TRADING_LIMITS_MIN_REFRESH_MS,
    TRADING_LIMITS_TTL_MS,
    limitsGate,
    limitsNotice,
    loadTradingLimits,
    resetTradingLimitsForTest,
    useTradingLimits,
    type TradingLimitsView,
} from './use-trading-limits';

type Acc = { broker_id: string; account_id: string; account_type: 'S' | 'F' };
const sinopac: Acc = { broker_id: '9A95', account_id: '1234567', account_type: 'S' };
const esun: Acc = { broker_id: '8840', account_id: '0099887', account_type: 'S' };
const LIMITS = {
    trading_limit: 1_000_000, trading_used: 200_000, trading_available: 800_000,
    margin_limit: 0, margin_used: 0, margin_available: 0, short_limit: 0, short_used: 0, short_available: 0,
};
/** 台北時間 → epoch ms（台北 = UTC+8）；2026-11-27 是週五、11-28 週六、11-30 週一 */
const tw = (day: number, h: number, min = 0, s = 0) => Date.UTC(2026, 10, day, h - 8, min, s);

let latest: TradingLimitsView | null = null;
function Probe({ account }: { account: Acc | null }) {
    latest = useTradingLimits(account);
    return null;
}
let view: ReactTestRenderer | undefined;
let shown: Acc | null = sinopac;
async function mount(account: Acc | null = sinopac) {
    shown = account;
    await act(async () => { view = create(createElement(Probe, { account })); });
}
async function rerender() {
    await act(async () => { view!.update(createElement(Probe, { account: shown })); });
}
async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
function trade(account: Acc, id: string, deal = 0) {
    return {
        account,
        contract: { code: '2330', security_type: 'STK', exchange: 'TSE', target_code: null },
        order: { id, seqno: id, ordno: id, action: 'Buy', price: 100, quantity: 3, account },
        status: { id, status: deal ? 'Filled' : 'Submitted', status_code: '', order_quantity: 3, deal_quantity: deal, cancel_quantity: 0, modified_price: 0, msg: '', deals: [] },
    };
}
async function setTrades(trades: unknown[]) {
    m.trading = { trades, queries: { orders: { updatedAt: 1 } } };
    await rerender();
}
const calls = () => m.fetchTradingLimits.mock.calls.length;

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.fetchTradingLimits.mockReset().mockResolvedValue(LIMITS);
    m.info = { simulation: false };
    m.trading = { trades: [], queries: { orders: { updatedAt: 1 } } };
    latest = null;
    resetTradingLimitsForTest();
});
afterEach(async () => {
    if (view) await act(async () => view!.unmount());
    view = undefined;
    resetTradingLimitsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('limitsGate / limitsNotice（純函式）', () => {
    it('永豐正式環境只在交易日 08:30–15:00 開；模擬隨時開；模式未知為 unknown；玉山一律開', () => {
        expect(limitsGate(sinopac, false, tw(27, 8, 29, 59))).toBe('closed');
        expect(limitsGate(sinopac, false, tw(27, 8, 30))).toBe('open');
        expect(limitsGate(sinopac, false, tw(27, 14, 59, 59))).toBe('open');
        expect(limitsGate(sinopac, false, tw(27, 15, 0))).toBe('closed');
        expect(limitsGate(sinopac, false, tw(28, 10, 0))).toBe('closed'); // 週六
        expect(limitsGate(sinopac, true, tw(28, 10, 0))).toBe('open');
        expect(limitsGate(sinopac, undefined, tw(27, 10, 0))).toBe('unknown');
        expect(limitsGate(esun, false, tw(28, 22, 0))).toBe('open');
        expect(limitsGate(esun, undefined, tw(28, 22, 0))).toBe('open');
    });

    it('券商時段錯誤與 App 未送出 → closed；AS400 未連線 → unavailable；其他錯誤、模擬、玉山 → null', () => {
        const windowErr = '500 Query error: QCredit:Query fail{StartTime=83000, EndTime=150000}';
        const as400 = '500 Query error: QCredit:Query fail{no AS400Query Connection (RouteID=M|N, WebID=094, MachineID=H05)}';
        expect(limitsNotice(sinopac, 'open', false, windowErr)).toBe('closed');
        expect(limitsNotice(sinopac, 'open', false, TRADING_LIMITS_NOT_SENT)).toBe('closed');
        expect(limitsNotice(sinopac, 'open', false, as400)).toBe('unavailable');
        expect(limitsNotice(sinopac, 'open', undefined, as400)).toBe('unavailable');
        expect(limitsNotice(sinopac, 'open', false, '500 Query error: QCredit:Query fail{timeout}')).toBeNull();
        expect(limitsNotice(sinopac, 'open', true, windowErr)).toBeNull();
        expect(limitsNotice(sinopac, 'closed', false, null)).toBe('closed');
        expect(limitsNotice(esun, 'open', false, as400)).toBeNull();
    });

    it('說明文字沿用上游 windowLabel', () => {
        expect(LIMITS_NOTICE_TEXT.closed).toBe('非交易時段無交易額度資料（交易日 08:30–15:00 提供）');
        expect(LIMITS_NOTICE_TEXT.unavailable).toBe('券商額度服務目前未開放');
    });
});

describe('正式環境時段外', () => {
    it('掛載、TTL、手動重新整理都不送查詢，回 notice closed 且沒有錯誤', async () => {
        vi.setSystemTime(tw(27, 16, 0)); // 週五 16:00
        await mount();
        expect(calls()).toBe(0);
        expect(latest).toMatchObject({ gate: 'closed', notice: 'closed', error: null, loading: false, data: null });
        await act(async () => { latest!.refresh(); });
        await loadTradingLimits(sinopac, { force: true });
        await advance(TRADING_LIMITS_TTL_MS * 2);
        await loadTradingLimits(sinopac);
        expect(calls()).toBe(0);
        expect(latest!.notice).toBe('closed');
    });

    it('委託事件後的自動重查也不送', async () => {
        vi.setSystemTime(tw(27, 16, 0));
        await mount();
        await setTrades([trade(sinopac, 'A')]); // 基準
        await setTrades([trade(sinopac, 'A', 1)]); // 成交
        await setTrades([trade(sinopac, 'A', 1), trade(sinopac, 'B')]); // 新委託
        await advance(LIMITS_EVENT_DEBOUNCE_MS + TRADING_LIMITS_MIN_REFRESH_MS * 3);
        expect(calls()).toBe(0);
    });

    it('時段開始（08:30 邊界）時自動查一次，不輪詢', async () => {
        vi.setSystemTime(tw(27, 8, 29, 0));
        await mount();
        expect(calls()).toBe(0);
        await advance(59_000);
        expect(calls()).toBe(0);
        await advance(1_100); // 08:30:00＋計時器邊界緩衝（50 ms）
        expect(calls()).toBe(1);
        expect(latest).toMatchObject({ gate: 'open', notice: null, data: LIMITS });
        // 時段內沒有其他計時器觸發查詢（TTL 只在重新掛載或手動時生效）
        await advance(TRADING_LIMITS_TTL_MS * 5);
        expect(calls()).toBe(1);
    });

    it('週五收盤後的下一次邊界是週一 08:30（週末不查）', async () => {
        vi.setSystemTime(tw(27, 15, 0, 1));
        await mount();
        await advance(tw(30, 8, 29) - tw(27, 15, 0, 1));
        expect(calls()).toBe(0);
        await advance(61_000);
        expect(calls()).toBe(1);
    });

    it('時段內查過、到 15:00 關閉：保留上一份資料並改回 notice closed', async () => {
        vi.setSystemTime(tw(27, 14, 59, 0));
        await mount();
        expect(calls()).toBe(1);
        expect(latest!.notice).toBeNull();
        await advance(61_000);
        expect(latest).toMatchObject({ gate: 'closed', notice: 'closed', data: LIMITS });
        await act(async () => { latest!.refresh(); });
        expect(calls()).toBe(1);
    });
});

describe('正式環境時段內與送出當下的 guard', () => {
    it('時段內照常查，並把 guard 交給 fetchTradingLimits', async () => {
        vi.setSystemTime(tw(27, 10, 0));
        await mount();
        expect(calls()).toBe(1);
        expect(m.fetchTradingLimits).toHaveBeenCalledWith({ broker_id: '9A95', account_id: '1234567' }, expect.any(Function));
        const guard = m.fetchTradingLimits.mock.calls[0]![1] as () => void;
        expect(() => guard()).not.toThrow();
        expect(latest).toMatchObject({ data: LIMITS, notice: null, error: null });
    });

    it('送出當下已過 15:00：guard 丟 TRADING_LIMITS_NOT_SENT，不當成錯誤而是 notice closed', async () => {
        vi.setSystemTime(tw(27, 14, 59, 59));
        m.fetchTradingLimits.mockImplementation(async (_a: unknown, beforeDispatch: () => void) => {
            vi.setSystemTime(tw(27, 15, 0, 1)); // 傳輸層準備把實際送出拖過 15:00
            beforeDispatch();
            return LIMITS;
        });
        await mount();
        expect(calls()).toBe(1);
        expect(latest!.error).toBe(TRADING_LIMITS_NOT_SENT);
        expect(latest!.notice).toBe('closed');
    });

    it('券商回時段錯誤 → closed；AS400 未連線 → unavailable；其他錯誤照舊是 error', async () => {
        vi.setSystemTime(tw(27, 10, 0));
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('500 Query error: QCredit:Query fail{StartTime=83000, EndTime=150000}'));
        await mount();
        expect(latest).toMatchObject({ notice: 'closed', gate: 'open' });

        vi.setSystemTime(tw(27, 10, 0) + TRADING_LIMITS_MIN_REFRESH_MS);
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('500 Query error: QCredit:Query fail{no AS400Query Connection (RouteID=M|N, WebID=094, MachineID=H05)}'));
        await act(async () => { latest!.refresh(); });
        expect(latest!.notice).toBe('unavailable');

        vi.setSystemTime(tw(27, 10, 0) + TRADING_LIMITS_MIN_REFRESH_MS * 2);
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('limits down'));
        await act(async () => { latest!.refresh(); });
        expect(latest).toMatchObject({ notice: null, error: 'limits down' });
        expect(calls()).toBe(3);
    });
});

describe('模擬環境、模式未知與玉山', () => {
    it('模擬環境週末深夜也照常查；券商錯誤不分類', async () => {
        m.info = { simulation: true };
        vi.setSystemTime(tw(28, 23, 0));
        m.fetchTradingLimits.mockRejectedValueOnce(new Error('500 Query error: QCredit:Query fail{StartTime=83000, EndTime=150000}'));
        await mount();
        expect(calls()).toBe(1);
        expect(latest).toMatchObject({ gate: 'open', notice: null });
        expect(latest!.error).toContain('QCredit');
    });

    it('模式未知時不查也不報錯；得知是正式環境且在時段內才查', async () => {
        m.info = undefined;
        vi.setSystemTime(tw(27, 10, 0));
        await mount();
        await act(async () => { latest!.refresh(); });
        await loadTradingLimits(sinopac, { force: true });
        expect(calls()).toBe(0);
        expect(latest).toMatchObject({ gate: 'unknown', notice: null, error: null, loading: false });
        m.info = { simulation: false };
        await rerender();
        expect(calls()).toBe(1);
        expect(latest).toMatchObject({ gate: 'open', data: LIMITS });
    });

    it('模式未知 → 得知是正式環境但在時段外：仍不查，改顯示 closed', async () => {
        m.info = undefined;
        vi.setSystemTime(tw(27, 20, 0));
        await mount();
        m.info = { simulation: false };
        await rerender();
        expect(calls()).toBe(0);
        expect(latest!.notice).toBe('closed');
    });

    it('玉山帳戶在正式環境時段外、模式未知時都照常查（不帶 guard），沒有 notice', async () => {
        vi.setSystemTime(tw(28, 22, 0));
        await mount(esun);
        expect(calls()).toBe(1);
        expect(m.fetchTradingLimits).toHaveBeenCalledWith({ broker_id: '8840', account_id: '0099887' });
        expect(latest).toMatchObject({ gate: 'open', notice: null, data: LIMITS });

        await act(async () => view!.unmount());
        view = undefined;
        resetTradingLimitsForTest();
        m.info = undefined;
        await mount(esun);
        expect(calls()).toBe(2);
    });
});

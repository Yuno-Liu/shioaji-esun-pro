// useMobileUsSnapshot（美股唯讀看盤第 2 期）：帶狀態的美股快照。
// - 狀態：loading → ready／empty／unavailable（UsHistoryUnavailable）／error；retry() 強制重抓。
// - 回前景（refreshKey 改變）與美東時段界線：強制重抓（force），界線另在 30 秒後再抓一次；第一次不強制。
// - 晚回來的舊快照不蓋掉較新的；背景重抓失敗或回空保留原本那筆；抓到時記下參考價（knownUsReference）。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { UsSnapshot } from '../../lib/us/us-history';
import type { UsClock } from '../../lib/us/us-session-view';

const D = '2026-11-24';

const m = vi.hoisted(() => ({
    clock: { phase: 'regular', date: '2026-11-24', lastPost: '2026-11-23' } as UsClock,
    fetchSnap: vi.fn(),
    used: false,
}));
vi.mock('../../lib/api', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/api')>()),
    apiGet: async () => ({ connections: 1, bytes: m.used ? 100 : 1, limit_bytes: 100, remaining_bytes: m.used ? 0 : 99 }),
}));
vi.mock('../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => m.clock }));
vi.mock('../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
}));

import { QUOTA_RECHECK_MS } from '../../lib/quote-quota';
import { UsHistoryUnavailable } from '../../lib/us/us-history';
import { knownUsReference, resetUsQuotesForTest } from '../../lib/us/us-quotes';
import { useUsSnapStatus } from './use-us-feed-status';
import { US_SNAPSHOT_BOUNDARY_RETRY_MS, useMobileUsSnapshot, type MobileUsSnapshot } from './use-mobile-us-snapshot';

const contract = { code: 'AAPL', exchange: 'NASDAQ' } as Pick<ContractInfo, 'code' | 'exchange'>;
function snapshot(over: Partial<UsSnapshot> = {}): UsSnapshot {
    return {
        code: 'AAPL', exchange: 'NASDAQ', ts: Date.UTC(2026, 10, 24, 15, 0, 0), tradeDate: D, open: 189, high: 192, low: 188, close: 191,
        reference: 190, changePrice: 1, changeRate: 0.53, totalVolume: 1000, buyPrice: null, sellPrice: null, buyVolume: null, sellVolume: null,
        session: 'Regular', lastPrice: 191, ...over,
    };
}

let view: ReactTestRenderer | undefined;
let out: MobileUsSnapshot | undefined;
function Probe({ refreshKey, enabled = true }: { refreshKey: number; enabled?: boolean }) {
    out = useMobileUsSnapshot(contract, enabled, refreshKey);
    return null;
}
const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
async function render(refreshKey = 0, enabled = true) {
    await act(async () => { view = create(createElement(Probe, { refreshKey, enabled })); });
    await settle();
}
async function rerender(refreshKey: number) {
    await act(async () => { view!.update(createElement(Probe, { refreshKey })); });
    await settle();
}
const forces = () => m.fetchSnap.mock.calls.map(c => (c[2] as { force: boolean }).force);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.clock = { phase: 'regular', date: D, lastPost: '2026-11-23' };
    m.fetchSnap.mockReset();
    m.used = false;
    out = undefined;
    resetUsQuotesForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('useMobileUsSnapshot', () => {
    it('有資料：ready；第一次不強制；記下參考價', async () => {
        m.fetchSnap.mockResolvedValue(snapshot());
        await render();
        expect(out!.status).toBe('ready');
        expect(out!.row?.close).toBe(191);
        expect(forces()).toEqual([false]);
        expect(m.fetchSnap.mock.calls[0]![0]).toMatchObject(contract);
        expect(knownUsReference('US:AAPL', D)).toBe('190');
    });

    it('還沒有結果：loading；停用時不抓', async () => {
        m.fetchSnap.mockReturnValue(new Promise(() => undefined));
        await render(0, false);
        expect(out!.status).toBe('loading');
        expect(m.fetchSnap).not.toHaveBeenCalled();
        await act(async () => view?.unmount());
        await render();
        expect(out!.status).toBe('loading');
        expect(m.fetchSnap).toHaveBeenCalledTimes(1);
    });

    it('回空或沒有成交價與一檔：empty', async () => {
        m.fetchSnap.mockResolvedValue(null);
        await render();
        expect(out!.status).toBe('empty');
        expect(out!.row).toBeNull();
    });

    it('每日查詢流量用完而回空：error（不是 empty）；恢復後自動強制重查一次', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        vi.setSystemTime(Date.now() + 86_400_000); // 流量的答案會共用一段時間
        m.used = true;
        m.fetchSnap.mockResolvedValue(null);
        await render();
        expect(out!.status).toBe('error');
        await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS); });
        expect(m.fetchSnap).toHaveBeenCalledTimes(1);
        m.used = false;
        m.fetchSnap.mockResolvedValue(snapshot());
        await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 1_000); });
        await settle();
        expect(out!.status).toBe('ready');
        expect(forces()).toEqual([false, true]);
    });

    it.each(['快照', '行情狀態'])('%s：已有舊的那筆、重抓時流量用完：保留它，恢復後自動重查一次', async which => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        vi.setSystemTime(Date.now() + (which === '快照' ? 2 : 3) * 86_400_000); // 流量的答案會共用一段時間
        let got: { row: UsSnapshot | null; status: string; retry(): void } | undefined;
        const Either = () => {
            got = which === '快照' ? useMobileUsSnapshot(contract, true, 0) : useUsSnapStatus(contract);
            return null;
        };
        m.fetchSnap.mockResolvedValue(snapshot());
        await act(async () => { view = create(createElement(Either)); });
        await settle();
        m.used = true;
        m.fetchSnap.mockResolvedValue(null);
        await act(async () => { got!.retry(); });
        await settle();
        expect(got).toMatchObject({ status: 'ready', row: { close: 191 } });
        m.used = false;
        m.fetchSnap.mockResolvedValue(snapshot({ close: 195, ts: Date.UTC(2026, 10, 24, 16, 0, 0) }));
        await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 1_000); });
        await settle();
        expect(got!.row!.close).toBe(195);
        expect(m.fetchSnap).toHaveBeenCalledTimes(3);
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * QUOTA_RECHECK_MS); });
        expect(m.fetchSnap).toHaveBeenCalledTimes(3);
    });

    it('UsHistoryUnavailable：unavailable；其他失敗：error；retry() 強制重抓並恢復', async () => {
        m.fetchSnap.mockRejectedValue(new UsHistoryUnavailable());
        await render();
        expect(out!.status).toBe('unavailable');
        await act(async () => view?.unmount());
        m.fetchSnap.mockReset().mockRejectedValue(new Error('timeout'));
        await render();
        expect(out!.status).toBe('error');
        m.fetchSnap.mockResolvedValue(snapshot());
        await act(async () => { out!.retry(); });
        await settle();
        expect(out!.status).toBe('ready');
        expect(forces()).toEqual([false, true]);
    });

    it('回前景（refreshKey 改變）：強制重抓，換成較新的那筆；較舊的不蓋掉；失敗保留原本那筆', async () => {
        m.fetchSnap.mockResolvedValue(snapshot());
        await render(0);
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 20, 30, 0), close: 195 }));
        await rerender(1);
        expect(forces()).toEqual([false, true]);
        expect(out!.row?.close).toBe(195);
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 14, 0, 0), close: 180 }));
        await rerender(2);
        expect(out!.row?.close).toBe(195);
        m.fetchSnap.mockRejectedValue(new Error('offline'));
        await rerender(3);
        expect(out!.status).toBe('ready');
        expect(out!.row?.close).toBe(195);
        m.fetchSnap.mockResolvedValue(null);
        await rerender(4);
        expect(out!.status).toBe('ready');
        expect(out!.row?.close).toBe(195);
        expect(forces()).toEqual([false, true, true, true, true]);
    });

    it('美東時段界線：強制重抓，30 秒後再抓一次', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        m.fetchSnap.mockResolvedValue(snapshot());
        await render(0);
        m.clock = { phase: 'post', date: D, lastPost: D };
        await rerender(0);
        expect(forces()).toEqual([false, true]);
        await act(async () => { vi.advanceTimersByTime(US_SNAPSHOT_BOUNDARY_RETRY_MS); });
        await settle();
        expect(forces()).toEqual([false, true, true]);
    });
});

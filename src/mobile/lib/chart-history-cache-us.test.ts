// 手機圖表歷史快取：美股分支（美股唯讀看盤第 2 期）。真的 us-history／chart-history，網路層 apiPost 以替身取代。
// - 美股只打 /api/v1/data/kbars 的美股版本（fetchUsKbars），不呼叫台股 fetchKbars；UTC 的 K 棒結束時間換成紐約牆鐘。
// - 快取分組區分 usExtended（含盤前盤後與一般盤各自一份）；含盤前盤後的請求帶 sessions，回應有 Session 欄＝有延長時段歷史。
// - 日 K 的 90 天依序分 3 段（一次最多 30 天）且不帶 sessions（固定一般盤）。
// - 舊 sidecar（404）丟 UsHistoryUnavailable。
// 回應樣本取自模擬環境的真實回應（AAPL，2026-11-24，時間是 UTC：14:31Z＝美東 09:31 EST）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ fetchKbars: vi.fn(), apiPost: vi.fn() }));
vi.mock('../../lib/shioaji', () => ({ fetchKbars: m.fetchKbars }));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => 'http://api' }));
vi.mock('../../lib/api', () => ({ apiPost: m.apiPost }));

import { isUsHistoryUnavailable, resetUsHistoryForTest } from '../../lib/us/us-history';
import { usChartQueryRange } from './chart-market';
import { cachedHistoryCountForTest, fetchMobileChartHistory, resetMobileChartHistoryForTest } from './chart-history-cache';

const aapl = { security_type: 'STK', region: 'US', exchange: 'NASDAQ', code: 'AAPL', target_code: null } as unknown as ContractBase;
const tw = { security_type: 'STK', exchange: 'TSE', code: '2330', target_code: null } as unknown as ContractBase;
/** 真實回應的前 3 根（kbars.json） */
const REAL = {
    datetime: ['2026-11-24T14:31:00', '2026-11-24T14:32:00', '2026-11-24T14:33:00'],
    Open: [348.12, 346.07, 347.12],
    High: [348.38, 347.09, 347.48],
    Low: [346.075, 345.88, 346.8739],
    Close: [346.09, 347.09, 347.27],
    Volume: [687812, 125992, 192382],
    Amount: [238924926.8355, 43654592.3938, 66784492.1022],
};
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const bodies = () => m.apiPost.mock.calls.map(c => c[1] as Record<string, unknown>);

beforeEach(() => {
    resetMobileChartHistoryForTest();
    resetUsHistoryForTest();
    m.fetchKbars.mockReset();
    m.apiPost.mockReset();
});
afterEach(() => {
    resetUsHistoryForTest();
});

describe('fetchMobileChartHistory：美股', () => {
    it('只呼叫美股 kbars（不呼叫 fetchKbars）；UTC 換成紐約牆鐘、台股 kbars 欄位形狀', async () => {
        m.apiPost.mockResolvedValue(REAL);
        const k = await fetchMobileChartHistory(aapl, '2026-11-24', '2026-11-27', { revision: 1 });
        expect(m.fetchKbars).not.toHaveBeenCalled();
        expect(m.apiPost).toHaveBeenCalledTimes(1);
        expect(m.apiPost.mock.calls[0]![0]).toBe('/api/v1/data/kbars');
        expect(bodies()[0]).toEqual({ contract: { security_type: 'STK', region: 'US', exchange: 'NASDAQ', code: 'AAPL' }, start: '2026-11-24', end: '2026-11-27' });
        expect(k.datetime).toEqual(['2026-11-24T09:31:00', '2026-11-24T09:32:00', '2026-11-24T09:33:00']);
        expect(k.Close).toEqual(REAL.Close);
        expect(k.Volume).toEqual(REAL.Volume);
        // 一般盤沒有 usExtendedHistory 旗標
        expect(k.usExtendedHistory).toBeUndefined();
    });

    it('快取分組區分 usExtended：同 revision 的一般盤與含盤前盤後各查一次；含盤前盤後帶 sessions', async () => {
        m.apiPost.mockImplementation(async (_p: string, body: Record<string, unknown>) => (body.sessions ? { ...REAL, Session: ['Regular', 'Regular', 'Regular'] } : REAL));
        const a = await fetchMobileChartHistory(aapl, 's', 'e', { revision: 7 });
        const b = await fetchMobileChartHistory(aapl, 's', 'e', { revision: 7, usExtended: true });
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        expect(bodies()[0]!.sessions).toBeUndefined();
        expect(bodies()[1]!.sessions).toEqual(['Overnight', 'PreMarket', 'Regular', 'AfterHours']);
        expect(a.usExtendedHistory).toBeUndefined();
        expect(b.usExtendedHistory).toBe(true);
        expect(cachedHistoryCountForTest()).toBe(2);
        // 同組、同 revision：沿用（不再查詢）
        await fetchMobileChartHistory(aapl, 's', 'e', { revision: 7, usExtended: true });
        await fetchMobileChartHistory(aapl, 's', 'e', { revision: 7, usExtended: false });
        expect(m.apiPost).toHaveBeenCalledTimes(2);
    });

    it('舊 sidecar 忽略 sessions（回應沒有 Session 欄）：usExtendedHistory=false', async () => {
        m.apiPost.mockResolvedValue(REAL);
        const k = await fetchMobileChartHistory(aapl, 's', 'e', { revision: 1, usExtended: true });
        expect(k.usExtendedHistory).toBe(false);
    });

    it('日 K：90 天依序分 3 段（每段最多 30 天），不帶 sessions', async () => {
        m.apiPost.mockResolvedValue(REAL);
        // 2026-11-27 10:00 美東（EST）＝ 15:00Z
        const { start, end } = usChartQueryRange('1D', Date.UTC(2026, 10, 27, 15, 0, 0));
        await fetchMobileChartHistory(aapl, start, end, { revision: 1 });
        expect(m.fetchKbars).not.toHaveBeenCalled();
        expect(bodies().map(b => [b.start, b.end])).toEqual([
            ['2026-08-30', '2026-09-28'],
            ['2026-09-29', '2026-10-28'],
            ['2026-10-29', '2026-11-27'],
        ]);
        expect(bodies().every(b => b.sessions === undefined)).toBe(true);
    });

    it('舊 sidecar（404）：UsHistoryUnavailable', async () => {
        m.apiPost.mockRejectedValue(Object.assign(new Error('404 Not Found'), { status: 404 }));
        const err = await fetchMobileChartHistory(aapl, 's', 'e', { revision: 1 }).catch((e: unknown) => e);
        expect(isUsHistoryUnavailable(err)).toBe(true);
        expect(m.fetchKbars).not.toHaveBeenCalled();
    });

    it('台股照舊呼叫 fetchKbars（usExtended 不影響）', async () => {
        m.fetchKbars.mockResolvedValue({ datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] });
        await fetchMobileChartHistory(tw, 's', 'e', { revision: 1, usExtended: true });
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(m.fetchKbars.mock.calls[0]).toEqual([tw, 's', 'e', { timeoutMs: undefined }]);
        expect(m.apiPost).not.toHaveBeenCalled();
    });
});

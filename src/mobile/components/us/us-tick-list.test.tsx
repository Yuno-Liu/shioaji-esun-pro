// 美股成交明細（第 3 期）：歷史與即時去重（±1 µs）、跨日日期列、美東時間與股數、隱藏（分頁切走或頁面在背景）時不重繪、
// 舊 sidecar 沒有美股歷史時的說明、一般成交過濾。
// 即時成交以真的 us-quotes recordUsTick 送入；歷史 loadUsTapeHistory 以替身取代，不打任何 API。
// 時間一律 Date.UTC 建立：2026-11-26／27 是美東冬令（UTC−5），09:30 ET＝14:30 UTC。
import { createElement, Profiler } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import { nyTimeFromUs, UsHistoryUnavailable, type UsHistoryTick } from '../../../lib/us/us-history';
import { recordUsTick, resetUsQuotesForTest, type UsTickMeta } from '../../../lib/us/us-quotes';

const m = vi.hoisted(() => ({
    loadHistory: vi.fn(),
    retainQuote: vi.fn(),
}));
vi.mock('../../../lib/quote-ownership', () => ({ retainQuote: m.retainQuote }));
vi.mock('../../../lib/us/us-tape', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-tape')>()),
    loadUsTapeHistory: m.loadHistory,
}));

import { US_TICK_LIST_FLUSH_MS, UsTickList } from './us-tick-list';

const KEY = 'US:AAPL';
const contract = { code: 'AAPL', exchange: 'NASDAQ', security_type: 'STK', region: 'US', name: 'Apple', target_code: null } as unknown as ContractInfo;

/** 美東 2026-11-26（週四）15:59:58 ＝ 20:59:58 UTC */
const HIST_BASE_MS = Date.UTC(2026, 10, 26, 20, 59, 58);
/** 美東 2026-11-27（週五）09:30:00 ＝ 14:30:00 UTC */
const OPEN_MS = Date.UTC(2026, 10, 27, 14, 30, 0);

function hist(tsUs: number, price: number, volume: number, tickType = 1): UsHistoryTick {
    return { ts: Math.floor(tsUs / 1000), tsUs, time: nyTimeFromUs(tsUs), price, volume, bid: null, ask: null, tickType, session: 'Regular', oddLot: false };
}
function meta(tsUs: number, price: string, volume: number, over: Partial<UsTickMeta> = {}): UsTickMeta {
    return { key: KEY, price, session: 'Regular', freshness: 'Realtime', ts: Math.floor(tsUs / 1000), tsUs, volume, tickType: 1, updatesLast: true, ...over };
}

let view: ReactTestRenderer | undefined;
let commits = 0;
const el = (active?: boolean) => createElement(Profiler, { id: 'us-ticks', onRender: () => { commits++; } }, createElement(UsTickList, { quoteKey: KEY, contract, active }));
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const rowTexts = () => byId('us-tick-row').map(r => r.children.map(c => text(c as ReactTestInstance)));

async function mount(active?: boolean) {
    await act(async () => { view = create(el(active)); });
}
async function settle() {
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
async function flush() {
    await act(async () => { vi.advanceTimersByTime(US_TICK_LIST_FLUSH_MS); });
}
async function live(t: UsTickMeta) {
    await act(async () => { recordUsTick(t); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    m.loadHistory.mockReset().mockResolvedValue([]);
    m.retainQuote.mockReset().mockReturnValue(() => undefined);
    commits = 0;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetUsQuotesForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('美股成交明細', () => {
    it('歷史與即時去重：載入期間先到的即時列與歷史同價同量、時間差 ≤1 µs 視為同一筆；不同的即時列保留在最上面', async () => {
        let resolve!: (v: UsHistoryTick[]) => void;
        m.loadHistory.mockReturnValue(new Promise(r => { resolve = r; }));
        await mount();
        expect(m.loadHistory).toHaveBeenCalledWith(contract, 50, 'Tick');
        expect(m.retainQuote).toHaveBeenCalledWith(contract, 'Tick');

        const t0 = OPEN_MS * 1000 + 123_456;
        // 與歷史第 2 筆同價同量、差 1 µs（ns 經 JSON 只準到 ±1 µs）→ 去掉；差 2 µs 的另一筆 → 保留
        await live(meta(t0 + 1_000_001, '191.25', 100));
        await live(meta(t0 + 3_000_002, '191.30', 50));
        await flush();
        expect(byId('us-tick-row')).toHaveLength(2);

        await act(async () => { resolve([hist(t0, 191.2, 200, 2), hist(t0 + 1_000_000, 191.25, 100), hist(t0 + 2_000_000, 191.3, 50)]); });
        await settle();
        const rows = rowTexts();
        // 新到舊：09:30:03（即時，與歷史 09:30:02 差 1,000,002 µs，不同筆）、09:30:02、09:30:01（去重後只剩一筆）、09:30:00
        expect(rows.map(r => r[0])).toEqual(['09:30:03', '09:30:02', '09:30:01', '09:30:00']);
        expect(rows.map(r => r[1])).toEqual(['191.30', '191.30', '191.25', '191.20']);
        expect(rows[3]).toEqual(['09:30:00', '191.20', '200', '內']);
        expect(rows[0]![3]).toBe('外');
    });

    it('跨日：第一列不是美東今天、以及日期改變處各插一列日期；時間顯示美東 HH:MM:SS、量的單位是股', async () => {
        const h = HIST_BASE_MS * 1000;
        m.loadHistory.mockResolvedValue([hist(h, 190, 10), hist(h + 1_000_000, 190.5, 20)]);
        await mount();
        await settle();
        await live(meta(OPEN_MS * 1000, '191', 300));
        await flush();
        expect(byId('us-tick-day').map(n => text(n))).toEqual(['2026-11-27', '2026-11-26']);
        expect(rowTexts().map(r => r[0])).toEqual(['09:30:00', '15:59:59', '15:59:58']);
        // 日期列接在該日第一筆之前
        const items = view!.root.findAll(n => n.type === 'li').map(n => n.props['data-testid']);
        expect(items).toEqual(['us-tick-day', 'us-tick-row', 'us-tick-day', 'us-tick-row', 'us-tick-row']);
        const head = view!.root.findAll(n => typeof n.type === 'string' && n.props.className && text(n).includes('單量'));
        expect(text(head[0]!)).toContain('時間（美東）');
        expect(text(head[0]!)).toContain('單量（股）');
    });

    it('分頁切走（active=false）時不重繪；切回來一次寫入累積的列；第一次 active 前不掛載、不抓歷史', async () => {
        await mount(false);
        expect(m.loadHistory).not.toHaveBeenCalled();
        await act(async () => { view!.update(el(true)); });
        await settle();
        expect(m.loadHistory).toHaveBeenCalledTimes(1);
        await act(async () => { view!.update(el(false)); });
        const before = commits;
        for (let i = 0; i < 5; i++) await live(meta(OPEN_MS * 1000 + i * 1_000_000, '191', 1));
        await act(async () => { vi.advanceTimersByTime(US_TICK_LIST_FLUSH_MS * 5); });
        expect(commits).toBe(before);
        expect(byId('us-tick-row')).toHaveLength(0);
        await act(async () => { view!.update(el(true)); });
        expect(byId('us-tick-row')).toHaveLength(5);
        expect(m.loadHistory).toHaveBeenCalledTimes(1);
    });

    it('頁面在背景（document.hidden）時不排程重繪；回到前景（visibilitychange）一次寫入', async () => {
        const listeners = new Set<() => void>();
        const doc = {
            visibilityState: 'visible' as 'visible' | 'hidden',
            addEventListener: (_: string, l: () => void) => { listeners.add(l); },
            removeEventListener: (_: string, l: () => void) => { listeners.delete(l); },
        };
        vi.stubGlobal('document', doc);
        await mount();
        await settle();
        doc.visibilityState = 'hidden';
        await act(async () => { listeners.forEach(l => l()); });
        const before = commits;
        for (let i = 0; i < 3; i++) await live(meta(OPEN_MS * 1000 + i * 1_000_000, '191', 1));
        await act(async () => { vi.advanceTimersByTime(US_TICK_LIST_FLUSH_MS * 5); });
        expect(commits).toBe(before);
        expect(byId('us-tick-row')).toHaveLength(0);
        doc.visibilityState = 'visible';
        await act(async () => { listeners.forEach(l => l()); });
        expect(byId('us-tick-row')).toHaveLength(3);
    });

    it('即時列 100ms 合併重繪：連續多筆只重繪一次', async () => {
        await mount();
        await settle();
        const before = commits;
        for (let i = 0; i < 4; i++) await live(meta(OPEN_MS * 1000 + i * 1_000_000, '191', 1));
        expect(commits).toBe(before);
        await flush();
        expect(commits).toBe(before + 1);
        expect(byId('us-tick-row')).toHaveLength(4);
    });

    it('一般成交（Tick）不列零股、特殊條件成交（一般盤 updates_last=false）；量 0 的通知不列', async () => {
        await mount();
        await settle();
        await live(meta(OPEN_MS * 1000, '191', 5, { updatesLast: false }));
        await live(meta(OPEN_MS * 1000 + 1, '191', 0));
        await live(meta(OPEN_MS * 1000 + 2, '191.01', 100));
        await flush();
        expect(rowTexts().map(r => r[1])).toEqual(['191.01']);
    });

    it('舊 sidecar（UsHistoryUnavailable）：說明「這個伺服器版本沒有美股歷史行情」，仍列開啟後的逐筆；其他失敗可重試', async () => {
        m.loadHistory.mockRejectedValue(new UsHistoryUnavailable());
        await mount();
        await settle();
        expect(text(byId('us-tick-unavailable')[0]!)).toContain('這個伺服器版本沒有美股歷史行情');
        await live(meta(OPEN_MS * 1000, '191', 7));
        await flush();
        expect(byId('us-tick-row')).toHaveLength(1);

        await act(async () => view!.unmount());
        m.loadHistory.mockReset().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue([hist(HIST_BASE_MS * 1000, 190, 10)]);
        await mount();
        await settle();
        expect(byId('us-tick-error')).toHaveLength(1);
        await act(async () => { byId('us-tick-retry')[0]!.props.onClick(); });
        await settle();
        expect(byId('us-tick-row')).toHaveLength(1);
        expect(m.loadHistory).toHaveBeenCalledTimes(2);
    });
});

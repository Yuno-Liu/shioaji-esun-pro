// 交易圖表「我的成交」：圖例筆數、點選那一根的明細、待對帳與沒有成交時間的說明；標記交給桌面共用的圖層。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    trading: {} as Record<string, unknown>,
    live: true,
    env: 'base|simulation' as string | null,
    accounts: [] as unknown[],
}));
vi.mock('../../lib/trading-state', () => ({ useTradingState: () => m.trading }));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => m.live }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ accounts: m.accounts }) }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/protection-env', () => ({ currentProtectionEnv: () => m.env }));
vi.mock('../../lib/server-info-store', () => ({ subscribeServerInfo: () => () => undefined }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: vi.fn(), getCachedContract: () => undefined }));

import { createBarStore } from '../lib/chart-fill-view';
import { setPrivacyMoney } from '../../lib/privacy';
import { createReadoutStore, type ChartReadout } from '../lib/chart-readout';
import { ChartFills, type ChartFillsProps } from './chart-fills';

const contract = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', reference: 1070 } as unknown as ContractInfo;
const sino = { account_type: 'S', broker_id: '9A95', account_id: '1', person_id: '', username: '', signed: true };
const esun = { ...sino, broker_id: '8840', account_id: '2' };
const wall = (hhmm: string) => Date.parse(`2026-11-05T${hhmm}:00Z`) / 1000; // K 棒：牆鐘當 UTC
const at = (hhmmss: string) => Date.parse(`2026-11-05T${hhmmss}+08:00`) / 1000;
const bar = (hhmm: string) => ({ time: wall(hhmm), open: 1, high: 1, low: 1, close: 1, volume: 1 });
const deal = (seq: string, ts: number, price = 1085, quantity = 1) => ({ seq, price, quantity, ts });
function trade(id: string, account: typeof sino, deals: ReturnType<typeof deal>[], over: Record<string, unknown> = {}) {
    return {
        account, contract: { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null },
        order: { id, action: 'Buy', order_lot: 'Common', account },
        status: { deals, deal_quantity: deals.reduce((s, d) => s + d.quantity, 0), order_ts: at('09:00:00'), ...over },
    };
}
const state = (trades: unknown[], needsReconcile = false) => ({ trades, ordersSnapshotEnv: 'base|simulation', queries: { orders: { needsReconcile, reasons: [] } } });

let view: ReactTestRenderer | undefined;
let groups: { key: string; dimmed?: boolean; action: string; price: number }[] = [];
const timeScale = { timeToCoordinate: (t: number) => (t - wall('09:00')) / 60 * 4 }; // 每分鐘 4px
const series = { attachPrimitive: vi.fn((layer: { setGroups: (g: never) => void }) => {
    const original = layer.setGroups.bind(layer);
    layer.setGroups = (g: never) => { groups = g; original(g); };
}), detachPrimitive: vi.fn() };
const chart = { subscribeCrosshairMove: vi.fn(), unsubscribeCrosshairMove: vi.fn(), timeScale: () => timeScale };
const bars = createBarStore();
let readout = createReadoutStore();
let over: Partial<ChartFillsProps> = {};
const element = () => createElement(ChartFills, {
    chartRef: { current: chart as never }, seriesRef: { current: series as never }, bars, readout, contract, market: 'S', minutes: 1, anchorKind: null,
    colors: { up: '#f00', down: '#0f0', labelBg: '#000' } as never, ...over,
});
const text = (id: string): string | null => {
    const read = (n: ReactTestInstance | string): string => typeof n === 'string' ? n : n.children.map(c => read(c as ReactTestInstance | string)).join('');
    const found = view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
    return found.length ? read(found[0]!) : null;
};
async function render(trading: unknown) {
    m.trading = trading as Record<string, unknown>;
    await act(async () => { if (view) view.update(element()); else view = create(element()); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.live = true;
    m.env = 'base|simulation';
    m.accounts = [sino, esun];
    groups = [];
    over = {};
    readout = createReadoutStore();
    bars.publish([bar('09:01'), bar('09:02'), bar('09:10')]);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('ChartFills', () => {
    it('沒有這個商品的成交時不顯示任何東西', async () => {
        await render(state([]));
        expect(view!.toJSON()).toBeNull();
    });

    it('兩家券商的成交都標在對應的那一分鐘', async () => {
        await render(state([trade('a', sino, [deal('1', at('09:00:30'))]), trade('b', esun, [deal('2', at('09:01:30'), 1080, 2)])]));
        expect(groups.map(g => [g.action, g.price])).toEqual([['Buy', 1085], ['Buy', 1080]]);
        expect(text('chart-fill-legend')).toBe('我的成交 2 筆');
    });

    it('僅日盤：夜盤的成交不標（也不湊到日盤收盤那一根），圖例寫明只算日盤', async () => {
        const target = { exchange: 'TAIFEX', code: 'CDFL6', security_type: 'FUT', target_code: null };
        const txn = (id: string, ts: number, price: number) => ({ ...trade(id, sino, [deal(id, ts, price)]), contract: target });
        // 台積電期貨：日盤 13:45 收盤、夜盤 17:25 開盤
        const trades = [txn('1', at('13:44:30'), 1000), txn('2', at('13:45:01'), 1001), txn('3', at('17:25:01'), 1010), txn('4', at('20:00:00'), 1020)];
        const contract = { ...target, name: '台積電期貨', root: 'CDF', underlying_kind: 'S', reference: 1000 } as unknown as ContractInfo;
        bars.publish([bar('13:45'), bar('17:26'), bar('20:01')]);
        over = { contract, dayOnly: true };
        await render(state(trades));
        expect(groups).toHaveLength(1); // 兩筆都在 13:45 那一根
        expect(text('chart-fill-legend')).toBe('我的成交（僅日盤） 2 筆');
        over = { contract };
        await render(state(trades));
        expect(groups).toHaveLength(3);
        expect(text('chart-fill-legend')).toBe('我的成交 4 筆');
    });

    it('玉山沒有成交時間的成交不標在委託時間上，說明有幾筆不在圖上', async () => {
        await render(state([trade('b', esun, [deal('2', at('09:01:30')), deal('3', at('09:00:00'))])]));
        expect(groups).toHaveLength(1);
        expect(text('chart-fill-legend')).toBe('我的成交 1 筆 另 1 筆不在圖上');
    });

    it('點在附近（走勢一分鐘很窄）也列出那一根的成交；離太遠不列', async () => {
        await render(state([trade('a', sino, [deal('1', at('09:00:30')), deal('2', at('09:00:40'), 1085, 2), deal('3', at('09:00:50'), 1090)])]));
        expect(text('chart-fill-detail')).toBeNull();
        await act(async () => readout.set({ at: wall('09:02') } as ChartReadout));
        expect(text('chart-fill-detail')).toBe('我的成交 09:01買 3張 1,085買 1張 1,090');
        await act(async () => readout.set({ at: wall('09:10') } as ChartReadout));
        expect(text('chart-fill-detail')).toBeNull();
    });

    it('遮蔽金額：明細的數量遮蔽，價格照常', async () => {
        setPrivacyMoney(true);
        try {
            await render(state([trade('a', sino, [deal('1', at('09:00:30'), 1085, 3)])]));
            await act(async () => readout.set({ at: wall('09:01') } as ChartReadout));
            expect(text('chart-fill-detail')).toContain('買 •••••張 1,085');
        } finally {
            await act(async () => setPrivacyMoney(false));
        }
    });

    it('待對帳：保留上次確認的淡色標記並說明；不列明細', async () => {
        const trades = [trade('a', sino, [deal('1', at('09:00:30'))])];
        await render(state(trades));
        await act(async () => readout.set({ at: wall('09:01') } as ChartReadout));
        await render(state(trades, true));
        expect(groups.map(g => g.dimmed)).toEqual([true]);
        expect(text('chart-fill-legend')).toBe('我的成交 待對帳（顯示上次確認的標記）');
        expect(text('chart-fill-detail')).toBeNull();
    });

    it('成交數量和明細對不上：當成待對帳，不畫可能漏掉的成交', async () => {
        await render(state([trade('a', sino, [deal('1', at('09:00:30'))], { deal_quantity: 3 })]));
        expect(groups).toEqual([]);
        expect(text('chart-fill-legend')).toBe('我的成交 待對帳');
    });
});

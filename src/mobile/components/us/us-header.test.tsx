// 美股交易頁的報價摘要列（美股唯讀看盤第 2 期）：主價只取一般盤價、參考價一定帶標示、沒有資料顯示「—」。
// 情境：一般盤、盤前（昨收）、盤後、夜盤時段的盤後轉灰、只有快照、只有參考價、全無；統計格（開高低量參）與徽章（快照、暫停交易、
// 行情延遲）；美東時間。行情（useQuote）、美東時鐘與快照請求以替身取代。
// 時間以 Date.UTC 建立：2026-11-24 是 EST（UTC−5），10:15:30 美東＝15:15:30Z。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import type { SseTick } from '../../../lib/types/market';
import type { UsSnapshot } from '../../../lib/us/us-history';
import type { UsClock } from '../../../lib/us/us-session-view';

const D = '2026-11-24';
const PREV = '2026-11-23';

const m = vi.hoisted(() => ({
    tick: undefined as unknown,
    index: undefined as unknown,
    clock: { phase: 'regular', date: '2026-11-24', lastPost: '2026-11-23' } as UsClock,
    fetchSnap: vi.fn(),
    subscribed: [] as (string | null)[],
}));
vi.mock('../../../hooks/use-stream', () => ({
    useQuote: (code: string | null) => {
        m.subscribed.push(code);
        return code && (m.tick || m.index) ? { tick: m.tick, index: m.index } : undefined;
    },
}));
vi.mock('../../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => m.clock }));
vi.mock('../../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
}));
vi.mock('../../hooks/use-resume-gate', () => ({ useResumeGate: () => ({ resumeSeq: 0 }) }));

import { knownUsReference, recordUsTick, resetUsQuotesForTest } from '../../../lib/us/us-quotes';
import { US_SNAPSHOT_BADGE, UsQuoteHeader } from './us-header';

const apple = {
    region: 'US', exchange: 'NASDAQ', code: 'AAPL', security_type: 'STK', target_code: null, name: 'Apple', reference: 190,
    limit_up: 0, limit_down: 0, us_reference: '190', reference_date: PREV,
} as unknown as ContractInfo;

function usTick(over: Partial<SseTick> = {}, us: Partial<NonNullable<SseTick['us']>> = {}): SseTick {
    return {
        code: 'US:AAPL', date: D, time: '10:15:30.123456', open: '189', high: '192', low: '188', close: '193.50', volume: 1, total_volume: 1_234_567, tick_type: 1,
        ...over,
        us: { session: 'Regular', tradeDate: D, ts: Date.UTC(2026, 10, 24, 15, 15, 30), regular: '191.25', regularChg: '1.25', regularPct: '0.66', extClose: '', extHigh: '', extLow: '', ...us },
    } as unknown as SseTick;
}
function snapshot(over: Partial<UsSnapshot>): UsSnapshot {
    return {
        code: 'AAPL', exchange: 'NASDAQ', ts: Date.UTC(2026, 10, 24, 15, 0, 0), tradeDate: D, open: 189, high: 192, low: 188, close: 191,
        reference: 190, changePrice: 1, changeRate: 0.53, totalVolume: 52_000, buyPrice: null, sellPrice: null, buyVolume: null, sellVolume: null,
        session: 'Regular', lastPrice: 191, extClose: null, extHigh: null, extLow: null, ...over,
    };
}

let view: ReactTestRenderer | undefined;
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const text = (id: string) => (all(id)[0] ? textOf(all(id)[0]!) : null);
const stat = (k: string) => textOf(all(`us-trade-stat-${k}`)[0]!.findByType('dd'));
const stats = () => ['open', 'high', 'low', 'volume', 'reference'].map(stat);

async function render(contract: ContractInfo | null = apple, code = 'US:AAPL') {
    await act(async () => { view = create(createElement(UsQuoteHeader, { code, contract: contract ?? undefined })); });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.tick = undefined;
    m.index = undefined;
    m.clock = { phase: 'regular', date: D, lastPost: PREV };
    m.fetchSnap.mockReset().mockResolvedValue(null);
    m.subscribed.length = 0;
    resetUsQuotesForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetUsQuotesForTest();
    vi.unstubAllGlobals();
});

describe('美股報價摘要列', () => {
    it('一般盤：主價取一般盤 us.regular（不取 tick.close）、漲跌、統計格、美東時間；沒有快照徽章', async () => {
        m.tick = usTick();
        await render();
        expect(text('us-trade-last')).toBe('191.25');
        expect(text('us-trade-change')).toBe('▲1.25 (+0.66%)');
        expect(stats()).toEqual(['189.00', '192.00', '188.00', '123萬股', '190.00']);
        expect(all('us-trade-stats')[0]!.props['data-source']).toBe('tick');
        expect(text('us-trade-time')).toBe('美東 10:15:30');
        expect(all('us-trade-snapshot')).toHaveLength(0);
        expect(all('us-trade-ext')).toHaveLength(0);
        expect(m.subscribed).toContain('US:AAPL');
    });

    it('一般盤剛開、tick 還沒有開高低：用同一個交易日的快照補；不同交易日的快照不補', async () => {
        m.tick = usTick({ open: '189', high: '', low: '' });
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 14, 0, 0), high: 193, low: 187 }));
        await render();
        expect(stats().slice(0, 3)).toEqual(['189.00', '193.00', '187.00']);
        await act(async () => view?.unmount());
        m.fetchSnap.mockResolvedValue(snapshot({ tradeDate: PREV, ts: Date.UTC(2026, 10, 23, 21, 0, 0), high: 199, low: 180 }));
        await render();
        expect(stats().slice(0, 3)).toEqual(['189.00', '—', '—']);
    });

    it('盤前（昨收）：主價是前一日一般盤收盤並標「昨收」；開高低量「—」；盤前價在第二行；快照徽章', async () => {
        m.clock = { phase: 'pre', date: D, lastPost: PREV };
        // 08:00 EST＝13:00Z 的盤前快照：一般盤還沒開（open 0），close 是前一日收盤
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 13, 0, 0), open: 0, high: 0, low: 0, close: 190, changePrice: 0, changeRate: 0, session: 'PreMarket', extClose: 191.9, totalVolume: 5000 }));
        await render();
        expect(text('us-trade-last')).toBe('190.00');
        expect(text('us-trade-change')).toBe('昨收');
        expect(stats()).toEqual(['—', '—', '—', '—', '190.00']);
        expect(text('us-trade-ext')).toBe('盤前 191.90 +1.00%');
        expect(all('us-trade-ext')[0]!.props['data-us-ext']).toBe('PreMarket');
        expect(text('us-trade-snapshot')).toBe(US_SNAPSHOT_BADGE);
        expect(text('us-trade-time')).toBe('美東 08:00:00');
    });

    it('盤後：主價維持一般盤收盤；盤後價（對一般盤收盤的漲跌）在第二行', async () => {
        m.clock = { phase: 'post', date: D, lastPost: D };
        m.tick = usTick({ time: '16:30:00.000000' }, { session: 'AfterHours', ts: Date.UTC(2026, 10, 24, 21, 30, 0), extClose: '192.10', extHigh: '192.5', extLow: '191' });
        await render();
        expect(text('us-trade-last')).toBe('191.25');
        expect(text('us-trade-ext')).toBe('盤後 192.10 +0.44%');
        expect(all('us-trade-ext')[0]!.props['data-us-ext']).toBe('AfterHours');
        expect(text('us-trade-time')).toBe('美東 16:30:00');
    });

    it('夜盤時段（還沒有夜盤成交）：保留最後的盤後價並轉灰；只有快照時統計格用快照', async () => {
        m.clock = { phase: 'overnight', date: '2026-11-25', lastPost: D };
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 25, 0, 59, 0), close: 191.25, changePrice: 1.25, changeRate: 0.66, session: 'AfterHours', extClose: 192.1, totalVolume: 52_000 }));
        await render();
        expect(text('us-trade-last')).toBe('191.25');
        expect(text('us-trade-change')).toBe('▲1.25 (+0.66%)');
        expect(all('us-trade-ext')[0]!.props['data-us-ext']).toBe('closed');
        expect(text('us-trade-ext')).toBe('盤後 192.10 +0.44%（已收盤）');
        expect(text('us-trade-snapshot')).toBe(US_SNAPSHOT_BADGE);
        expect(stats()).toEqual(['189.00', '192.00', '188.00', '5.2萬股', '190.00']);
        expect(all('us-trade-stats')[0]!.props['data-source']).toBe('snapshot');
    });

    it('跨夜留著前一日盤後 tick、快照已是當日盤前：「參」取快照（與昨收一致），開高低量「—」，時間取快照', async () => {
        // 合約檔是 11-20（五）收盤 188、適用 11-23；tick 是 11-23 盤後 19:59 美東（11-24 00:59Z）；快照是 11-24 08:00 美東盤前
        const stale = { ...apple, us_reference: '188', reference_date: '2026-11-20' } as unknown as ContractInfo;
        m.clock = { phase: 'pre', date: D, lastPost: PREV };
        m.tick = usTick({ date: PREV, time: '19:59:00.000000', open: '187', high: '191', low: '186', total_volume: 900_000 },
            { session: 'AfterHours', tradeDate: PREV, ts: Date.UTC(2026, 10, 24, 0, 59, 0), regular: '190', regularChg: '2', regularPct: '1.06', extClose: '190.40', extHigh: '190.5', extLow: '189.8' });
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 13, 0, 0), open: 0, high: 0, low: 0, close: 190, reference: 190, changePrice: 0, changeRate: 0, session: 'PreMarket', extClose: 191.9, totalVolume: 5000 }));
        await render(stale);
        expect(text('us-trade-last')).toBe('190.00');
        expect(text('us-trade-change')).toBe('昨收');
        expect(stats()).toEqual(['—', '—', '—', '—', '190.00']);
        expect(all('us-trade-stats')[0]!.props['data-source']).toBe('snapshot');
        expect(text('us-trade-time')).toBe('美東 08:00:00');
    });

    it('同一個交易日、快照時間比 tick 新：統計格取快照', async () => {
        m.tick = usTick();
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 15, 20, 0), open: 189, high: 195, low: 187, totalVolume: 2_000_000 }));
        await render();
        expect(stats()).toEqual(['189.00', '195.00', '187.00', '200萬股', '190.00']);
        expect(all('us-trade-stats')[0]!.props['data-source']).toBe('snapshot');
        expect(text('us-trade-time')).toBe('美東 10:20:00');
    });

    it('只有參考價：價格欄是合約參考價並標「參考價」；開高低量「—」', async () => {
        await render();
        expect(text('us-trade-last')).toBe('190.00');
        expect(text('us-trade-change')).toBe('參考價');
        expect(stats()).toEqual(['—', '—', '—', '—', '190.00']);
        expect(all('us-trade-snapshot')).toHaveLength(0);
        expect(all('us-trade-stat-reference')[0]!.findByType('dt').props.title).toBe(`參考價（${PREV} 收盤）`);
    });

    it('全無：價格「—」、沒有漲跌、統計格全「—」、沒有時間', async () => {
        await render({ ...apple, us_reference: undefined, reference_date: undefined } as ContractInfo);
        expect(text('us-trade-last')).toBe('—');
        expect(all('us-trade-change')).toHaveLength(0);
        expect(stats()).toEqual(['—', '—', '—', '—', '—']);
        expect(all('us-trade-time')).toHaveLength(0);
    });

    it('合約載入前：不訂閱行情、不抓快照', async () => {
        await render(null);
        expect(m.subscribed.every(c => c === null)).toBe(true);
        expect(m.fetchSnap).not.toHaveBeenCalled();
        expect(text('us-trade-last')).toBe('—');
    });

    it('徽章：暫停交易；不再有行情新鮮度徽章（上游 v0.1.62 移除）', async () => {
        m.tick = usTick();
        recordUsTick({ key: 'US:AAPL', price: '191.25', session: 'Regular', ts: Date.UTC(2026, 10, 24, 15, 15, 30), volume: 1 });
        await render({ ...apple, trading_suspended: true } as ContractInfo);
        expect(text('us-trade-suspended')).toBe('暫停交易');
        expect(all('us-trade-fresh')).toHaveLength(0);
    });
});

describe('美股指數的報價摘要列（US:IND:COMP）', () => {
    const comp = { ...apple, code: 'COMP', security_type: 'IND', name: 'NASDAQ Composite', reference: 24000, us_reference: undefined, reference_date: undefined } as unknown as ContractInfo;
    const cells = ['open', 'high', 'low', 'reference'];

    it('報價取 quote.index；統計格沒有「量」；快照以 IND 合約抓', async () => {
        m.index = { code: 'US:IND:COMP', exchange: 'NASDAQ', date: D, time: '10:15:30.5', reference: '24000', open: '24010', high: '24100', low: '23990', close: '24063.3819' };
        await render(comp, 'US:IND:COMP');
        expect(m.subscribed).toContain('US:IND:COMP');
        expect(text('us-trade-last')).toBe('24,063.38');
        expect(text('us-trade-change')).toBe('▲63.38 (+0.26%)');
        expect(cells.map(stat)).toEqual(['24,010.00', '24,100.00', '23,990.00', '24,000.00']);
        expect(all('us-trade-stat-volume')).toHaveLength(0);
        expect(text('us-trade-time')).toBe('美東 10:15:30');
        expect(m.fetchSnap.mock.calls[0]![0]).toMatchObject({ code: 'COMP', security_type: 'IND' });
    });

    it('還沒有即時報價：用快照並標「快照」；參考價記在指數的鍵、不記到同代碼個股', async () => {
        m.fetchSnap.mockResolvedValue(snapshot({ code: 'COMP', open: 24010, high: 24100, low: 23990, close: 24050, changePrice: 50, reference: 24000 }));
        await render(comp, 'US:IND:COMP');
        expect(text('us-trade-last')).toBe('24,050.00');
        expect(all('us-trade-snapshot')).toHaveLength(1);
        expect(cells.map(stat)).toEqual(['24,010.00', '24,100.00', '23,990.00', '24,000.00']);
        expect([knownUsReference('US:IND:COMP', D), knownUsReference('US:COMP', D)]).toEqual(['24000', null]);
    });

    it('14:00 的舊報價留著、收盤後抓到較新的快照：價格、漲跌、統計格、時間都換成快照並標「快照」；之後有更新的報價再換回即時', async () => {
        m.index = { code: 'US:IND:COMP', exchange: 'NASDAQ', date: '2026/11/24', time: '14:00:00.115000', reference: '24000', open: '24010', high: '24100', low: '23990', close: '24050' };
        m.fetchSnap.mockResolvedValue(snapshot({ code: 'COMP', ts: Date.UTC(2026, 10, 24, 21, 0, 5), open: 24011, high: 24250, low: 23950, close: 24200, changePrice: 200, reference: 24000 }));
        await render(comp, 'US:IND:COMP');
        expect([text('us-trade-last'), text('us-trade-change'), text('us-trade-time')]).toEqual(['24,200.00', '▲200.00 (+0.83%)', '美東 16:00:05']);
        expect(cells.map(stat)).toEqual(['24,011.00', '24,250.00', '23,950.00', '24,000.00']);
        expect(all('us-trade-snapshot')).toHaveLength(1);

        m.index = { ...(m.index as object), time: '16:00:06.000000', close: '24201' };
        await act(async () => { view!.update(createElement(UsQuoteHeader, { code: 'US:IND:COMP', contract: { ...comp } })); });
        expect([text('us-trade-last'), text('us-trade-time')]).toEqual(['24,201.00', '美東 16:00:06']);
        expect(all('us-trade-snapshot')).toHaveLength(0);
    });

    it('都沒有：價格「—」，參考價用合約檔的', async () => {
        await render(comp, 'US:IND:COMP');
        expect(text('us-trade-last')).toBe('—');
        expect(cells.map(stat)).toEqual(['—', '—', '—', '24,000.00']);
    });
});

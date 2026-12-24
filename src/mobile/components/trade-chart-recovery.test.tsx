// 交易圖表歷史載入失敗後：即時成交不蓋掉「歷史沒有載入」的說明；券商連線恢復後自動重抓一次、不連續重打；
// 伺服器正常時的失敗只留「重新載入」；背景重抓失敗也說明少了最近一段。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ history: vi.fn(), health: vi.fn(), rev: 0, gate: { resumeSeq: 0 } }));
vi.mock('lightweight-charts', async () => ({
    ...(await import('../../components/chart-session.test-harness')).lwMock(), TrackingModeExitMode: { OnTouchEnd: 0 },
}));
vi.mock('../../lib/chart-history', () => ({ nextChartHistoryRevision: () => ++m.rev }));
vi.mock('../lib/chart-history-cache', () => ({ fetchMobileChartHistory: m.history }));
vi.mock('../../lib/stream', async original => (await import('../../components/chart-session.test-harness')).streamMock(await original<typeof import('../../lib/stream')>()));
vi.mock('../../lib/shioaji', async original => ({ ...(await original<typeof import('../../lib/shioaji')>()), fetchHealth: m.health }));
vi.mock('../../lib/api', async original => ({ ...(await original<typeof import('../../lib/api')>()), apiGet: async () => ({ connections: 1, bytes: 1, limit_bytes: 100, remaining_bytes: 99 }) }));
vi.mock('../hooks/use-resume-gate', () => ({ useResumeGate: () => m.gate }));
vi.mock('../../hooks/use-stream', () => ({ useQuote: () => undefined, useStreamStatus: () => 'live' }));
vi.mock('./chart-fills', () => ({ ChartFills: () => null }));

import { created, emitTick, kbars } from '../../components/chart-session.test-harness';
import { RECOVERY_POLL_MS } from '../../lib/chart-history-recovery';
import { EmptyAnswerError } from '../../lib/quote-quota';
import { resetBrokerRecoveryForTest } from '../lib/broker-recovery';
import { resetHistoryEntriesForTest } from '../lib/chart-history-freshness';
import type { ChartPeriod } from '../lib/chart-ranges';
import { GAP_TEXT, TradeChart } from './trade-chart';

const contract = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', limit_up: 1175, limit_down: 963, reference: 1070 } as unknown as ContractInfo;
const LOST = new Error('500 SolClient: NotReady, SessionNotEstablished');
const UP = { status: 'healthy', session_recovering: false };
const DOWN = { status: 'unhealthy', session_recovering: true };
const HISTORY = kbars([['2026-11-05T09:00', '2026-11-05T09:30', () => 1070]]);

let view: ReactTestRenderer | undefined;
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : text(c))).join('');
const all = () => text(view!.root);
const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const element = (period: ChartPeriod) => createElement(TradeChart, { code: '2330', contract, period, lines: [] });
async function render(period: ChartPeriod = '1m') {
    await act(async () => { view = create(element(period), { createNodeMock: () => ({ clientHeight: 300 }) }); });
    await wait(50);
}
/** 09:30 之後的成交；每筆差一秒 */
let second = 0;
async function trade(price = 1080) {
    second += 1;
    await act(async () => { emitTick({ code: '2330', date: '2026-11-05', time: `09:30:${String(second).padStart(2, '0')}`, close: String(price), volume: 1, total_volume: 1000 + second }); });
    await wait(600);
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.UTC(2026, 10, 5, 1, 30)); // 台北 09:30
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    m.history.mockReset();
    m.health.mockReset().mockResolvedValue(UP);
    m.gate = { resumeSeq: 0 };
    second = 0;
    created.length = 0;
    resetHistoryEntriesForTest();
    resetBrokerRecoveryForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    await vi.advanceTimersByTimeAsync(4 * RECOVERY_POLL_MS); // 讓等待恢復的迴圈結束，不留到下一個測試
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('歷史沒有載入', () => {
    it('即時成交進來後仍說明少了歷史、保留重新載入；券商恢復後自己補上，只多查一次', async () => {
        m.history.mockRejectedValueOnce(LOST).mockResolvedValue(HISTORY);
        m.health.mockResolvedValue(DOWN);
        await render();
        expect(all()).toContain('歷史資料載入失敗');
        await trade();
        expect(all()).not.toContain('歷史資料載入失敗'); // 圖上已有即時成交，不再蓋住
        expect(text(byId('chart-gap-note')[0]!)).toContain(GAP_TEXT.all);
        expect(text(byId('chart-gap-retry')[0]!)).toBe('重新載入');
        await wait(10 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(1); // 還沒恢復：不重打
        m.health.mockResolvedValue(UP);
        await wait(2 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(2);
        expect(byId('chart-gap-note')).toHaveLength(0);
        const drawn = created[0]!.setData.mock.calls.at(-1)![0] as { time: number }[];
        expect(drawn).toHaveLength(31); // 30 根歷史＋即時的那一根
        await wait(20 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(2);
    });

    it('恢復後又失敗：等下一次斷線恢復才再查，不連續重打', async () => {
        m.history.mockRejectedValue(LOST);
        await render();
        await wait(100 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(2);
        m.health.mockResolvedValue(DOWN);
        await wait(2 * RECOVERY_POLL_MS);
        m.health.mockResolvedValue(UP);
        await wait(100 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(3);
        expect(all()).toContain('歷史資料載入失敗');
    });

    it('逾時：問一次伺服器狀態，正常就不自動重抓；還在斷線才等恢復', async () => {
        m.history.mockRejectedValue(new Error('timeout'));
        await render();
        await wait(100 * RECOVERY_POLL_MS);
        expect([m.history.mock.calls.length, m.health.mock.calls.length]).toEqual([1, 1]);
        await act(async () => view!.unmount());
        m.history.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(HISTORY);
        m.health.mockResolvedValue(DOWN);
        await render('5m');
        expect(m.history).toHaveBeenCalledTimes(2);
        m.health.mockResolvedValue(UP);
        await wait(2 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(3);
        expect(all()).not.toContain('歷史資料載入失敗');
    });

    it('按重新載入：圖留著，載入中不能再按；失敗後說明還在，成功才消失', async () => {
        m.history.mockRejectedValue(new Error('timeout'));
        await render();
        await trade();
        let fail!: (e: Error) => void;
        m.history.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
        await act(async () => { byId('chart-gap-retry')[0]!.props.onClick(); });
        expect(all()).not.toContain('歷史資料載入失敗');
        expect(byId('chart-gap-retry')[0]!.props.disabled).toBe(true);
        await act(async () => { fail(new Error('timeout')); });
        await wait(50);
        expect(text(byId('chart-gap-note')[0]!)).toContain(GAP_TEXT.all);
        m.history.mockResolvedValue(HISTORY);
        await act(async () => { byId('chart-gap-retry')[0]!.props.onClick(); });
        await wait(50);
        expect(byId('chart-gap-note')).toHaveLength(0);
    });

    it('走勢：沒有歷史時不把這幾筆的高低當成當日最高最低，補上後才顯示', async () => {
        m.history.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(HISTORY);
        await render('line');
        await trade(1100);
        const legend = () => text(byId('chart-legend')[0]!);
        expect(legend()).not.toContain('最高');
        expect(created[0]!.priceLines.map(l => l.title)).not.toContain('最高');
        await act(async () => { byId('chart-gap-retry')[0]!.props.onClick(); });
        await wait(700);
        expect(legend()).toContain('最高');
    });

    it('流量用完：即時成交進來後說明原因，也說明圖上少了歷史；不問伺服器狀態', async () => {
        m.history.mockRejectedValue(new EmptyAnswerError('used'));
        await render();
        await trade();
        const note = text(byId('chart-quota-note')[0]!);
        expect(note).toContain(GAP_TEXT.all);
        expect(note).toMatch(/查詢流量已用完.*重新載入$/);
        expect(byId('chart-gap-note')).toHaveLength(0);
        expect(m.health).not.toHaveBeenCalled();
    });

    it('換商品或離開後恢復：不再查', async () => {
        m.history.mockRejectedValue(LOST);
        m.health.mockResolvedValue(DOWN);
        await render();
        await act(async () => view!.unmount());
        m.health.mockResolvedValue(UP);
        await wait(20 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(1);
    });
});

describe('最近一段沒有更新', () => {
    it('回前景的背景重抓失敗：圖留著並說明可能少一段；恢復後補上', async () => {
        m.history.mockResolvedValueOnce(HISTORY).mockRejectedValueOnce(LOST).mockResolvedValue(HISTORY);
        await render();
        expect(byId('chart-gap-note')).toHaveLength(0);
        m.health.mockResolvedValue(DOWN);
        m.gate = { resumeSeq: 1 };
        await act(async () => { view!.update(element('1m')); });
        await wait(50);
        expect(text(byId('chart-gap-note')[0]!)).toContain(GAP_TEXT.recent);
        m.health.mockResolvedValue(UP);
        await wait(2 * RECOVERY_POLL_MS);
        expect(m.history).toHaveBeenCalledTimes(3);
        expect(byId('chart-gap-note')).toHaveLength(0);
    });

    it('平常不多查：載入成功後不問伺服器狀態、不重抓', async () => {
        m.history.mockResolvedValue(HISTORY);
        await render();
        await trade();
        await wait(50 * RECOVERY_POLL_MS);
        expect([m.history.mock.calls.length, m.health.mock.calls.length]).toEqual([1, 0]);
    });
});

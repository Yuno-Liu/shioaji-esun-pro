// 面板的快照更新（lib/snapshot-feed.ts）：一次一個請求、間隔、背景與失敗時停止、收盤後停止
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ fetch: vi.fn(), quota: vi.fn() }));
vi.mock('../../lib/shioaji', () => ({ fetchSnapshots: m.fetch }));
vi.mock('../../lib/quote-quota', async importOriginal => {
    const real = await importOriginal<typeof import('../../lib/quote-quota')>();
    return {
        ...real,
        confirmEmpty: async (p: Promise<unknown[]>, empty: (v: unknown[]) => boolean) => {
            const v = await p;
            const q = empty(v) ? m.quota() : 'left';
            if (q !== 'left') throw new real.EmptyAnswerError(q);
            return v;
        },
    };
});

import { BATCH_MAX, closeSettled, createSnapshotFeed, GAP_MS, REQUEST_TIMEOUT_MS, type SnapshotFeed } from './snapshot-feed';

const at = (t: string) => Date.parse(`2026-12-25T${t}+08:00`);
const fut = (code: string) => ({ code, security_type: 'FUT', underlying_kind: 'S', underlying_code: '2330', target_code: null, exchange: 'TAIFEX' }) as unknown as ContractInfo;
const [A, B] = [fut('CDFA7'), fut('CDFB7')];
const stock = { code: '2330', security_type: 'STK', target_code: null, exchange: 'TSE' } as unknown as ContractInfo;
const reply = async (list: { code: string }[]) => list.map(c => ({ code: c.code, close: 1 }));
const sent = () => m.fetch.mock.calls.map(([list]) => (list as { code: string }[]).map(c => c.code));
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let feed: SnapshotFeed;

beforeEach(() => {
    vi.useFakeTimers({ now: at('10:00:00') });
    m.fetch.mockReset().mockImplementation(reply);
    m.quota.mockReset().mockReturnValue('left');
    feed = createSnapshotFeed();
});
afterEach(() => {
    feed.stop();
    vi.useRealTimers();
});

describe('更新', () => {
    it('沒有開著時不查；開著時合成一個請求，之後每 10 秒一次', async () => {
        feed.want([A, B], 10_000);
        await wait(30_000);
        expect(sent()).toEqual([]);
        feed.setActive(true);
        await wait(9_000);
        expect(sent()).toEqual([['CDFA7', 'CDFB7']]);
        await wait(2_000);
        expect(sent()).toHaveLength(2);
        expect(feed.getState().answers.get('CDFA7')!.snapshot).toMatchObject({ close: 1 });
    });

    it('請求還沒回來時不送第二個；新出現的只查沒有價格的，和上一個請求至少隔 1 秒', async () => {
        let release!: (v: unknown) => void;
        m.fetch.mockImplementationOnce(() => new Promise(r => { release = r; }));
        feed.want([A], 10_000);
        feed.setActive(true);
        feed.want([A, B], 10_000);
        await wait(5_000);
        expect(sent()).toEqual([['CDFA7']]);
        release([{ code: 'CDFA7', close: 1 }]);
        await wait(0);
        expect(sent()).toEqual([['CDFA7'], ['CDFB7']]);
        feed.want([fut('X'), A], 10_000);
        await wait(GAP_MS - 100);
        expect(sent()).toHaveLength(2);
        await wait(200);
        expect(sent()[2]).toEqual(['X']);
    });

    it('回覆裡沒有的那一檔記成沒有查到，不會一直重查', async () => {
        m.fetch.mockImplementation(async () => [{ code: 'CDFA7', close: 1 }]);
        feed.want([A, B], 10_000);
        feed.setActive(true);
        await wait(5_000);
        expect(sent()).toHaveLength(1);
        expect(feed.getState().answers.get('CDFB7')).toMatchObject({ snapshot: null });
    });

    it('收盤後查到一次收盤後的結果就停；隔天開盤又開始', async () => {
        vi.setSystemTime(at('13:44:55'));
        feed.want([A], 10_000);
        feed.setActive(true);
        await wait(3 * 60_000);
        const n = sent().length;
        expect(n).toBeGreaterThan(6);
        expect(feed.getState().askedAt).toBeGreaterThanOrEqual(at('13:46:00'));
        await wait(30 * 60_000);
        expect(sent()).toHaveLength(n);
    });

    it('有夜盤的股票期貨：晚上照常更新，重新打開時舊價先拿掉；沒有夜盤的不查', async () => {
        const noNight = fut('DHFA7');
        vi.setSystemTime(at('20:00:00'));
        feed.want([A, noNight, stock], 10_000);
        feed.setActive(true);
        await wait(11_000);
        expect(sent()).toEqual([['CDFA7', 'DHFA7', '2330'], ['CDFA7']]);
        feed.setActive(false);
        vi.setSystemTime(at('23:00:00'));
        feed.setActive(true);
        expect([...feed.getState().answers.keys()]).toEqual(['DHFA7', '2330']);
        // 05:00 收盤後 1 分鐘再停
        vi.setSystemTime(Date.parse('2026-12-26T04:59:55+08:00'));
        await wait(3 * 60_000);
        expect(closeSettled(A, feed.getState().askedAt!)).toBe(true);
        const n = sent().length;
        await wait(60 * 60_000);
        expect(sent()).toHaveLength(n);
    });

    it('查過之後整個時段過去了才回來：之前收盤的結果不是最後的，拿掉重查', async () => {
        for (const [c, first, back] of [[A, '14:00:00', '2026-12-26T06:00:00'], [stock, '07:30:00', '2026-12-25T15:00:00']] as const) {
            const own = createSnapshotFeed();
            vi.setSystemTime(at(first));
            own.want([c], 10_000);
            own.setActive(true);
            await wait(0);
            own.setActive(false);
            vi.setSystemTime(Date.parse(`${back}+08:00`));
            m.fetch.mockClear();
            own.setActive(true);
            expect(own.getState().answers.has(c.code)).toBe(false);
            await wait(60_000);
            expect(sent()).toHaveLength(1);
            own.stop();
        }
    });

    it('暫緩收盤（13:33 才成交）：收盤 1 分鐘後停，13:35 再查最後一次', async () => {
        m.fetch.mockImplementation(async () => [{ code: '2330', close: Date.now() >= at('13:33:00') ? 2130 : 2120 }]);
        vi.setSystemTime(at('13:29:55'));
        feed.want([stock], 10_000);
        feed.setActive(true);
        await wait(80_000);
        const n = sent().length;
        const asked = feed.getState().askedAt!;
        expect(asked).toBeGreaterThanOrEqual(at('13:31:00'));
        expect(closeSettled(stock, asked)).toBe(false);
        vi.setSystemTime(at('13:34:40'));
        // 等收盤那一筆時，捲動不會把畫面上的價格拿掉、也不會提早再查
        feed.want([stock], 10_000);
        await wait(5_000);
        expect(sent()).toHaveLength(n);
        expect(feed.getState().answers.get('2330')!.snapshot).toMatchObject({ close: 2120 });
        await wait(30_000);
        expect(sent()).toHaveLength(n + 1);
        expect(feed.getState().answers.get('2330')!.snapshot).toMatchObject({ close: 2130 });
        expect(closeSettled(stock, feed.getState().askedAt!)).toBe(true);
        await wait(60 * 60_000);
        expect(sent()).toHaveLength(n + 1);
    });

    it('剛開盤或剛收盤時查的，收盤後很久才回來：舊價先拿掉再查', async () => {
        for (const first of ['09:00:20', '13:32:00']) {
            const own = createSnapshotFeed();
            vi.setSystemTime(at(first));
            own.want([stock], 10_000);
            own.setActive(true);
            await wait(0);
            own.setActive(false);
            vi.setSystemTime(at('15:00:00'));
            m.fetch.mockClear();
            own.setActive(true);
            expect(own.getState().answers.has('2330')).toBe(false);
            await wait(60_000);
            expect(sent()).toHaveLength(1);
            own.stop();
        }
    });
});

describe('停止與失敗', () => {
    it('背景時不查；停太久再回來，盤中的舊價先拿掉再查', async () => {
        feed.want([A], 10_000);
        feed.setActive(true);
        await wait(0);
        feed.setActive(false);
        await wait(120_000);
        expect(sent()).toHaveLength(1);
        let release!: (v: unknown) => void;
        m.fetch.mockImplementationOnce(() => new Promise(r => { release = r; }));
        feed.setActive(true);
        expect(feed.getState().answers.has('CDFA7')).toBe(false);
        release([{ code: 'CDFA7', close: 2 }]);
        await wait(0);
        expect(feed.getState().answers.get('CDFA7')!.snapshot).toMatchObject({ close: 2 });
    });

    it('失敗後不自動重試，舊價保留；按重試或回到前景才再查', async () => {
        feed.want([A], 10_000);
        feed.setActive(true);
        await wait(0);
        m.fetch.mockRejectedValue(new Error('500'));
        await wait(10_000);
        expect(feed.getState().error).toContain('已停止更新');
        await wait(120_000);
        expect(sent()).toHaveLength(2);
        expect(feed.getState().answers.has('CDFA7')).toBe(true);
        feed.retry();
        await wait(0);
        expect(sent()).toHaveLength(3);
        m.fetch.mockImplementation(reply);
        feed.setActive(false);
        feed.setActive(true);
        await wait(GAP_MS);
        expect(feed.getState().error).toBeNull();
    });

    it('流量用完：說明原因，回到前景也不再查', async () => {
        m.fetch.mockResolvedValue([]);
        m.quota.mockReturnValue('used');
        feed.want([A], 10_000);
        feed.setActive(true);
        await wait(0);
        expect(feed.getState().error).toContain('流量已用完');
        feed.setActive(false);
        feed.setActive(true);
        await wait(60_000);
        expect(sent()).toHaveLength(1);
    });

    it('太久沒有回應算失敗；關掉之後才到的結果不用', async () => {
        m.fetch.mockImplementationOnce(() => new Promise(() => undefined));
        feed.want([A], 10_000);
        feed.setActive(true);
        await wait(REQUEST_TIMEOUT_MS);
        expect(feed.getState().error).toContain('沒有查到');
        let release!: (v: unknown) => void;
        m.fetch.mockImplementationOnce(() => new Promise(r => { release = r; }));
        feed.retry();
        feed.stop();
        release([{ code: 'CDFA7', close: 9 }]);
        await wait(0);
        expect(feed.getState().answers.size).toBe(0);
    });
});

describe('整批查一次（成交量排序）', () => {
    it('畫面上的先查，再查整批；被新的一批取代時舊的回 false', async () => {
        feed.want([A], 10_000);
        feed.setActive(true);
        const first = feed.loadAll([A, B]);
        const second = feed.loadAll([B]);
        await wait(GAP_MS);
        await expect(first).resolves.toBe(false);
        await expect(second).resolves.toBe(true);
        expect(sent()).toEqual([['CDFA7'], ['CDFB7']]);
    });

    it('等待中取消：不再送出', async () => {
        let release!: (v: unknown) => void;
        m.fetch.mockImplementationOnce(() => new Promise(r => { release = r; }));
        feed.want([A], 10_000);
        feed.setActive(true);
        const volumes = feed.loadAll([A, B]);
        feed.cancelBulk();
        await expect(volumes).resolves.toBe(false);
        release([{ code: 'CDFA7', close: 1 }]);
        await wait(5_000);
        expect(sent()).toEqual([['CDFA7']]);
    });

    it('超過上限或已經停止更新：不送', async () => {
        feed.setActive(true);
        await expect(feed.loadAll(Array.from({ length: BATCH_MAX + 1 }, (_, i) => fut(`F${i}`)))).resolves.toBe(false);
        m.fetch.mockRejectedValue(new Error('x'));
        const failed = feed.loadAll([A]);
        await wait(0);
        await expect(failed).resolves.toBe(false);
        await expect(feed.loadAll([A])).resolves.toBe(false);
        expect(sent()).toHaveLength(1);
    });
});

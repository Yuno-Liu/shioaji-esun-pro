// @vitest-environment node
// 停損不可無聲失效：真正的核心、真正的 HTTP，只有 sidecar 與時鐘是假的。
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiRequest, ApiResponse, ApiRoute, CoreInput, PlanInput, PlanView } from '../core/model';
import { ACCOUNT_KEY, priceInput, Rig, type RigOptions } from '../testing/rig';
import { openSse } from './sse';

let rig: Rig;
let inputs: CoreInput[] = [];
const watchInputs = () => {
    inputs = [];
    const { host } = rig.engine;
    const step = host.step.bind(host);
    host.step = input => { inputs.push(input); return step(input); };
};
const start = async (options: RigOptions = {}) => {
    rig = await Rig.create(options);
    rig.hold('2330', 5_000);
    rig.hold('2317', 5_000);
    rig.sidecar.stock('2317', 200);
    await rig.boot();
    await rig.serve();
};
afterEach(async () => { await rig?.close(); });

const HOUR = 3_600_000;
/** 2026-12-23 起第 day 天的台北時間 */
const when = (hour: number, minute = 0, day = 0) => Date.UTC(2026, 11, 23 + day, hour - 8, minute);
/** 快轉到指定時間；中間以 5 分鐘一步，心跳照常 */
const goto = async (at: number) => {
    while (rig.clock.now() < at) {
        await rig.clock.sleep(Math.min(5 * 60_000, at - rig.clock.now()));
        rig.sidecar.heartbeat();
        await rig.settle();
    }
};
/** 逐秒走，引擎的核對與計時都照常 */
const run = async (ms: number) => { for (let t = 0; t < ms; t += 5_000) { await rig.clock.advance(Math.min(5_000, ms - t)); rig.sidecar.heartbeat(); await new Promise(r => { setTimeout(r, 2); }); } };
const input = (over: Partial<Parameters<typeof priceInput>[0]> = {}, change: Partial<PlanInput> = {}): PlanInput => ({ ...priceInput({ accountKey: ACCOUNT_KEY, ...over }), ...change });
const until = { validity: { kind: 'date', date: '2026-12-31', session: 'day' } } as const;
const placed = () => rig.sidecar.placed.map(p => [p.code, p.price]);
const status = (id: string) => { const { status: s, reason } = rig.plan(id); return [s, reason]; };

async function api<R extends ApiRoute>(route: R, id: string, body?: ApiRequest<R>) {
    const [method, target] = route.split(' ') as [string, string];
    const r = await rig.call(method, target.replace(':id', encodeURIComponent(id)), { body });
    return { status: r.status, error: r.json.error as { code: string; message: string; detail?: { reason?: string } } | undefined, body: r.json as unknown as ApiResponse<R> };
}

describe('1 跨夜的停損', () => {
    it('午夜換日、合約 08:40 才更新、08:22 維護：開盤第一筆穿價直接送出', async () => {
        await start({ at: when(13, 34) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await run(130_000);
        expect(rig.plan(plan.id).lastClose).toEqual({ date: '2026-12-23', price: 1_000 });
        await goto(when(0, 1, 1));
        await run(5_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        await goto(when(8, 22, 1));
        rig.sidecar.maintenance('2026-12-24T00:22:00Z');
        await run(60_000);
        await goto(when(8, 40, 1));
        Object.assign(rig.sidecar.stocks.get('2330')!, { updateDate: '2026-12-24' });
        await run(90_000);
        await goto(when(8, 59, 1));
        await run(60_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([['2330', 940]]);
    }, 20_000);

    it('盤中停止監看、晚上再建立停損：記的是真正收盤，隔天開盤穿價照送', async () => {
        await start({ at: when(10, 30) });
        const first = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        expect((await api('POST /cond/v1/plans/:id/cancel', first.id, { rev: rig.plan(first.id).rev })).status).toBe(200);
        await goto(when(23, 45));
        // 停止監看後行情繼續走，收在 990
        rig.sidecar.stock('2330', 990);
        Object.assign(rig.sidecar.stocks.get('2330')!, { tradedAt: { date: '2026-12-23', time: '13:30:00' } });
        const plan = await rig.arm(input({}, until));
        await run(10_000);
        expect(rig.plan(plan.id).lastClose).toEqual({ date: '2026-12-23', price: 990 });
        await goto(when(8, 40, 1));
        Object.assign(rig.sidecar.stocks.get('2330')!, { reference: 990, updateDate: '2026-12-24' });
        await goto(when(8, 59, 1));
        await run(65_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([['2330', 940]]);
    }, 20_000);

    /** 隔天開盤前後照常更新合約，回傳開盤時的狀態 */
    const nextOpen = async (id: string, reference: number) => {
        await goto(when(8, 40, 1));
        Object.assign(rig.sidecar.stocks.get('2330')!, { reference, updateDate: '2026-12-24' });
        await goto(when(8, 59, 1));
        await run(65_000);
        return status(id);
    };

    it('斷線跨過收盤：晚上建立的停損不沿用斷線前的成交價', async () => {
        await start({ at: when(13, 20) });
        await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await goto(when(13, 28));
        const release = rig.sidecar.hold('/api/v1/stream/data');
        rig.sidecar.dropStreams();
        await goto(when(13, 40));
        rig.sidecar.stock('2330', 990);
        release();
        await goto(when(23, 45));
        const plan = await rig.arm(input({}, until));
        await run(10_000);
        expect(rig.plan(plan.id).lastClose).toEqual({ date: '2026-12-23', price: 990 });
        expect(await nextOpen(plan.id, 990)).toEqual(['armed', null]);
    }, 20_000);

    it.each([['收盤撮合後才第一次監看', 13, 32], ['建立後到收盤都沒有成交的冷門股', 11, 0]] as const)('%s：照樣記下收盤，隔天不誤停', async (_name, hour, minute) => {
        await start({ at: when(hour, minute) });
        const plan = await rig.arm(input({}, until));
        await goto(when(13, 40));
        expect(rig.plan(plan.id).lastClose).toEqual({ date: '2026-12-23', price: 1_000 });
        expect(await nextOpen(plan.id, 1_000)).toEqual(['armed', null]);
    }, 20_000);

    it('收盤價一時讀不到：之後再讀，不記錯的價格', async () => {
        await start({ at: when(13, 20) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        rig.sidecar.failSnapshots = true;
        await goto(when(13, 50));
        expect(rig.plan(plan.id).lastClose).toBeNull();
        rig.sidecar.stock('2330', 990);
        rig.sidecar.failSnapshots = false;
        await goto(when(14, 0));
        expect(rig.plan(plan.id).lastClose).toEqual({ date: '2026-12-23', price: 990 });
    }, 20_000);

    it('跨週末的停損：週六、週日不記收盤，也不停止監看', async () => {
        // 2026-12-25 為週五
        await start({ at: when(13, 34, 2) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await run(130_000);
        const friday = rig.plan(plan.id).lastClose;
        expect(friday).toEqual({ date: '2026-12-25', price: 1_000 });
        for (const day of [3, 4]) {
            await goto(when(13, 45, day));
            expect([...status(plan.id), rig.plan(plan.id).lastClose]).toEqual(['armed', null, friday]);
        }
        await goto(when(8, 40, 5));
        Object.assign(rig.sidecar.stocks.get('2330')!, { reference: 1_000, updateDate: '2026-12-28' });
        await goto(when(8, 59, 5));
        await run(65_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([['2330', 940]]);
    }, 60_000);

    it('讀不到快照：等你確認的停損仍可確認', async () => {
        await start();
        const plan = await rig.arm(input({ onFire: 'ask' }));
        await rig.trade('2330', 940);
        await rig.until(() => rig.plan(plan.id).status === 'needsConfirm');
        rig.sidecar.failSnapshots = true;
        const offer = await api('POST /cond/v1/plans/:id/confirm-offer', plan.id, { rev: rig.plan(plan.id).rev });
        expect(offer.status).toBe(200);
        const reply = api('POST /cond/v1/plans/:id/confirm', plan.id, { confirmDigest: offer.body.confirmDigest });
        for (let i = 0; i < 40; i++) { await new Promise(r => { setTimeout(r, 2); }); await rig.clock.advance(200); }
        expect((await reply).status).toBe(200);
        expect(placed()).toEqual([['2330', 940]]);
    });

    it('讀不到最新報價時不建立條件', async () => {
        await start();
        rig.sidecar.failSnapshots = true;
        const r = await rig.call('POST', '/cond/v1/drafts', { body: { requestId: 'r1', plans: [input()], group: 'none', replaces: null } });
        expect((r.json.error as { code: string }).code).toBe('FEED_UNAVAILABLE');
    });

    const overnight = async (down: number, up: number) => {
        await start({ at: when(13, 34) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await run(130_000);
        await goto(when(14, 1));
        await run(120_000);
        if (down < rig.clock.now()) throw new Error('時間');
        await goto(down);
        await rig.api!.close();
        rig.kill();
        await rig.clock.sleep(up - rig.clock.now());
        rig.sidecar.stock('2330', 1_000);
        Object.assign(rig.sidecar.stocks.get('2330')!, { updateDate: '2026-12-24', tradedAt: { date: '2026-12-23', time: '13:30:00' } });
        await rig.boot();
        await goto(when(9, 0, 1));
        await run(5_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        return plan.id;
    };

    it('收盤後到開盤前重啟：開盤穿價照送', async () => {
        await overnight(when(20), when(6, 0, 1));
        expect(placed()).toEqual([['2330', 940]]);
    });

    it('停機跨過開盤，中間又重啟一次：仍先問', async () => {
        await start({ at: when(10) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await run(10_000);
        rig.kill();
        await rig.clock.sleep(4 * HOUR);
        // sidecar 還沒好，引擎再重啟一次
        const release = rig.sidecar.hold('/api/v1/auth/accounts');
        await rig.boot({ running: false });
        rig.kill();
        release();
        await rig.clock.sleep(10 * 60_000);
        await rig.boot();
        rig.sidecar.stock('2330', 1_000);
        Object.assign(rig.sidecar.stocks.get('2330')!, { reference: 940, updateDate: '2026-12-24' });
        await goto(when(9, 0, 1));
        await run(5_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([]);
        expect(rig.plan(plan.id).status).not.toBe('armed');
    });
});

describe('斷線後以買賣價計算的限價', () => {
    const byBid = () => {
        const plan = input();
        return { ...plan, action: { ...plan.action, price: { kind: 'limitOffset' as const, base: 'bid1' as const, ticks: -3 } } };
    };
    const reconnect = async () => {
        await start();
        const plan = await rig.arm(byBid());
        const { quoteTime } = await import('../testing/rig');
        rig.sidecar.book('2330', [[999, 50]], [[1_001, 60]], quoteTime(rig.clock.now()));
        await rig.trade('2330', 1_000);
        rig.sidecar.dropStreams();
        await rig.settle();
        // 斷線期間大跌
        rig.sidecar.stock('2330', 940);
        return plan;
    };

    it('用重讀到的買價，不用斷線前的', async () => {
        await reconnect();
        await run(15_000);
        expect(placed()).toEqual([['2330', 936]]);
    });

    it('斷線期間讀到的買價，恢復後不沿用', async () => {
        await start();
        await rig.arm(byBid());
        const { facts, feed } = rig.engine;
        const { step } = feed['deps'];
        const contract = rig.plan(Object.keys(rig.engine.host.engine.plans)[0]!).contract;
        const gap = { kind: 'subscription' as const, from: rig.clock.now(), to: null };
        step({ type: 'gapOpened', now: rig.clock.now(), contract, gap });
        await facts.refreshQuotes([contract]);
        expect(facts.quote('2330')!.bid1).toBe(999);
        await rig.clock.advance(100);
        step({ type: 'gapClosed', now: rig.clock.now(), contract, gap: { ...gap, to: rig.clock.now() } });
        expect(facts.quote('2330')!.bid1).toBeNull();
    });

    it('快照等待中先收到新的五檔：不被較舊的快照蓋掉', async () => {
        await start();
        await rig.arm(byBid());
        const { quoteTime } = await import('../testing/rig');
        const { facts } = rig.engine;
        const contract = rig.plan(Object.keys(rig.engine.host.engine.plans)[0]!).contract;
        const release = rig.sidecar.hold('/api/v1/data/snapshots');
        const reading = facts.refreshQuotes([contract]);
        await rig.clock.advance(50);
        rig.sidecar.book('2330', [[960, 50]], [[961, 60]], quoteTime(rig.clock.now()));
        await rig.until(() => facts.quote('2330')!.bid1 === 960);
        release();
        await reading;
        expect(facts.quote('2330')).toMatchObject({ bid1: 960, ask1: 961 });
    });

    it('讀不到買價：先問，不送出舊價算出的賣單', async () => {
        const plan = await reconnect();
        rig.sidecar.failSnapshots = true;
        await run(10_000);
        // 恢復後先收到成交，五檔還沒來
        await rig.trade('2330', 940);
        // rig.trade 會順便改快照的買賣價；快照仍讀不到
        await run(5_000);
        expect(placed()).toEqual([]);
        expect(rig.plan(plan.id).status).toBe('needsConfirm');
    });
});

describe('2 庫存讀取很慢', () => {
    const POSITIONS = '/api/v1/portfolio/position_unit';

    it('進場不讀也不等庫存', async () => {
        await start();
        const plan = await rig.arm(input({ intent: 'entry' }));
        await rig.trade('2330', 1_000);
        rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(status(plan.id)[0]).toBe('firing');
        expect(placed()).toHaveLength(1);
    });

    it('出場：最多等 3 秒，之後用當天最近一次的庫存照送，只送一次', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        const release = rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(2_500);
        expect(placed()).toEqual([]);
        await rig.clock.advance(1_500);
        expect(placed()).toHaveLength(1);
        // 晚到的庫存照樣採用，但不會再送
        release();
        await run(10_000);
        expect(placed()).toHaveLength(1);
        expect(rig.intents(plan.id)).toHaveLength(1);
    });

    /** 每次庫存查詢都要 ms 才回；內容是回覆當下的 */
    const slowly = (ms: number) => { rig.sidecar.delay = path => (path === POSITIONS ? new Promise(r => { rig.clock.after(ms, r); }) : undefined); };
    /** 使用者在別處掛的賣單 */
    const manualSell = (quantity: number) => ({
        contract: { security_type: 'STK', exchange: 'TSE', code: '2330' },
        order: { id: 'm1', seqno: 'm1', ordno: 'M1', action: 'Sell', price: 1_100, quantity, order_type: 'ROD', price_type: 'LMT', order_lot: 'Common', order_cond: 'Cash', custom_field: '' },
        status: { id: 'm1', status: 'Submitted', status_code: '0000', order_quantity: quantity, deal_quantity: 0, cancel_quantity: 0, deals: [], order_datetime: '2026-12-23 10:00:00' },
    }) as never as (typeof rig.sidecar.trades)[number];

    it('等庫存時手動掛出賣單：重讀委託清單，合計不超過庫存', async () => {
        await start();
        await rig.arm(input({ quantity: 5 }));
        await rig.trade('2330', 1_000);
        rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        rig.sidecar.trades.push(manualSell(5));
        await rig.clock.advance(5_000);
        expect(placed()).toEqual([]);
    });

    it.each([1_200, 1_600, 1_900, 2_600])('庫存突然變 0、每次都要 %i 毫秒才回：等再確認，不用舊庫存賣出', async ms => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        rig.sidecar.positions = rig.sidecar.positions.filter(p => p.code !== '2330');
        slowly(ms);
        await rig.trade('2330', 940);
        await run(20_000);
        expect(placed()).toEqual([]);
        expect(rig.plan(plan.id).status).not.toBe('firing');
    });

    it('讀了很久而且途中有成交：不採用，不會重複扣除', async () => {
        await start();
        await rig.arm(input({}, { action: { ...input().action, quantity: 'allClosable' } }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        const release = rig.sidecar.hold(POSITIONS);
        void rig.engine.refreshPortfolio();
        await rig.clock.advance(1_000);
        const mine = manualSell(2);
        rig.sidecar.trades.push(mine);
        rig.sidecar.fill(mine, 2);
        rig.sidecar.dealEvent(mine, 2, 'manual');
        await new Promise(r => { setTimeout(r, 10); });
        await rig.clock.advance(1_500);
        rig.hold('2330', 3_000);
        release();
        await new Promise(r => { setTimeout(r, 10); });
        rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(5_000);
        expect(rig.sidecar.placed.map(p => p.quantity)).toEqual([3]);
    });

    it('較早開始的讀取晚回來：不會把已排除的內容帶回來', async () => {
        await start();
        await rig.arm(input({}, { action: { ...input().action, quantity: 'allClosable' } }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        const waits = [9_000, 5_000];
        rig.sidecar.delay = path => (path === POSITIONS ? new Promise(r => { rig.clock.after(waits.shift() ?? 60_000, r); }) : undefined);
        void rig.engine.refreshPortfolio();
        await rig.clock.advance(100);
        void rig.engine.portfolioFor([], { exact: true });
        await rig.clock.advance(3_900);
        const mine = manualSell(2);
        rig.sidecar.trades.push(mine);
        rig.sidecar.fill(mine, 2);
        rig.hold('2330', 3_000);
        rig.sidecar.dealEvent(mine, 2, 'manual');
        await new Promise(r => { setTimeout(r, 10); });
        await rig.clock.advance(6_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(5_000);
        expect(rig.sidecar.placed.map(p => p.quantity)).toEqual([3]);
    });

    it.each(['等 /info 時', '第一次讀不到委託清單時'])('%s手動掛出賣單：合計不超過庫存', async name => {
        const info = name === '等 /info 時';
        await start();
        await rig.arm(input({ quantity: 5 }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        const release = rig.sidecar.hold(info ? '/api/v1/info' : '/api/v1/order/trades');
        if (!info) rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_200);
        const mine = manualSell(5);
        rig.sidecar.trades.push(mine);
        if (info) {
            rig.sidecar.orderEvent(mine);
            await new Promise(r => { setTimeout(r, 10); });
            await rig.clock.advance(500);
        }
        release();
        await rig.clock.advance(8_000);
        expect(placed()).toEqual([]);
    });

    it('較早開始的券商對帳晚回來：不會蓋掉剛掛出的賣單', async () => {
        await start();
        await rig.arm(input({ quantity: 5 }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        rig.sidecar.listAtStart = true;
        rig.sidecar.delay = (_, body) => (body.refresh === true ? new Promise(r => { rig.clock.after(3_400, r); }) : undefined);
        void rig.engine['readOrders'](true);
        await rig.clock.advance(500);
        rig.sidecar.hold(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        const mine = manualSell(5);
        rig.sidecar.trades.push(mine);
        rig.sidecar.orderEvent(mine);
        await new Promise(r => { setTimeout(r, 10); });
        await rig.clock.advance(8_000);
        expect(placed()).toEqual([]);
    });

    it('漏接回報、只有券商對帳看得到的賣單：照樣算進去', async () => {
        await start();
        await rig.arm(input({ quantity: 5 }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        // sidecar 的快取沒有這筆，向券商更新才看得到
        const before = structuredClone(rig.sidecar.trades);
        rig.sidecar.trades.push(manualSell(5));
        rig.sidecar.cachedTrades = before;
        rig.sidecar.listAtStart = false;
        rig.sidecar.delay = (path, body) => {
            const ms = path === POSITIONS ? 200 : body.refresh === true ? 600 : 0;
            return ms ? new Promise(r => { rig.clock.after(ms, () => { if (body.refresh === true) rig.sidecar.cachedTrades = null; r(); }); }) : undefined;
        };
        void rig.engine['readOrders'](true);
        await rig.clock.advance(500);
        await rig.trade('2330', 940);
        await rig.clock.advance(5_000);
        expect(placed()).toEqual([]);
    });

    it('較早開始的庫存讀取晚回來：不會取消「突然變 0」的待確認', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        await run(5_000);
        const now = rig.clock.now();
        const rows = structuredClone(rig.sidecar.positions) as never;
        rig.sidecar.hold(POSITIONS);
        rig.engine['applyPositions'](plan.env, now, new Map([[plan.account.key, []]]), false);
        rig.engine['applyPositions'](plan.env, now - 1_000, new Map([[plan.account.key, rows]]), false);
        await rig.trade('2330', 940);
        await rig.clock.advance(8_000);
        expect(placed()).toEqual([]);
    });

    it('回報後的清單剛讀失敗：送出前照樣重讀', async () => {
        await start();
        await rig.arm(input({ quantity: 5 }));
        await rig.trade('2330', 1_000);
        await run(5_000);
        rig.sidecar.delay = path => (path === POSITIONS ? new Promise(r => { rig.clock.after(2_500, r); }) : undefined);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        const release = rig.sidecar.hold('/api/v1/order/trades');
        const mine = manualSell(5);
        rig.sidecar.trades.push(mine);
        rig.sidecar.orderEvent(mine);
        await new Promise(r => { setTimeout(r, 10); });
        await rig.clock.advance(1_400);
        release();
        await rig.clock.advance(8_000);
        expect(placed()).toEqual([]);
    });

    it('一次卡住的讀取不擋住下一次', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 1_000);
        await run(5_000);
        rig.sidecar.hold(POSITIONS);
        void rig.engine.refreshPortfolio();
        await rig.clock.advance(500);
        const before = rig.sidecar.count(POSITIONS);
        await rig.trade('2330', 940);
        await rig.clock.advance(2_000);
        expect(rig.sidecar.count(POSITIONS)).toBeGreaterThan(before);
    });

    it('重啟時庫存沒有回應：不耽擱收行情', async () => {
        await start({ at: when(10) });
        await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        rig.kill();
        rig.sidecar.hold(POSITIONS);
        await rig.boot({ running: false });
        await run(5_000);
        expect(rig.engine.ready).toBe(true);
    });

    it('背景讀取超過 2 秒才回：照樣採用', async () => {
        await start();
        await rig.arm(input());
        const release = rig.sidecar.hold(POSITIONS);
        rig.hold('2330', 3_000);
        await rig.clock.advance(2_000);
        void rig.engine.refreshPortfolio();
        await rig.clock.advance(8_000);
        release();
        await run(1_000);
        expect((await rig.call('GET', `/cond/v1/closable?accountKey=${ACCOUNT_KEY}&code=2330`)).json).toMatchObject({ held: 3_000 });
    });

    it('超過 2 秒才讀完：重讀 /info 後照送', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        const release = rig.sidecar.hold('/api/v1/portfolio/position_unit');
        await rig.trade('2330', 940);
        await rig.clock.advance(1_900);
        // 讀取逾時剛好在 2 秒，/info 已經是 2 秒前讀的
        await rig.clock.advance(700);
        release();
        await rig.clock.advance(1_000);
        expect(status(plan.id)[0]).toBe('firing');
        expect(placed()).toHaveLength(1);
    });

    it('/info 暫時讀不到：恢復後照送，不轉成暫時無法監看', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        await rig.clock.advance(3_000);
        const release = rig.sidecar.hold('/api/v1/info');
        await rig.trade('2330', 940);
        await rig.clock.advance(6_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        release();
        await rig.clock.advance(4_000);
        expect(status(plan.id)[0]).toBe('firing');
        expect(placed()).toHaveLength(1);
    });
});

describe('5 結束後才出現的委託', () => {
    it('持續讀那個帳戶；出現後列入需要處理，按「我知道了」才清除', async () => {
        await start();
        const plan = await rig.arm(input({ code: '2317', intent: 'entry', price: 190 }));
        rig.sidecar.place = 'notConnected503';
        await rig.trade('2317', 189);
        await rig.clock.advance(2_000);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'done', result: 'notSent' });
        rig.sidecar.place = 'accept';
        const { tag } = rig.sidecar.placed[0]!;
        // 券商其實有收到
        const ghost = await rig.arm(input({ code: '2330', price: 10 }));
        rig.engine.command({ op: 'cancel', planId: ghost.id });
        rig.sidecar.trades.push({
            contract: { security_type: 'STK', exchange: 'TSE', code: '2317' },
            order: { id: 'late-1', seqno: '9', ordno: 'A9', action: 'Buy', price: 189, quantity: 1, price_type: 'LMT', order_type: 'ROD', order_lot: 'Common', order_cond: 'Cash', custom_field: tag },
            status: { id: 'late-1', status: 'Submitted', status_code: '0', order_ts: 0, order_quantity: 1, deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [] },
        } as never);
        await run(35_000);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'done', alert: 'lateOrderFound' });
        expect((await api('GET /cond/v1/status', '')).body.attention).toBe(1);
        // 還在場上：成交也要追蹤到
        rig.sidecar.fill(rig.sidecar.trades.at(-1)!);
        await run(35_000);
        expect(rig.intents(plan.id)[0]!.progress).toMatchObject({ filled: 1, terminal: true });
        const seen = await api('POST /cond/v1/plans/:id/acknowledge', plan.id, { rev: rig.plan(plan.id).rev });
        expect([seen.status, seen.body.plan.alert]).toEqual([200, null]);
        expect((await api('GET /cond/v1/status', '')).body.attention).toBe(0);
    });
});

describe('6 庫存列', () => {
    const quantities = () => inputs.flatMap(i => (i.type === 'positions' ? i.snapshots.filter(s => s.position.code === '2330').map(s => s.quantity) : []));

    it.each([['信用別', { cond: 'Unknown' }], ['數量', { quantity: 'x' }], ['負數', { quantity: -1_000 }]])('%s看不懂：不送這檔的庫存，不可當成 0', async (_name, bad) => {
        await start();
        await rig.arm(input());
        watchInputs();
        Object.assign(rig.sidecar.positions[0]!, bad);
        await run(35_000);
        expect(quantities()).toEqual([]);
    });

    it('突然變成 0：再讀一次確認；只是短暫漏掉就不影響', async () => {
        await start();
        await rig.arm(input());
        await run(35_000);
        const all = rig.sidecar.positions;
        watchInputs();
        rig.sidecar.positions = [];
        let reads = 0;
        rig.sidecar.onRequest = path => { if (path.endsWith('position_unit') && ++reads === 2) rig.sidecar.positions = all; };
        await run(35_000);
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(quantities()).not.toContain(0);
        rig.sidecar.onRequest = () => undefined;
        rig.sidecar.positions = [];
        await run(35_000);
        expect(quantities()).toContain(0);
    });

    it('觸發時剛好讀到 0：確認後才決定，不會誤判成沒有庫存', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        const all = rig.sidecar.positions;
        rig.sidecar.positions = [];
        let reads = 0;
        rig.sidecar.onRequest = path => { if (path.endsWith('position_unit') && ++reads === 2) rig.sidecar.positions = all; };
        await rig.trade('2330', 940);
        await rig.clock.advance(4_000);
        expect(status(plan.id)[0]).toBe('firing');
        expect(placed()).toHaveLength(1);
    });
});

const LEASE = { clientId: `desktop-${'0'.repeat(32)}`, label: '', locked: false, entryBlocked: false, exits: [] };

describe('7、8 瀏覽器續租', () => {
    it('測試模式不列出引擎的出場；模擬送單時，已暫停的不列', async () => {
        await start({ env: { COND_ENGINE_SEND: 'off' } });
        await rig.arm(input());
        expect((await api('POST /cond/v1/leases', '', LEASE)).body).toMatchObject({ engineExits: [], pausedAll: false, safeMode: false });
        await rig.close();
        await start();
        const plan = await rig.arm(input());
        expect((await api('POST /cond/v1/leases', '', LEASE)).body.engineExits).toMatchObject([{ code: '2330' }]);
        rig.engine.command({ op: 'pause', planId: plan.id });
        expect((await api('POST /cond/v1/leases', '', LEASE)).body.engineExits).toEqual([]);
    });

    const exits = async (body: object = LEASE) => (await api('POST /cond/v1/leases', '', body as typeof LEASE)).body.engineExits.map(x => x.code);
    const conflict = () => ({ ...LEASE, exits: [{ id: 't1', source: 'trigger', env: 'simulation', accountKey: ACCOUNT_KEY, code: '2330', side: 'Sell', lot: 'IntradayOdd', cond: 'Cash' }] });

    it('單一商品的行情中斷時不列，恢復後才列', async () => {
        await start();
        await rig.arm(input());
        expect(await exits()).toEqual(['2330']);
        rig.sidecar.subscribeIgnored = true;
        rig.sidecar.subscriptions.clear();
        await run(6_000);
        expect(rig.engine.feed.health()[0]!.gap).not.toBeNull();
        expect(await exits()).toEqual([]);
        rig.sidecar.subscribeIgnored = false;
        await run(8_000);
        expect(await exits()).toEqual(['2330']);
    });

    it('只列真的在保護的：送出未終結的列入；一般待確認、全部暫停、尚未就緒不列', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(await exits()).toEqual(['2330']);
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await run(31_000);
        expect(await exits()).toEqual([]);

        const ask = await rig.arm(input({ code: '2317', price: 190, onFire: 'ask' }));
        expect(await exits()).toEqual([]);
        await rig.trade('2317', 189);
        expect(rig.plan(ask.id).status).toBe('needsConfirm');
        expect(await exits()).toEqual([]);

        await rig.arm(input());
        expect(await exits()).toEqual(['2330']);
        rig.engine.command({ op: 'pauseAll', reason: 'userPaused' });
        expect(await exits()).toEqual([]);
        rig.engine.command({ op: 'resumeAll', reason: 'userPaused' });
        expect(await exits()).toEqual(['2330']);
        rig.sidecar.dropStreams();
        await rig.until(() => rig.sidecar.streamCount === 0);
        await rig.settle();
        expect(await exits()).toEqual([]);
    });

    it('結果不明的一直列入', async () => {
        await start();
        await rig.arm(input());
        rig.sidecar.place = 'noReplyNotPlaced';
        rig.unanswered = 1;
        await rig.trade('2330', 940);
        await rig.clock.advance(20_000);
        expect(rig.intents()[0]!.dispatch).toBe('unknown');
        expect(await exits()).toEqual(['2330']);
    });

    it('暫時無法監看期間瀏覽器設了停損：行情恢復後不自動恢復監看', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        rig.sidecar.subscribeIgnored = true;
        rig.sidecar.dropSubscriptions();
        await run(30_000);
        expect(status(plan.id)).toEqual(['held', 'feedDown']);
        expect(await exits()).toEqual([]);
        expect(await exits(conflict())).toEqual([]);
        rig.sidecar.subscribeIgnored = false;
        await run(15_000);
        expect(rig.engine.feed.health()[0]!.gap).toBeNull();
        expect(status(plan.id)).toEqual(['held', 'browserConflict']);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([]);
        expect(await exits({ ...LEASE, exits: [] })).toEqual(['2330']);
    });

    it('已暫停期間瀏覽器設了停損：恢復（單筆與全部）都停在瀏覽器衝突', async () => {
        await start();
        const plan = await rig.arm(input());
        rig.engine.command({ op: 'pause', planId: plan.id });
        expect(await exits(conflict())).toEqual([]);
        rig.engine.command({ op: 'resume', planId: plan.id });
        expect(status(plan.id)).toEqual(['held', 'browserConflict']);
        rig.engine.command({ op: 'pauseAll', reason: 'userPaused' });
        rig.engine.command({ op: 'resumeAll', reason: 'userPaused' });
        expect(status(plan.id)).toEqual(['held', 'browserConflict']);
    });

    it('安全模式：照常回應，不丟錯', async () => {
        await start();
        await rig.arm(input());
        rig.engine.host.enterSafeMode('writeFailed');
        const r = await api('POST /cond/v1/leases', '', LEASE);
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ safeMode: true, engineExits: [], conflicts: [] });
        expect((await api('POST /cond/v1/leases', '', { ...LEASE, clientId: 'x' })).error?.code).toBe('INVALID_INPUT');
    });
});

describe('10、12 待確認', () => {
    const asking = async (options: RigOptions = {}, over: Parameters<typeof input>[0] = {}) => {
        await start(options);
        const plan = await rig.arm(input({ onFire: 'ask', ...over }));
        await rig.trade(over.code ?? '2330', over.code ? 189 : 940);
        await rig.clock.advance(1_000);
        expect(rig.plan(plan.id).status).toBe('needsConfirm');
        return plan.id;
    };
    const confirm = async (id: string, before: () => void = () => undefined) => {
        const offer = await api('POST /cond/v1/plans/:id/confirm-offer', id, { rev: rig.plan(id).rev });
        expect(offer.error).toBeUndefined();
        before();
        const reply = api('POST /cond/v1/plans/:id/confirm', id, { confirmDigest: offer.body.confirmDigest });
        for (let i = 0; i < 40; i++) { await new Promise(r => { setTimeout(r, 2); }); await rig.clock.advance(200); }
        return reply;
    };

    it('被擋下：回 CONFIRM_BLOCKED 與原因', async () => {
        const id = await asking();
        const r = await confirm(id, () => { rig.hold('2330', 500); });
        expect([r.status, r.error?.code, r.error?.detail?.reason]).toEqual([422, 'CONFIRM_BLOCKED', 'exitNotSent']);
        expect(r.error?.message).toContain('出場單沒有送出');
        expect(placed()).toEqual([]);
    });

    it('當日虧損上限：進場確認被擋也說明原因', async () => {
        const id = await asking({}, { code: '2317', intent: 'entry', price: 190 });
        const r = await confirm(id, () => { rig.engine.command({ op: 'browser', digest: { ...LEASE, entryBlocked: true, receivedAt: rig.clock.now(), leaseUntil: rig.clock.now() + 90_000 } }); });
        expect([r.error?.code, r.error?.detail?.reason]).toEqual(['CONFIRM_BLOCKED', 'entryBlocked']);
    });

    it('測試模式也能確認：記錄成測試，不送單', async () => {
        const id = await asking({ env: { COND_ENGINE_SEND: 'off' } });
        const r = await confirm(id);
        expect([r.status, r.body.plan.result]).toEqual([200, 'shadow']);
        expect(rig.sidecar.count('/api/v1/order/place_order')).toBe(0);
    });
});

describe('11 狀態', () => {
    it('ready：對帳與行情都就緒才是 true；now 是伺服器時間；條件附上刪單紀錄', async () => {
        await start();
        const plan = await rig.arm(input());
        const s = async () => (await api('GET /cond/v1/status', '')).body;
        expect(await s()).toMatchObject({ ready: true, now: rig.clock.now() });
        rig.sidecar.dropStreams();
        await rig.until(() => rig.sidecar.streamCount === 0);
        await rig.settle();
        expect((await s()).ready).toBe(false);
        await rig.clock.advance(2_000);
        await rig.until(() => rig.sidecar.streamCount === 1);
        await run(10_000);
        expect((await s()).ready).toBe(true);
        await rig.trade('2330', 1_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        const { key } = rig.intents(plan.id)[0]!;
        await api('POST /cond/v1/plans/:id/cancel-order', plan.id, { intentKey: key });
        const v = (await api('GET /cond/v1/plans/:id', plan.id)).body as PlanView;
        expect(v.cancels).toMatchObject([{ intentKey: key, cause: 'user' }]);
        rig.engine.host.enterSafeMode('writeFailed');
        expect((await s()).ready).toBe(false);
    });
});

describe('13 行情連線', () => {
    it('等不到回應標頭：10 秒後重連', async () => {
        rig = await Rig.create();
        rig.sidecar.streamHangs = true;
        await rig.boot({ running: false });
        await rig.until(() => rig.sidecar.streamRequests === 1);
        await rig.clock.advance(9_000);
        expect(rig.sidecar.streamRequests).toBe(1);
        rig.sidecar.streamHangs = false;
        await rig.clock.advance(3_000);
        await rig.until(() => rig.sidecar.streamCount === 1);
    });

    it('處理事件失敗：記下種類並繼續，不重連；單行過長才重連', async () => {
        rig = await Rig.create();
        const seen: string[] = [];
        let closed = 0;
        const server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('event: a\ndata: 1\n\nevent: b\ndata: 2\n\n');
            setTimeout(() => { res.write(`data: ${'x'.repeat(1_100_000)}`); }, 50);
        });
        await new Promise<void>(r => { server.listen(0, '127.0.0.1', r); });
        const failed: string[] = [];
        const { port } = server.address() as { port: number };
        const stop = openSse(`http://127.0.0.1:${port}/`, {
            onOpen: () => undefined, onActivity: () => undefined, onClose: () => { closed += 1; },
            onMessage: m => { seen.push(m.event); if (m.event === 'a') throw new Error('boom'); },
            onFailed: event => { failed.push(event); },
        }, rig.clock);
        await rig.until(() => closed === 1);
        expect([seen, failed]).toEqual([['a', 'b'], ['a']]);
        stop();
        server.closeAllConnections();
        server.close();
    });

    it('引擎：同一種事件一直失敗也不重連，日誌不洗版', async () => {
        await start();
        await rig.arm(input());
        rig.engine.feed['deps'].beforeMarket = () => { throw new Error('boom'); };
        for (let i = 0; i < 5; i++) { rig.sidecar.tick('2330', 1_000 - i, { date: '2026-12-23', time: '10:00:00.000' }); await new Promise(r => { setTimeout(r, 5); }); }
        expect(rig.sidecar.streamRequests).toBe(1);
        expect(rig.logs.filter(l => l.includes('streamMessageFailed') && l.includes('tick_stk'))).toHaveLength(1);
    });
});

describe('14 訂閱狀態不知道', () => {
    it('盤中 45 秒沒有任何行情：開啟缺口並重新訂閱；收到行情才結束', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 1_000);
        rig.sidecar.partial = true;
        rig.sidecar.subscriptions.clear();
        await run(40_000);
        expect(rig.engine.feed.health()[0]!.gap).toBeNull();
        await run(15_000);
        expect(rig.engine.feed.health()[0]).toMatchObject({ subscribed: 'unknown', gap: { kind: 'subscription' } });
        expect(rig.logs.some(l => l.includes('subscriptionSilent'))).toBe(true);
        await run(20_000);
        expect(rig.plan(rig.engine.core.watched(rig.engine.host.state).length ? Object.keys(rig.engine.host.engine.plans)[0]! : '')).toMatchObject({ status: 'held', reason: 'feedDown' });
        await rig.trade('2330', 990);
        expect(rig.engine.feed.health()[0]!.gap).toBeNull();
    });

    it('冷門股：清單可讀、訂閱還在，再久沒有行情也不算', async () => {
        await start();
        await rig.arm(input());
        await run(120_000);
        expect(rig.engine.feed.health()[0]!.gap).toBeNull();
    });

    it('盤外不算', async () => {
        await start({ at: when(14) });
        await rig.arm(input({}, until));
        rig.sidecar.partial = true;
        await run(120_000);
        expect(rig.engine.feed.health()[0]!.gap).toBeNull();
    });
});

describe('15 讀取次數', () => {
    it('非成交回報只讀委託清單；密集的回報不會密集讀庫存', async () => {
        await start();
        await rig.arm(input({ code: '2317', price: 190, quantity: 3 }));
        await rig.trade('2317', 200);
        await rig.trade('2317', 189);
        await rig.clock.advance(5_000);
        const trade = rig.sidecar.trades[0]!;
        const reads = () => [rig.sidecar.count('/api/v1/order/trades'), rig.sidecar.count('/api/v1/portfolio/position_unit')] as const;
        const [orders, positions] = reads();
        rig.sidecar.orderEvent(trade);
        await new Promise(r => { setTimeout(r, 10); });
        await rig.clock.advance(2_000);
        expect(reads()[0]).toBeGreaterThan(orders);
        expect(reads()[1]).toBe(positions);
        const at: number[] = [];
        rig.sidecar.onRequest = path => { if (path.endsWith('position_unit')) at.push(rig.clock.now()); };
        for (let i = 0; i < 3; i++) {
            rig.sidecar.fill(trade, 1);
            rig.sidecar.dealEvent(trade, 1, `x${i}`);
            await new Promise(r => { setTimeout(r, 10); });
            void rig.engine.refreshPortfolio();
            await rig.clock.advance(400);
        }
        await rig.clock.advance(10_000);
        expect(at.length).toBeGreaterThan(0);
        for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(1_500);
    });
});

describe('16 缺口結束後以快照補上最後成交', () => {
    const gap = async (price: number, sec: number, over: Parameters<typeof input>[0] = {}) => {
        await start();
        const plan = await rig.arm(input(over));
        await rig.trade('2330', 1_000);
        await run(5_000);
        rig.sidecar.subscribeIgnored = true;
        rig.sidecar.dropSubscriptions();
        rig.sidecar.stock('2330', price);
        await run(sec * 1_000);
        rig.sidecar.subscribeIgnored = false;
        await run(15_000);
        return plan.id;
    };

    it('短缺口中已穿價、之後沒有新成交：出場照送', async () => {
        await gap(940, 20);
        expect(placed()).toEqual([['2330', 940]]);
    });

    it('短缺口後庫存很慢才回：等到就自動送；一直讀不到才先問，也不會連續重讀', async () => {
        for (const mode of ['slow', 'never', 'error'] as const) {
            await start();
            const plan = await rig.arm(input());
            await rig.trade('2330', 1_000);
            await run(5_000);
            rig.sidecar.subscribeIgnored = true;
            rig.sidecar.dropSubscriptions();
            rig.sidecar.stock('2330', 940);
            await run(20_000);
            const release = rig.sidecar.hold('/api/v1/portfolio/position_unit');
            const before = rig.sidecar.count('/api/v1/portfolio/position_unit');
            if (mode === 'error') { rig.sidecar.positions = { bad: true } as never; release(); }
            rig.sidecar.subscribeIgnored = false;
            await run(10_000);
            expect(placed()).toEqual([]);
            expect(rig.plan(plan.id).status).toBe('armed');
            if (mode === 'slow') release();
            await run(20_000);
            if (mode === 'slow') expect(placed()).toEqual([['2330', 940]]);
            else {
                expect(placed()).toEqual([]);
                expect(status(plan.id)).toEqual(['needsConfirm', 'positionUnknown']);
            }
            expect(rig.sidecar.count('/api/v1/portfolio/position_unit') - before).toBeLessThan(45);
            await rig.close();
        }
    });

    it('長缺口：先問', async () => {
        expect(status(await gap(940, 70))).toEqual(['needsConfirm', 'crossedInGap']);
        expect(placed()).toEqual([]);
    });

    it('進場：不論長短都先問', async () => {
        expect(status(await gap(940, 20, { intent: 'entry' }))).toEqual(['needsConfirm', 'crossedInGap']);
    });

    it('缺口中沒有穿價：結束判斷，之後的穿價照常送', async () => {
        const id = await gap(990, 70);
        expect(status(id)).toEqual(['armed', null]);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(placed()).toEqual([['2330', 940]]);
    });

    it('快照比手上的成交舊：不採用', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        await run(5_000);
        rig.sidecar.dropSubscriptions();
        Object.assign(rig.sidecar.stocks.get('2330')!, { last: 940, volume: 1 });
        await run(20_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        expect(placed()).toEqual([]);
    });
});

describe('17 過時的行情與狀態', () => {
    const lateTick = async (price: number, ms: number, seen = price) => {
        const { quoteTime } = await import('../testing/rig');
        rig.sidecar.tick('2330', price, quoteTime(rig.clock.now() - ms));
        rig.sidecar.stocks.get('2330')!.last = seen;
        await new Promise(r => { setTimeout(r, 15); });
        await rig.settle();
    };

    it('慢超過 10 秒的成交不用來觸發；快照顯示價格已回來就不送', async () => {
        await start();
        const plan = await rig.arm(input());
        for (let i = 0; i < 3; i++) await rig.trade('2330', 1_000);
        // 比上一筆成交新，但送到時已經過時
        await run(30_000);
        await lateTick(940, 12_000, 1_000);
        await run(6_000);
        expect(status(plan.id)).toEqual(['armed', null]);
        expect(placed()).toEqual([]);
    });

    it('過時的成交仍是目前價：以快照證明後送出，不會漏掉', async () => {
        await start();
        await rig.arm(input());
        for (let i = 0; i < 3; i++) await rig.trade('2330', 1_000);
        await lateTick(940, 12_000);
        await run(6_000);
        expect(placed()).toEqual([['2330', 940]]);
    });

    it('本機時鐘固定快 12 秒：不可一直擋住停損', async () => {
        await start();
        const plan = await rig.arm(input());
        for (let i = 0; i < 3; i++) await lateTick(1_000, 12_000);
        await lateTick(940, 12_000);
        await rig.clock.advance(1_000);
        expect(status(plan.id)[0]).toBe('firing');
        expect(placed()).toHaveLength(1);
    });

    it('五檔的快照核對只在交易時段做', async () => {
        await start({ at: when(14) });
        await rig.arm(input({}, { ...until, rule: { all: [{
            id: 'a', kind: 'bookLevel', contract: input().contract, params: { book: 'bid', price: 999, cmp: 'lte', volume: 500, holdSec: 10 }, latchSec: 0,
        }] } }));
        rig.sidecar.book('2330', [[999, 50]], [[1_001, 60]], { date: '2026-12-23', time: '14:00:00' });
        await run(5_000);
        const before = rig.sidecar.count('/api/v1/data/snapshots');
        await run(60_000);
        expect(rig.sidecar.count('/api/v1/data/snapshots')).toBe(before);
    });

    it('前一次已被拒、這次還在排隊：可以撤回', async () => {
        await start({ sendDelayMs: 0 });
        const plan = await rig.arm(input());
        rig.sidecar.place = 'failed200';
        await rig.trade('2330', 940);
        await rig.clock.advance(3_000);
        expect(rig.plan(plan.id).status).toBe('needsConfirm');
        const offer = await api('POST /cond/v1/plans/:id/confirm-offer', plan.id, { rev: rig.plan(plan.id).rev });
        // 第二次停在佇列
        rig.engine.dispatcher['deps'].refreshInfo = () => new Promise(() => undefined);
        rig.engine.dispatcher['deps'].info = () => null;
        const reply = api('POST /cond/v1/plans/:id/confirm', plan.id, { confirmDigest: offer.body.confirmDigest });
        await rig.until(() => rig.intents(plan.id).length === 2);
        await rig.clock.advance(500);
        await reply;
        expect(rig.intents(plan.id).map(i => i.dispatch)).toEqual(['refused', 'prepared']);
        const cancel = await api('POST /cond/v1/plans/:id/cancel', plan.id, { rev: rig.plan(plan.id).rev });
        expect([cancel.status, cancel.body.plan?.status]).not.toContain('firing');
        expect(cancel.error?.code).toBeUndefined();
        expect(rig.sidecar.placed).toHaveLength(1);
    });
});

describe('18 退訂', () => {
    it('token 不符回 502，讓 nginx 改走 sidecar；/cond/ 維持 403', async () => {
        await start();
        const bad = { headers: { 'X-Cond-Engine-Token': 'wrong' } };
        expect((await rig.call('POST', '/api/v1/stream/unsubscribe', { ...bad, body: { code: '2330' } })).status).toBe(502);
        expect((await rig.call('GET', '/cond/v1/status', bad)).status).toBe(403);
        expect(rig.sidecar.count('/api/v1/stream/unsubscribe')).toBe(0);
    });
});

describe('19 推定失效前先向券商對帳', () => {
    const refreshes = () => rig.sidecar.requests.filter(r => r.path === '/api/v1/order/trades' && r.body.refresh === true).length;
    /** 送出後睡到 at；期間全部成交，sidecar 沒有收到回報 */
    const lost = async (at: number, filled = 1) => {
        await start({ at: when(13) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await rig.trade('2330', 940);
        await rig.clock.advance(5_000);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('accepted');
        rig.sidecar.cachedTrades = JSON.parse(JSON.stringify(rig.sidecar.trades)) as typeof rig.sidecar.trades;
        if (filled) rig.sidecar.fill(rig.sidecar.trades[0]!, filled);
        await rig.clock.sleep(at - rig.clock.now());
        return plan.id;
    };

    it('14:30 後：以 refresh: true 取回成交，直接結案', async () => {
        const id = await lost(when(14, 29));
        await run(30_000);
        expect(refreshes()).toBe(0);
        await run(60_000);
        expect(refreshes()).toBe(1);
        expect(rig.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        await run(10 * 60_000);
        expect(refreshes()).toBe(1);
    }, 20_000);

    it('對帳失敗：次數有上限，標為成交不明；確認時被擋下並說明', async () => {
        const id = await lost(when(14, 29));
        rig.sidecar.trades.length = 0;
        rig.sidecar.cachedTrades = null;
        await goto(when(14, 30));
        await run(10 * 60_000);
        expect(status(id)).toEqual(['needsConfirm', 'unknownOutcome']);
        await goto(when(15));
        await run(60_000);
        expect(refreshes()).toBeGreaterThan(1);
        expect(refreshes()).toBeLessThanOrEqual(10);
        const offer = await api('POST /cond/v1/plans/:id/confirm-offer', id, { rev: rig.plan(id).rev });
        expect(offer.status).not.toBe(200);
        expect((await api('GET /cond/v1/status', '')).body.attention).toBe(1);
    }, 20_000);

    it('有送單在進行時不啟動', async () => {
        await lost(when(14, 29));
        Object.defineProperty(rig.engine.dispatcher, 'busy', { value: true });
        await run(3 * 60_000);
        expect(refreshes()).toBe(0);
    });
});

describe('20 合約讀不到', () => {
    it('開盤後沒有當日資料：不列為正在保護，並轉為暫時無法監看', async () => {
        await start({ at: when(13, 34) });
        const plan = await rig.arm(input({}, until));
        await rig.trade('2330', 1_000);
        await run(130_000);
        await goto(when(6, 0, 1));
        await rig.api!.close();
        rig.kill();
        rig.sidecar.failInfo = true;
        await rig.boot();
        await rig.serve();
        const exits = async () => (await api('POST /cond/v1/leases', '', LEASE)).body.engineExits.length;
        expect([status(plan.id)[0], await exits()]).toEqual(['armed', 1]);
        await goto(when(9, 0, 1));
        await run(5_000);
        expect(await exits()).toBe(0);
        await run(20_000);
        expect(status(plan.id)).toEqual(['held', 'referenceChanged']);
    }, 20_000);
});

describe('21 連續過時的成交', () => {
    it('不會讓補判一直作廢；快照讀取有節流', async () => {
        await start();
        await rig.arm(input());
        for (let i = 0; i < 3; i++) await rig.trade('2330', 1_000);
        await run(30_000);
        const { quoteTime } = await import('../testing/rig');
        const before = rig.sidecar.count('/api/v1/data/snapshots');
        // 快照每次要 200 毫秒，過時的成交每 50 毫秒一筆
        let release: (() => void) | null = null;
        let i = 0;
        for (; i < 60 && !placed().length; i++) {
            // 五檔照常：時差估計維持正常，成交一直被判為過時
            const at = quoteTime(rig.clock.now());
            rig.sidecar.book('2330', [[939, 50]], [[941, 60]], at);
            rig.sidecar.tick('2330', 940, quoteTime(rig.clock.now() - 12_000));
            await new Promise(r => { setTimeout(r, 3); });
            if (i % 4 === 0) { release?.(); release = rig.sidecar.hold('/api/v1/data/snapshots'); }
            await rig.clock.advance(50);
        }
        release?.();
        expect(i).toBeLessThan(40);
        expect(placed()).toEqual([['2330', 940]]);
        expect(rig.sidecar.count('/api/v1/data/snapshots') - before).toBeLessThanOrEqual(6);
    });

    it('讀取期間又有新的需求：讀完立即重排，不等下一次核對', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 1_000);
        const { feed } = rig.engine;
        const entry = feed['entries'].get('2330')!;
        const release = rig.sidecar.hold('/api/v1/data/snapshots');
        feed['askPrice']([entry]);
        await rig.clock.advance(100);
        expect(rig.sidecar.held).toBe(1);
        // 又有一段缺口剛結束：正在讀的快照不夠新
        feed['askPrice']([entry], true);
        await rig.clock.advance(100);
        rig.sidecar.stocks.get('2330')!.last = 940;
        rig.sidecar.stocks.get('2330')!.volume += 1;
        release();
        await rig.clock.advance(1_200);
        expect(entry.needPrice).toBeNull();
        expect(rig.intents()).toHaveLength(1);
    });
});

describe('21 快照比手上的成交舊', () => {
    it('隔一秒再讀，不等下一次核對', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 1_000);
        const entry = rig.engine.feed['entries'].get('2330')!;
        const stock = rig.sidecar.stocks.get('2330')!;
        stock.volume -= 1;
        const before = rig.sidecar.count('/api/v1/data/snapshots');
        rig.engine.feed['askPrice']([entry]);
        await rig.clock.advance(100);
        expect(entry.needPrice).not.toBeNull();
        Object.assign(stock, { last: 940, volume: stock.volume + 5 });
        await rig.clock.advance(1_200);
        expect(entry.needPrice).toBeNull();
        expect(rig.sidecar.count('/api/v1/data/snapshots') - before).toBe(2);
        expect(rig.intents()).toHaveLength(1);
    });
});

describe('22 /info 重試', () => {
    it('第一次的收尾不會清掉重試中的標記，同時只有一個在讀', async () => {
        await start();
        const plan = await rig.arm(input());
        await rig.trade('2330', 1_000);
        await rig.clock.advance(3_000);
        const release = rig.sidecar.hold('/api/v1/info');
        const { core } = rig.engine;
        const seen: boolean[] = [];
        const prepare = core.prepare.bind(core);
        Object.assign(rig.engine, { core: { ...core, prepare: (...a: Parameters<typeof prepare>) => { const r = prepare(...a); queueMicrotask(() => queueMicrotask(() => { seen.push(rig.engine['preparing'].size > 0); })); return r; } } });
        await rig.trade('2330', 940);
        await rig.clock.advance(6_000);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen[0]).toBe(true);
        release();
        await rig.clock.advance(4_000);
        expect(placed()).toHaveLength(1);
        expect(status(plan.id)[0]).toBe('firing');
    });

    it('/info 還在 2 秒內：不等重讀', async () => {
        await start();
        await rig.arm(input());
        await rig.trade('2330', 1_000);
        const { core } = rig.engine;
        let at = 0;
        Object.assign(rig.engine, { core: { ...core, prepare: (...a: Parameters<typeof core.prepare>) => { at ||= rig.clock.now(); return core.prepare(...a); } } });
        const positions = rig.sidecar.hold('/api/v1/portfolio/position_unit');
        await rig.trade('2330', 940);
        const fired = rig.clock.now();
        await rig.clock.advance(1_200);
        const info = rig.sidecar.hold('/api/v1/info');
        positions();
        await rig.clock.advance(400);
        info();
        expect(at - fired).toBeGreaterThanOrEqual(1_200);
        expect(at - fired).toBeLessThan(1_300);
    });
});

describe('23 先問我', () => {
    it('觸發後只會詢問：不列為正在保護；瀏覽器有停損時仍算衝突', async () => {
        await start();
        const plan = await rig.arm(input({ onFire: 'ask' }));
        const lease = async (exits: object[] = []) => (await api('POST /cond/v1/leases', '', { ...LEASE, exits } as unknown as typeof LEASE)).body;
        expect((await lease()).engineExits).toEqual([]);
        await lease([{ id: 't1', source: 'trigger', env: 'simulation', accountKey: ACCOUNT_KEY, code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash' }]);
        expect(status(plan.id)).toEqual(['held', 'browserConflict']);
    });
});

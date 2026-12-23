// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_KEY, priceInput, quoteTime, Rig, type RigOptions } from '../testing/rig';

let rig: Rig;
let planId: string;
const start = async (options: RigOptions = {}) => {
    rig = await Rig.create(options);
    rig.hold('2330', 5_000);
    await rig.boot();
    planId = (await rig.arm(priceInput({ accountKey: ACCOUNT_KEY }))).id;
    // 時間照常走，每 5 秒核對一次
    await rig.clock.advance(5_000);
};
afterEach(async () => { await rig.close(); });

const both = ['2330|Tick', '2330|BidAsk'];
const gapOf = () => rig.engine.feed.health()[0]!.gap;

describe('訂閱核對', () => {
    it('啟用後訂閱成交與五檔並確認', async () => {
        await start();
        expect([...rig.sidecar.subscriptions].sort()).toEqual([...both].sort());
        expect(rig.engine.feed.health()).toMatchObject([{ channel: 'Tick', subscribed: 'true', gap: null }, { channel: 'BidAsk', subscribed: 'true', gap: null }]);
    });

    it('訂閱靜默丟失：10 秒內補回並結束缺口，短缺口的出場照樣送出', async () => {
        await start();
        await rig.trade('2330', 1_000);
        rig.sidecar.dropSubscriptions();
        await rig.clock.advance(5_000);
        await rig.clock.advance(5_000);
        expect([...rig.sidecar.subscriptions].sort()).toEqual([...both].sort());
        expect(gapOf()).toBeNull();
        expect(rig.logs.some(l => l.includes('gapOpened') && l.includes('subscription'))).toBe(true);
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('補訂回成功但實際沒有訂到：缺口不結束，也不密集重試', async () => {
        await start();
        rig.sidecar.dropSubscriptions();
        rig.sidecar.subscribeIgnored = true;
        await rig.clock.advance(5_000);
        const before = rig.sidecar.subscribeLog.length;
        await rig.clock.advance(20_000);
        expect(gapOf()).toMatchObject({ kind: 'subscription' });
        expect(rig.sidecar.subscribeLog.length - before).toBeLessThanOrEqual(12);
        rig.sidecar.subscribeIgnored = false;
        await rig.clock.advance(10_000);
        expect(gapOf()).toBeNull();
    });

    it.each(['partial', 'unavailable'] as const)('清單標示 %s：狀態為不知道，不當成沒有訂閱', async flag => {
        await start();
        const before = rig.sidecar.subscribeLog.length;
        rig.sidecar[flag] = true;
        await rig.clock.advance(20_000);
        expect(rig.sidecar.subscribeLog).toHaveLength(before);
        expect(rig.engine.feed.health().map(h => h.subscribed)).toEqual(['unknown', 'unknown']);
        expect(gapOf()).toBeNull();
    });
});

describe('訂閱清單的格式', () => {
    const lost = async (setup: () => void) => {
        await start();
        setup();
        const before = rig.sidecar.subscribeLog.length;
        rig.sidecar.dropSubscriptions();
        await rig.clock.advance(10_000);
        return rig.sidecar.subscribeLog.length - before;
    };
    const item = (over: object) => ({ type: 'tick', symbol: '2454', topic: 'TIC/v1/STK/*/TSE/2454', desired: true, ...over });

    it('其他商品的訂閱與其他商品看不懂的項目，不影響補訂', async () => {
        expect(await lost(() => { rig.sidecar.extraItems = [item({}), item({ topic: 'TIC/v9/???' })]; })).toBe(2);
    });

    it('同一商品有看不懂的項目（例如盤中零股）：不知道，不補訂', async () => {
        expect(await lost(() => { rig.sidecar.extraItems = [item({ symbol: '2330', topic: 'TIC/v1/ODD/*/TSE/2330' })]; })).toBe(0);
        expect(rig.engine.feed.health().map(h => h.subscribed)).toEqual(['unknown', 'unknown']);
    });

    it('清單分頁：全部讀完才能說沒有', async () => {
        expect(await lost(() => {
            rig.sidecar.pageSize = 2;
            rig.sidecar.extraItems = ['1101', '1102', '1103'].map(symbol => item({ symbol, topic: `TIC/v1/STK/*/TSE/${symbol}` }));
        })).toBe(2);
    });

    it('清單少於 matched 又沒有下一頁：找不到的是不知道', async () => {
        await start();
        const before = rig.sidecar.subscribeLog.length;
        rig.sidecar.pageSize = 0;
        await rig.clock.advance(10_000);
        expect(rig.sidecar.subscribeLog).toHaveLength(before);
        expect(rig.engine.feed.health()[0]).toMatchObject({ subscribed: 'unknown', gap: null });
    });
});

it('很久沒有成交也沒有五檔變動（分盤撮合、冷門股）：訂閱還在就不算缺口', async () => {
    await start();
    for (let i = 0; i < 20; i++) {
        await rig.clock.advance(30_000);
        rig.sidecar.heartbeat();
        await new Promise(resolve => { setTimeout(resolve, 5); });
    }
    expect(gapOf()).toBeNull();
    expect(rig.logs.filter(l => l.includes('gapOpened'))).toEqual([]);
    expect(rig.sidecar.count('/api/v1/stream/data')).toBe(1);
    await rig.trade('2330', 940);
    await rig.clock.advance(1_000);
    expect(rig.sidecar.placed).toHaveLength(1);
});

describe('五檔快照核對', () => {
    const book = (price: number) => ({ ...priceInput({ accountKey: ACCOUNT_KEY }), rule: { all: [{
        id: 'a', kind: 'bookLevel' as const, contract: priceInput({ accountKey: ACCOUNT_KEY }).contract,
        params: { book: 'bid' as const, price, cmp: 'lte' as const, volume: 500, holdSec: 10 }, latchSec: 0,
    }] } });
    const quiet = async (price: number) => {
        rig = await Rig.create();
        rig.hold('2330', 5_000);
        await rig.boot();
        planId = (await rig.arm(book(price))).id;
        await rig.trade('2330', 1_000);
        // 之後五檔都沒有變動；快照的最佳一檔 999 × 50 與它相同
        rig.sidecar.book('2330', [[999, 50], [998, 40]], [[1_001, 60]], { date: '2026-12-23', time: quoteTime(rig.clock.now()).time });
        await rig.settle();
        await new Promise(resolve => { setTimeout(resolve, 20); });
        for (let i = 0; i < 20; i++) await rig.clock.advance(1_000);
    };

    it('最佳一檔沒有變：快照可以證明，持續秒數到了就成立', async () => {
        await quiet(999);
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('其他價位：快照看不到，不可當成證明', async () => {
        await quiet(998);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.plan(planId).status).toBe('armed');
    });

    it.each([[true, 1], [false, 0]])('久沒變動的五檔搭配到價：快照最佳買賣一致（%s）才算數', async (matched, sent) => {
        rig = await Rig.create();
        rig.hold('2330', 5_000);
        await rig.boot();
        const input = book(998);
        input.rule.all[0]!.params.holdSec = 0;
        input.rule.all.push({ ...priceInput({ accountKey: ACCOUNT_KEY }).rule.all[0]!, id: 'b' } as never);
        planId = (await rig.arm(input)).id;
        await rig.trade('2330', 1_000);
        rig.sidecar.book('2330', [[999, 50], [998, 40]], [[1_001, 60]], quoteTime(rig.clock.now()));
        await rig.settle();
        await new Promise(resolve => { setTimeout(resolve, 20); });
        if (!matched) rig.sidecar.stocks.get('2330')!.bid = [997, 50];
        for (let i = 0; i < 20; i++) await rig.clock.advance(1_000);
        // rig.trade 會連快照一起改，這裡只送成交
        rig.sidecar.tick('2330', 940, quoteTime(rig.clock.now()));
        await rig.settle();
        await new Promise(resolve => { setTimeout(resolve, 20); });
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(sent);
    });
});

describe('缺口', () => {
    it('每日維護：重新訂閱，清單還沒更新也一樣', async () => {
        await start();
        const before = rig.sidecar.subscribeLog.length;
        rig.sidecar.maintenance('2026-12-24T00:22:00Z');
        await rig.clock.advance(6_000);
        expect(rig.sidecar.subscribeLog.slice(before).sort()).toEqual([...both].sort());
        expect(rig.logs.some(l => l.includes('gapOpened') && l.includes('maintenance'))).toBe(true);
        expect(gapOf()).toBeNull();
        expect(rig.engine.host.engine.pausedAll.on).toBe(false);
    });

    it('維護中（503）缺口保持開啟，成交不觸發', async () => {
        await start();
        rig.sidecar.recovering = true;
        await rig.clock.advance(5_000);
        expect(gapOf()).toMatchObject({ kind: 'maintenance' });
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        rig.sidecar.recovering = false;
        await rig.clock.advance(5_000);
        expect(gapOf()).toBeNull();
    });

    it('換程序：全部暫停，重新接串流與訂閱', async () => {
        await start();
        rig.sidecar.restart('inst-2');
        await rig.clock.advance(5_000);
        await rig.until(() => rig.sidecar.streamCount === 1);
        await rig.clock.advance(6_000);
        expect(rig.engine.host.engine.pausedAll).toMatchObject({ on: true, reason: 'instanceChanged' });
        expect(rig.plan(planId).status).toBe('paused');
        expect([...rig.sidecar.subscriptions].sort()).toEqual([...both].sort());
        expect(rig.engine.instanceId).toBe('inst-2');
    });

    it('75 秒沒有任何資料：重新連線；有心跳就不會', async () => {
        await start();
        const streams = () => rig.sidecar.count('/api/v1/stream/data');
        for (let i = 0; i < 4; i++) {
            await rig.clock.advance(30_000);
            rig.sidecar.heartbeat();
            await rig.settle();
            await new Promise(resolve => { setTimeout(resolve, 10); });
        }
        expect(streams()).toBe(1);
        await rig.clock.advance(85_000);
        await rig.until(() => streams() === 2);
        expect(rig.logs.some(l => l.includes('silent'))).toBe(true);
        await rig.clock.advance(6_000);
        expect(gapOf()).toBeNull();
    });

    it('斷線超過 60 秒後已穿價：出場先問', async () => {
        await start();
        rig.sidecar.dropStreams();
        await rig.until(() => rig.sidecar.streamCount === 0 && gapOf()?.kind === 'stream');
        const release = rig.sidecar.hold('/api/v1/info');
        rig.sidecar.stock('2330', 940);
        await rig.clock.advance(70_000);
        release();
        await rig.until(() => rig.sidecar.streamCount === 1);
        await rig.clock.advance(10_000);
        expect(gapOf()).toBeNull();
        await rig.trade('2330', 940);
        expect(rig.plan(planId)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        expect(rig.sidecar.placed).toHaveLength(0);
    });

    it('電腦睡眠：醒來後先核對訂閱才判斷', async () => {
        await start();
        rig.sidecar.dropSubscriptions();
        rig.sidecar.stock('2330', 940);
        await rig.clock.sleep(10 * 60_000);
        await rig.clock.advance(10_000);
        expect(rig.logs.some(l => l.includes('gapOpened') && l.includes('sleep'))).toBe(true);
        expect([...rig.sidecar.subscriptions].sort()).toEqual([...both].sort());
        expect(gapOf()).toBeNull();
        await rig.trade('2330', 940);
        expect(rig.plan(planId).status).toBe('needsConfirm');
    });

    it('時鐘差：本機比行情時間慢 5 秒時看得出來', async () => {
        await start();
        const at = new Date(rig.clock.now() + 5_000 + 8 * 3600_000).toISOString();
        rig.sidecar.tick('2330', 1_000, { date: at.slice(0, 10), time: at.slice(11, 23) });
        await rig.until(() => rig.engine.feed.clockSkewMs() !== null);
        expect(rig.engine.feed.clockSkewMs()).toBe(-5_000);
    });
});

it('停止監看後又重新監看：不用當時的舊報價判斷，等新的成交', async () => {
    await start();
    await rig.trade('2330', 1_000);
    rig.engine.command({ op: 'cancel', planId });
    const old = await rig.arm(priceInput({ accountKey: ACCOUNT_KEY, price: 920 }));
    await rig.trade('2330', 940);
    rig.engine.command({ op: 'cancel', planId: old.id });
    await rig.clock.advance(300_000);
    // 沒有監看的期間已漲回 1000
    rig.sidecar.stock('2330', 1_000);
    const plan = await rig.arm(priceInput({ accountKey: ACCOUNT_KEY, price: 950 }));
    await rig.clock.advance(10_000);
    expect(rig.sidecar.placed).toHaveLength(0);
    expect(rig.plan(plan.id).status).toBe('armed');
    await rig.trade('2330', 990);
    await rig.trade('2330', 945);
    await rig.clock.advance(1_000);
    expect(rig.sidecar.placed.map(p => p.price)).toEqual([945]);
});

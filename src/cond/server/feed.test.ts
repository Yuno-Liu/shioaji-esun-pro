// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { priceInput } from '../testing/fake-core';
import { ACCOUNT_KEY, Rig, type RigOptions } from '../testing/rig';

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

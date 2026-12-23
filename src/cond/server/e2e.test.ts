// @vitest-environment node
// 真正的核心、真正的 HTTP，只有 sidecar 與時鐘是假的。
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiRequest, ApiResponse, ApiRoute, JournalBody, PlanInput, PlanView } from '../core/model';
import { ACCOUNT_KEY, priceInput, Rig, type RigOptions } from '../testing/rig';

let rig: Rig;
const start = async (options: RigOptions = {}) => {
    rig = await Rig.create(options);
    rig.hold('2330', 5_000);
    rig.hold('2317', 5_000);
    rig.sidecar.stock('2317', 200);
    await rig.boot();
    await rig.serve();
};
afterEach(async () => { await rig.close(); });

async function call<R extends ApiRoute>(route: R, id: string, body?: ApiRequest<R>): Promise<ApiResponse<R>> {
    const [method, target] = route.split(' ') as [string, string];
    const r = await rig.call(method, target.replace(':id', encodeURIComponent(id)), { body });
    if (r.status !== 200) throw new Error(`${route} ${r.status} ${r.text}`);
    return r.json as unknown as ApiResponse<R>;
}
let requests = 0;
/** 建立 → 預覽 → 啟用 */
async function create(over: Partial<Parameters<typeof priceInput>[0]> = {}, change: Partial<PlanInput> = {}): Promise<string> {
    const plan = { ...priceInput({ accountKey: ACCOUNT_KEY, ...over }), ...change };
    const d = await call('POST /cond/v1/drafts', '', { requestId: `e${++requests}`, plans: [plan], group: 'none', replaces: null });
    const { planIds } = await call('POST /cond/v1/drafts/:id/arm', d.draftId, { digest: d.digest, acknowledged: [...new Set(d.previews.flatMap(p => p.warnings))] });
    await rig.until(() => rig.sidecar.subscriptions.has(`${plan.contract.code}|Tick`));
    await rig.clock.advance(1_000);
    return planIds[0]!;
}
const view = (id: string): Promise<PlanView> => call('GET /cond/v1/plans/:id', id);
/** 在 journal 寫入符合的紀錄的前或後中止 */
function crashOn(match: (body: JournalBody) => boolean, when: 'before' | 'after'): void {
    const { journal } = (rig.engine.host as unknown as { deps: { journal: { append(epoch: number, at: number, bodies: JournalBody[]): unknown } } }).deps;
    const original = journal.append.bind(journal);
    const dead = rig.engine;
    journal.append = (epoch, at, bodies) => {
        if (!bodies.some(match)) return original(epoch, at, bodies);
        if (when === 'after') original(epoch, at, bodies);
        rig.kill(dead);
        throw new Error('crash');
    };
}
/** 觸發並等到送出後的核對完成 */
const fire = async (code = '2330', price = 940) => { await rig.trade(code, price); await rig.clock.advance(1_000); };
const heard = async () => { await new Promise(resolve => { setTimeout(resolve, 15); }); await rig.clock.advance(1_000); };

describe('建立到結束', () => {
    it('影子模式：留下觸發紀錄，沒有任何下單請求', async () => {
        await start({ env: { COND_ENGINE_SEND: 'off' } });
        const id = await create();
        await fire();
        const v = await view(id);
        expect(v.plan).toMatchObject({ status: 'done', reason: 'sendOff', result: 'shadow' });
        expect(v.intents).toMatchObject([{ dispatch: 'shadow', order: { side: 'Sell', quantity: 1 } }]);
        await rig.clock.advance(120_000);
        expect(rig.sidecar.count('/api/v1/order/place_order')).toBe(0);
        expect((await call('GET /cond/v1/plans', '')).plans).toHaveLength(1);
        const { events } = await call('GET /cond/v1/events', '');
        expect(events.filter(e => e.planId === id).length).toBeGreaterThanOrEqual(3);
    });

    it('模擬送單：部分成交 → 全部成交；重複的成交回報只算一次', async () => {
        await start();
        const id = await create({ code: '2317', price: 190, quantity: 3 });
        await fire('2317', 189);
        const trade = rig.sidecar.trades[0]!;
        expect((await view(id)).intents).toMatchObject([{ dispatch: 'accepted', order: { quantity: 3, price: 189 } }]);
        rig.sidecar.orderEvent(trade);
        rig.sidecar.fill(trade, 1);
        rig.sidecar.dealEvent(trade, 1, 'x1');
        rig.sidecar.dealEvent(trade, 1, 'x1');
        await heard();
        expect(await view(id)).toMatchObject({ plan: { status: 'firing' }, intents: [{ progress: { filled: 1, terminal: false } }] });
        rig.hold('2317', 4_000);
        await rig.clock.advance(5_000);
        // 還有 2 張在場上：可賣只剩 2 張
        const q = await rig.call('GET', `/cond/v1/closable?accountKey=${ACCOUNT_KEY}&code=2317`);
        expect(q.json).toMatchObject({ held: 4_000, available: 2_000 });
        rig.sidecar.fill(trade, 2);
        rig.sidecar.dealEvent(trade, 2, 'x2');
        await heard();
        expect(await view(id)).toMatchObject({ plan: { status: 'done', result: 'filled' }, intents: [{ progress: { filled: 3, terminal: true } }] });
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('沒有收到成交回報：由委託清單補上', async () => {
        await start();
        const id = await create();
        await fire();
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await rig.clock.advance(35_000);
        expect((await view(id)).plan).toMatchObject({ status: 'done', result: 'filled' });
    });

    it('逾時但已成立：以標記接回，之後照常成交，只送一次', async () => {
        await start();
        const id = await create();
        rig.sidecar.place = 'noReplyButPlaced';
        rig.unanswered = 1;
        await rig.trade('2330', 940);
        await rig.clock.advance(9_900);
        rig.unanswered = 0;
        await rig.clock.advance(3_000);
        const v = await view(id);
        expect(v.intents).toMatchObject([{ dispatch: 'accepted', ref: { tradeId: rig.sidecar.placed[0]!.id } }]);
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await rig.clock.advance(35_000);
        expect((await view(id)).plan).toMatchObject({ status: 'done', result: 'filled' });
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('拒絕：出場轉為需要確認，使用者確認後才再送一次；進場直接結束', async () => {
        await start();
        const id = await create();
        const buy = await create({ code: '2317', intent: 'entry', price: 190 });
        rig.sidecar.place = 'failed200';
        await fire();
        await fire('2317', 189);
        expect((await view(id)).plan).toMatchObject({ status: 'needsConfirm', reason: 'exitRefused' });
        expect((await view(buy)).plan.status).toBe('done');
        expect(rig.sidecar.placed).toHaveLength(2);
        rig.sidecar.place = 'accept';
        const offer = await call('POST /cond/v1/plans/:id/confirm-offer', id, { rev: (await view(id)).plan.rev });
        const confirming = call('POST /cond/v1/plans/:id/confirm', id, { confirmDigest: offer.confirmDigest });
        await rig.until(() => rig.sidecar.placed.length === 3);
        await rig.clock.advance(1_000);
        await confirming;
        expect((await view(id)).intents.map(i => i.dispatch).sort()).toEqual(['accepted', 'refused']);
        expect(new Set(rig.sidecar.placed.map(p => p.tag)).size).toBe(3);
    });
});

describe('重啟', () => {
    const reboot = async (during: () => void = () => undefined) => {
        await rig.api!.close();
        rig.kill();
        during();
        await rig.boot();
        await rig.serve();
    };

    it('委託在場上時重啟：接回同一筆，停機期間的成交補上，不重送', async () => {
        await start();
        const id = await create();
        await fire();
        rig.kill();
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await rig.clock.advance(60_000);
        await reboot();
        await rig.clock.advance(35_000);
        expect((await view(id)).plan).toMatchObject({ status: 'done', result: 'filled' });
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('監看中重啟：沒有穿價就繼續監看，之後照常送出', async () => {
        await start();
        const id = await create();
        await rig.trade('2330', 1_000);
        await reboot();
        await rig.trade('2330', 990);
        expect((await view(id)).plan.status).toBe('armed');
        await fire();
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('停機期間已穿價：先問，不自動送出', async () => {
        await start();
        const id = await create();
        await reboot(() => rig.sidecar.stock('2330', 940));
        await fire();
        expect((await view(id)).plan).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        expect(rig.sidecar.placed).toHaveLength(0);
    });

    it('重播得到與重啟前相同的狀態', async () => {
        await start();
        await create();
        await create({ code: '2317', price: 190 });
        await fire();
        await call('POST /cond/v1/pause-all', '', { reason: 'userPaused' });
        const before = structuredClone(rig.engine.host.engine);
        rig.kill();
        await rig.boot({ running: false });
        const after = rig.engine.host.engine;
        expect(after).toMatchObject({ plans: before.plans, intents: before.intents, reservations: before.reservations, pausedAll: before.pausedAll });
    });

    it('sidecar 也換了程序：全部暫停；新的委託編號以標記接回', async () => {
        await start();
        const id = await create();
        const other = await create({ code: '2317', price: 190 });
        await fire();
        rig.sidecar.restart('inst-2');
        await rig.clock.advance(6_000);
        await rig.until(() => rig.sidecar.streamCount === 1);
        await rig.clock.advance(35_000);
        expect((await view(other)).plan).toMatchObject({ status: 'paused', reason: 'instanceChanged' });
        expect((await view(id)).intents).toMatchObject([{ dispatch: 'accepted', ref: { instanceId: 'inst-2', tradeId: rig.sidecar.trades[0]!.order.id } }]);
        expect(rig.sidecar.placed).toHaveLength(1);
    });
});

describe('全部暫停與送單競態', () => {
    it.each(['/api/v1/portfolio/position_unit', '/api/v1/order/trades'])('讀取 %s 期間暫停：不送', async path => {
        await start();
        const id = await create();
        const release = rig.sidecar.hold(path);
        await rig.trade('2330', 940);
        expect(await call('POST /cond/v1/pause-all', '', { reason: 'riskLocked' })).toMatchObject({ alreadyDispatched: [] });
        release();
        await rig.clock.advance(5_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect((await view(id)).plan.status).toBe('paused');
    });

    it('等 /info 期間暫停：已有 intent 也不送', async () => {
        await start({ sendDelayMs: 20_000 });
        const id = await create();
        await rig.trade('2330', 940);
        expect((await view(id)).intents).toMatchObject([{ dispatch: 'prepared' }]);
        await call('POST /cond/v1/pause-all', '', { reason: 'userPaused' });
        await rig.clock.advance(25_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect((await view(id)).intents).toMatchObject([{ dispatch: 'notSent' }]);
    });

    it('請求已交給券商：回報來不及攔下，委託照常追蹤', async () => {
        await start();
        const id = await create();
        const release = rig.sidecar.hold('/api/v1/order/place_order');
        await rig.trade('2330', 940);
        expect(await call('POST /cond/v1/pause-all', '', { reason: 'userPaused' })).toMatchObject({ alreadyDispatched: [id] });
        release();
        await rig.settle();
        await rig.clock.advance(1_000);
        expect((await view(id)).intents).toMatchObject([{ dispatch: 'accepted' }]);
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await rig.clock.advance(35_000);
        expect((await view(id)).plan).toMatchObject({ status: 'done', result: 'filled' });
    });
});

describe('刪單', () => {
    const working = async () => {
        await start();
        const id = await create({ code: '2317', price: 190, quantity: 3 });
        await fire('2317', 189);
        return { id, intentKey: rig.intents(id)[0]!.key };
    };
    const cancels = () => Object.values(rig.engine.host.engine.cancels).map(c => c.status);

    it('部分成交後刪除：只送一次，委託終結後才算完成', async () => {
        const { id, intentKey } = await working();
        rig.sidecar.fill(rig.sidecar.trades[0]!, 1);
        await Promise.all([
            call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey }),
            call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey }),
        ]);
        await rig.clock.advance(35_000);
        expect(rig.sidecar.cancels).toEqual([rig.sidecar.placed[0]!.id]);
        expect(cancels()).toEqual(['confirmed']);
        expect(await view(id)).toMatchObject({ plan: { status: 'done', result: 'partial' }, intents: [{ progress: { filled: 1, cancelled: 2, terminal: true } }] });
    });

    it('刪單被拒：委託仍在場上，可以再刪一次', async () => {
        const { id, intentKey } = await working();
        rig.sidecar.cancel = 'refused400';
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey });
        await rig.clock.advance(1_000);
        expect(cancels()).toEqual(['refused']);
        expect((await view(id)).plan.status).toBe('firing');
        rig.sidecar.cancel = 'accept';
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey });
        await rig.clock.advance(35_000);
        expect(cancels()).toEqual(['refused', 'confirmed']);
    });

    it('刪單沒有回應：先是不明，由委託清單證明已刪', async () => {
        const { id, intentKey } = await working();
        rig.sidecar.cancel = 'noReplyButCancelled';
        rig.unanswered = 1;
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey });
        await rig.clock.advance(100);
        expect(cancels()).toEqual(['dispatchStarted']);
        await rig.clock.advance(9_800);
        rig.unanswered = 0;
        await rig.clock.advance(35_000);
        expect(cancels()).toEqual(['confirmed']);
        expect(rig.sidecar.cancels).toHaveLength(1);
    });

    it('送出刪單後中止再重啟：不重送，由委託清單接回', async () => {
        const { id, intentKey } = await working();
        rig.sidecar.cancel = 'noReplyButCancelled';
        rig.unanswered = 1;
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey });
        await rig.clock.advance(100);
        await rig.api!.close();
        rig.kill();
        rig.unanswered = 0;
        await rig.settle();
        await rig.boot();
        await rig.serve();
        await rig.clock.advance(35_000);
        expect(cancels()).toEqual(['confirmed']);
        expect(rig.sidecar.cancels).toHaveLength(1);
        expect((await view(id)).plan.status).toBe('done');
    });

    it('環境切到正式：不送出刪單', async () => {
        const { id, intentKey } = await working();
        rig.sidecar.onRequest = path => { if (path === '/api/v1/info') rig.sidecar.simulation = false; };
        await rig.clock.advance(5_000);
        await expect(call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey })).rejects.toThrow('ENV_MISMATCH');
        expect(rig.sidecar.cancels).toHaveLength(0);
    });
});

describe('刪單各時間點中斷', () => {
    it.each<['prepared' | 'dispatchStarted' | 'accepted', 'before' | 'after', number, string[]]>([
        ['prepared', 'before', 0, []],
        ['prepared', 'after', 0, ['notSent']],
        ['dispatchStarted', 'before', 0, ['notSent']],
        ['dispatchStarted', 'after', 0, ['unknown']],
        // 券商已收到：由委託清單證明
        ['accepted', 'before', 1, ['confirmed']],
        ['accepted', 'after', 1, ['confirmed']],
    ])('%s 落盤（%s）時中止：重啟後最多送一次刪單，沒刪成的可以再刪', async (status, when, sent, expected) => {
        await start();
        const id = await create({ code: '2317', price: 190, quantity: 3 });
        await fire('2317', 189);
        const intentKey = rig.intents(id)[0]!.key;
        crashOn(b => b.t === 'cancel' && b.cancel.status === status, when);
        await rig.call('POST', `/cond/v1/plans/${id}/cancel-order`, { body: { intentKey } });
        await rig.clock.advance(100);
        expect(rig.engine.host.writable).toBe(false);
        await rig.api!.close();
        await rig.boot();
        await rig.serve();
        await rig.clock.advance(35_000);
        const cancels = () => Object.values(rig.engine.host.engine.cancels).map(c => c.status);
        expect(rig.sidecar.cancels).toHaveLength(sent);
        expect(cancels()).toEqual(expected);
        if (sent) { expect((await view(id)).plan.status).toBe('done'); return; }
        expect((await view(id)).plan.status).toBe('firing');
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey });
        await rig.clock.advance(35_000);
        expect(rig.sidecar.cancels).toHaveLength(1);
        expect(cancels().at(-1)).toBe('confirmed');
        expect((await view(id)).plan.status).toBe('done');
    });

    it('送出刪單時發生例外：仍回報結果不明，不會停在途中', async () => {
        await start();
        const id = await create();
        await fire();
        rig.engine.client.cancelOrder = () => { throw new Error('unexpected'); };
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey: rig.intents(id)[0]!.key });
        await rig.clock.advance(1_000);
        expect(Object.values(rig.engine.host.engine.cancels).map(c => c.status)).toEqual(['unknown']);
        expect(rig.engine.dispatcher.busy).toBe(false);
    });

    it('全部暫停時仍可刪單', async () => {
        await start();
        const id = await create();
        await fire();
        await call('POST /cond/v1/pause-all', '', { reason: 'userPaused' });
        await call('POST /cond/v1/plans/:id/cancel-order', id, { intentKey: rig.intents(id)[0]!.key });
        await rig.clock.advance(35_000);
        expect(rig.sidecar.cancels).toHaveLength(1);
        expect((await view(id)).plan.status).toBe('done');
    });
});

describe('瀏覽器的風控', () => {
    const lease = (change: { locked?: boolean; entryBlocked?: boolean }) => call('POST /cond/v1/leases', '', {
        clientId: `desktop-${'0'.repeat(32)}`, label: '', locked: false, entryBlocked: false, exits: [], ...change,
    });

    it('當日虧損達上限：進場不送，出場照送', async () => {
        await start();
        const exit = await create();
        const entry = await create({ code: '2317', intent: 'entry', price: 190 });
        await lease({ entryBlocked: true });
        await fire('2317', 189);
        await fire();
        expect(rig.sidecar.placed.map(p => p.code)).toEqual(['2330']);
        expect((await view(entry)).plan).toMatchObject({ status: 'held', reason: 'entryBlocked' });
        expect((await view(exit)).plan.status).toBe('firing');
        expect((await call('GET /cond/v1/status', '')).pausedAll.on).toBe(false);
    });

    it('已在排隊的進場也擋下，同時排隊的出場照送；重啟後仍有效', async () => {
        await start({ sendDelayMs: 10_000 });
        const entry = await create({ code: '2317', intent: 'entry', price: 190 });
        await create();
        await rig.trade('2317', 189);
        await rig.trade('2330', 940);
        await lease({ entryBlocked: true });
        await rig.clock.advance(15_000);
        expect(rig.sidecar.placed.map(p => p.code)).toEqual(['2330']);
        expect(rig.intents(entry)[0]).toMatchObject({ dispatch: 'notSent' });
        rig.kill();
        await rig.boot({ running: false });
        expect(Object.values(rig.engine.host.engine.browsers)).toMatchObject([{ entryBlocked: true }]);
    });

    it('鎖單只在剛鎖上時暫停；恢復後的續租不再暫停，也不擋送單', async () => {
        await start();
        await create();
        await lease({ locked: true });
        const status = await call('GET /cond/v1/status', '');
        expect(status.pausedAll).toMatchObject({ on: true, reason: 'riskLocked' });
        await call('POST /cond/v1/resume-all', '', { rev: status.rev });
        await lease({ locked: true });
        expect((await call('GET /cond/v1/status', '')).pausedAll.on).toBe(false);
        await rig.trade('2330', 1_000);
        await fire();
        expect(rig.sidecar.placed).toHaveLength(1);
    });
});

it('換日清理後重啟：早已結束的不再出現，結果不明的留著', async () => {
    await start();
    const done = await create();
    await fire();
    rig.sidecar.fill(rig.sidecar.trades[0]!);
    await rig.clock.advance(35_000);
    const unknown = await create({ code: '2317', price: 190 });
    rig.sidecar.place = 'noReplyNotPlaced';
    rig.unanswered = 1;
    await rig.trade('2317', 189);
    await rig.clock.advance(9_900);
    rig.unanswered = 0;
    await rig.clock.advance(1_000);
    expect(rig.intents(unknown)[0]!.dispatch).toBe('unknown');
    rig.sidecar.trades.length = 0;
    // 33 天後的星期一 10:00
    await rig.clock.sleep(33 * 86_400_000);
    await rig.clock.advance(5_000);
    const ids = () => Object.keys(rig.engine.host.engine.plans);
    expect(ids()).toEqual([unknown]);
    expect(rig.intents(done)).toEqual([]);
    const before = structuredClone(rig.engine.host.engine);
    rig.kill();
    await rig.boot();
    expect(ids()).toEqual([unknown]);
    expect(rig.engine.host.engine).toMatchObject({ plans: before.plans, intents: before.intents, reservations: before.reservations });
    rig.engine.host.maybeRotate();
    rig.kill();
    await rig.boot();
    expect(ids()).toEqual([unknown]);
    expect(rig.sidecar.placed).toHaveLength(2);
});

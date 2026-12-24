import { POSITION_WAIT_MS } from './dispatch';
import { describe, expect, it } from 'vitest';
import type { GapKind } from './model';
import { at, leaf, prepares, World } from './test-kit';

const stop = () => leaf('price', { mode: 'touchLte', price: 95 });

/** 缺口前 100，缺口 sec 秒後第一筆是 after */
function through(kind: GapKind, sec: number, after: number, entry = false): { w: World; id: string; sent: boolean } {
    const w = new World();
    const id = entry ? w.armEntry([leaf('price', { mode: 'touchLte', price: 95 })]) : w.arm([stop()]);
    w.trade(100);
    const from = w.now;
    w.gapOpen(kind);
    w.now += sec * 1000;
    w.gapClose(kind, from);
    w.now += 500;
    return { w, id, sent: prepares(w.trade(after)).includes(id) };
}

describe('缺口後第一筆成交', () => {
    it.each(['maintenance', 'sleep', 'subscription', 'stream'] as const)('%s：出場 60 秒內自動、超過先問；進場一律先問', kind => {
        expect(through(kind, 60, 94).sent).toBe(true);
        const long = through(kind, 61, 94);
        expect(long.sent).toBe(false);
        expect(long.w.plan(long.id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        const entry = through(kind, 1, 94, true);
        expect(entry.sent).toBe(false);
        expect(entry.w.plan(entry.id).reason).toBe('crossedInGap');
    });

    it.each(['instance', 'restart', 'resume'] as const)('%s：不論長短，出場也先問', kind => {
        const r = through(kind, 1, 94);
        expect(r.sent).toBe(false);
        expect(r.w.plan(r.id).reason).toBe('crossedInGap');
    });

    it('未穿價：繼續監看，之後照常自動', () => {
        const { w, id, sent } = through('stream', 300, 99);
        expect(sent).toBe(false);
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('試撮不算第一筆；缺口沒結束前不判斷', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.gapOpen('stream');
        expect(prepares(w.trade(90))).toEqual([]);
        w.now += 70_000;
        w.gapClose('stream', w.now - 70_000);
        w.now += 1;
        w.trade(80, { simulated: true });
        expect(w.plan(id).status).toBe('armed');
        w.trade(94);
        expect(w.plan(id).status).toBe('needsConfirm');
    });

    it('重疊的缺口取聯集：各 40 秒、前後相連共 80 秒 → 先問', () => {
        const w = new World();
        const id = w.arm([stop()]);
        const t = w.now;
        w.gapOpen('stream', t);
        w.now = t + 30_000;
        w.gapOpen('subscription', t + 30_000);
        w.now = t + 40_000;
        w.gapClose('stream', t);
        expect(prepares(w.trade(94))).toEqual([]);
        w.now = t + 80_000;
        w.gapClose('subscription', t + 30_000);
        w.now += 100;
        w.trade(94);
        expect(w.plan(id).reason).toBe('crossedInGap');
    });

    it('只影響單一商品的缺口不影響其他商品；全域缺口可以逐檔結束', () => {
        const w = new World();
        const id = w.arm([stop()]);
        const other = { securityType: 'STK', exchange: 'TSE', code: '2002', targetCode: null, name: '' } as const;
        w.gapOpen('subscription', w.now, other);
        expect(prepares(w.trade(95))).toEqual([id]);
        const w2 = new World();
        const id2 = w2.arm([stop()]);
        w2.gapOpen('stream');
        w2.now += 1000;
        w2.gapClose('stream', w2.now - 1000, other);
        expect(prepares(w2.trade(95))).toEqual([]);
        w2.gapClose('stream', w2.now - 1000, { ...other, code: '2330' });
        w2.now += 1;
        expect(prepares(w2.trade(95))).toEqual([id2]);
    });

    it('缺口 15 秒仍未恢復：標示行情中斷，恢復後依長短處理', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const from = w.now;
        w.gapOpen('subscription');
        w.tick(14_000);
        expect(w.plan(id).status).toBe('armed');
        w.tick(1_000);
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'feedDown' });
        w.tick(20_000);
        w.gapClose('subscription', from);
        expect(w.plan(id).status).toBe('armed');
        w.now += 1;
        expect(prepares(w.trade(94))).toEqual([id]);
        w.expectReplayEqual();
    });
});

/** 一直讀不到：等到期限後才轉成先問 */
const waitedOut = (w: World, id: string) => {
    expect(w.plan(id).status).toBe('armed');
    w.now += POSITION_WAIT_MS;
    expect(w.prepare(id, { positions: null })).toEqual([]);
    return w.plan(id);
};

describe('缺口後自動出場的資料要求', () => {
    it('庫存必須在缺口結束後才開始查詢，讀不到就先問', () => {
        for (const [startedAt, ok] of [[-1, false], [1, true]] as const) {
            const { w, id } = through('stream', 30, 94);
            const end = w.now - 500;
            const keys = w.prepare(id, { positions: w.snapshot(10_000, end + startedAt) });
            expect(keys.length > 0).toBe(ok);
            if (!ok) expect(waitedOut(w, id)).toMatchObject({ status: 'needsConfirm', reason: 'positionUnknown' });
        }
        const { w, id } = through('stream', 30, 94);
        expect(w.prepare(id, { positions: null })).toEqual([]);
        expect(waitedOut(w, id).reason).toBe('positionUnknown');
    });

    it('庫存晚幾秒才讀到：留在觸發流程，讀到缺口之後的就送一次', () => {
        const { w, id } = through('stream', 30, 94);
        expect(w.prepare(id, { positions: null })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'armed', reason: null });
        w.now += 8_000;
        expect(w.prepare(id, { positions: w.snapshot(10_000) })).toHaveLength(1);
        expect(w.prepare(id)).toEqual([]);
        w.expectReplayEqual();
    });

    it('沒有缺口時，出場可用最近一次的庫存與委託', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        expect(w.prepare(id, { positions: null, orders: null })).toHaveLength(1);
    });
});

describe('跌破與持續條件', () => {
    const cross = () => leaf('price', { mode: 'crossDown', price: 95 });

    it('缺口前看過另一側、恢復後已在這一側：視為缺口中穿價', () => {
        const run = (sec: number, seen: boolean) => {
            const w = new World();
            const id = w.arm([cross()]);
            w.trade(seen ? 100 : 94);
            w.gapOpen('stream');
            w.now += sec * 1000;
            w.gapClose('stream', w.now - sec * 1000);
            w.now += 1;
            return { w, id, sent: prepares(w.trade(94)).length > 0 };
        };
        expect(run(30, true).sent).toBe(true);
        const long = run(90, true);
        expect(long.w.plan(long.id).reason).toBe('crossedInGap');
        const unseen = run(90, false);
        expect(unseen.sent).toBe(false);
        expect(unseen.w.plan(unseen.id).status).toBe('armed');
        unseen.w.trade(96);
        expect(prepares(unseen.w.trade(94))).toEqual([unseen.id]);
    });

    it('重啟後由 journal 記得看過另一側；只有 snapshot 時不確定就先問', () => {
        const w = new World();
        const seen = w.arm([cross()]);
        w.trade(100);
        w.restart();
        w.now += 1;
        w.trade(94);
        expect(w.plan(seen).reason).toBe('crossedInGap');

        const w2 = new World();
        const never = w2.arm([cross()]);
        w2.trade(94);
        w2.restart();
        w2.now += 1;
        w2.trade(94);
        expect(w2.plan(never).status).toBe('armed');

        const w3 = new World();
        const unsure = w3.arm([cross()]);
        w3.trade(94);
        w3.restart({ snapshot: true });
        w3.now += 1;
        w3.trade(94);
        expect(w3.plan(unsure).reason).toBe('crossedInGap');
    });

    it('掛單量要重新持續 S 秒才成立；恢復時已符合的，持續到期後仍套用缺口規則', () => {
        const run = (entry: boolean) => {
            const w = new World();
            const l = leaf('bookLevel', { book: 'bid', price: 99, cmp: 'lte', volume: 10, holdSec: 5 });
            const id = entry ? w.armEntry([l], { price: { kind: 'limitOffset', base: 'last', ticks: 0 } }) : w.arm([l]);
            w.trade(100);
            w.gapOpen('stream');
            w.now += 10_000;
            w.gapClose('stream', w.now - 10_000);
            w.now += 1;
            const first = prepares(w.book([[99, 5]], [[100, 5]]));
            w.now += 5000;
            return { w, id, first, second: prepares(w.book([[99, 5]], [[100, 5]])) };
        };
        const exit = run(false);
        expect([exit.first, exit.second]).toEqual([[], [exit.id]]);
        const entry = run(true);
        expect([entry.first, entry.second]).toEqual([[], []]);
        expect(entry.w.plan(entry.id).reason).toBe('crossedInGap');
    });
});

describe('時間條件的缺口', () => {
    it('重啟時還沒到時間：照常自動；缺口中到時間：依規則', () => {
        const w = new World();
        const id = w.arm([leaf('flatten', { time: '13:20' })]);
        w.restart();
        w.goto(at('13:20'));
        expect(w.effects.filter(e => e.type === 'prepare')).toHaveLength(1);
        expect(w.plan(id).status).toBe('armed');

        const w2 = new World(at('13:19'));
        const id2 = w2.arm([leaf('flatten', { time: '13:20' })]);
        w2.now = at('13:21');
        w2.restart();
        w2.tick(1000);
        expect(w2.plan(id2)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });
});

describe('環境', () => {
    it('執行環境不符或未知：停下；切回來已穿價先問', () => {
        for (const env of ['production', null] as const) {
            const w = new World();
            const id = w.arm([stop()]);
            w.trade(100);
            w.sendGates({ env });
            expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'envMismatch' });
            expect(prepares(w.trade(90))).toEqual([]);
            w.now += 1000;
            w.sendGates({ env: 'simulation' });
            expect(w.plan(id).status).toBe('armed');
            w.now += 1;
            w.trade(94);
            expect(w.plan(id).reason).toBe('crossedInGap');
        }
    });

    it('網頁服務連不到：停止送單，恢復後先問', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.sendGates({ webReachable: false });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'webUnreachable' });
    });

    it('instance 改變：全部暫停', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.instanceId = 'i2';
        w.sendGates({ instanceId: 'i2' });
        expect(w.plan(id)).toMatchObject({ status: 'paused', reason: 'instanceChanged' });
        expect(w.state.engine.pausedAll).toMatchObject({ on: true, reason: 'instanceChanged' });
        w.command({ op: 'resumeAll', reason: 'userPaused' });
        w.now += 1;
        w.trade(94);
        expect(w.plan(id).reason).toBe('crossedInGap');
    });

    it('原因換成另一個時更新顯示，不會誤恢復', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.sendGates({ env: null });
        w.sendGates({ env: 'simulation', webReachable: false });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'webUnreachable' });
        w.expectReplayEqual();
    });
});

describe('與瀏覽器停損停利互斥', () => {
    const digest = (exits: unknown[] | null, more = {}) => ({
        clientId: 'pc', label: 'PC', locked: false, receivedAt: 0, leaseUntil: 0,
        exits: exits && exits.map((e, i) => ({ id: `${i}`, source: 'trigger', env: 'simulation', accountKey: 'acc-1', code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash', ...(e as object) })), ...more,
    }) as never;

    it('同一部位停下；租約過期或看不到（null）都不解除；明確移除或使用者解除才恢復', () => {
        const w = new World();
        const id = w.arm([stop()]);
        const entry = w.armEntry([leaf('price', { mode: 'touchGte', price: 105 })]);
        w.command({ op: 'browser', digest: digest([{}]) });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'browserConflict' });
        expect(w.plan(entry).status).toBe('armed');
        w.tick(1000);
        w.command({ op: 'browser', digest: digest(null) });
        expect(w.plan(id).status).toBe('held');
        w.command({ op: 'browser', digest: digest([]) });
        expect(w.plan(id).status).toBe('armed');
        w.command({ op: 'browser', digest: digest([{ code: null, cond: null, side: null, lot: null }]) });
        expect(w.plan(id).status).toBe('held');
        w.command({ op: 'dismissBrowser', clientId: 'pc' });
        expect(w.plan(id).status).toBe('armed');
        w.expectReplayEqual();
    });

    it('不同帳戶、商品、信用別、方向、環境不衝突', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.command({ op: 'browser', digest: digest([{ accountKey: 'z' }, { code: '2002' }, { cond: 'MarginTrading' }, { side: 'Buy' }, { env: 'production' }]) });
        expect(w.plan(id).status).toBe('armed');
    });

    it('觸發後、送出前才出現衝突：不送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        const [key] = w.prepare(id);
        w.command({ op: 'browser', digest: digest([{}]) });
        expect(w.start(key!)).toMatchObject({ ok: false, reason: 'browserConflict' });
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitNotSent' });
    });
});

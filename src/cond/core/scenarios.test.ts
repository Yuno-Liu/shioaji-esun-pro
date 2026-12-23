// 移植上游 src/lib/execution/scenarios/ 中屬於第一批的情境（檔名即測試名稱）；差異寫在各測試內。

import { describe, expect, it } from 'vitest';
import { core } from './index';
import { leaf, prepares, World } from './test-kit';

const stop = (price = 100) => leaf('price', { mode: 'touchLte', price });

describe('上游情境', () => {
    it('trigger-fire-once：碰到只觸發一次，成交後結束，之後的成交不再送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(101);
        expect(prepares(w.trade(100))).toEqual([id]);
        const key = w.send(id);
        w.trade(99);
        w.accept(key, 'o1');
        w.deal('o1', 1, 's1');
        w.trade(98);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        expect(w.effects.filter(e => e.type === 'dispatch')).toHaveLength(1);
    });

    it('trigger-not-sent-no-resend：確定未送出也不自動重送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const key = w.send(id);
        w.result(key, { status: 'notSent', code: 'x', message: '', ref: null });
        for (const p of [99, 105, 98]) w.trade(p);
        expect(w.intents(id)).toHaveLength(1);
        expect(w.effects.filter(e => e.type === 'prepare')).toHaveLength(1);
    });

    it('trigger-simtrade-ignored：試撮與非正數價格不觸發', () => {
        const w = new World();
        w.arm([stop()]);
        expect(prepares(w.trade(90, { simulated: true }))).toEqual([]);
        expect(prepares(w.trade(0))).toEqual([]);
        expect(prepares(w.trade(-1))).toEqual([]);
        expect(prepares(w.trade(100))).toHaveLength(1);
    });

    it('restart-mid-flight-unknown-reconciled：送出後當機 → 不明，不重送，以標記接上並計入成交', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const key = w.send(id);
        const tag = w.state.engine.intents[key]!.tag;
        w.restart();
        expect(w.state.engine.intents[key]!.dispatch).toBe('unknown');
        w.now += 1;
        expect(prepares(w.trade(90))).toEqual([]);
        w.orderList([w.row({ tag, filled: 1, terminal: true })]);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        w.expectReplayEqual();
    });

    it('restart-unknown-reconciled-not-sent：清單沒有標記也維持不明（本設計與上游不同）', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const key = w.send(id);
        w.restart();
        w.step({ type: 'orderList', now: w.now, instanceId: 'i1', refreshed: true, rows: [] });
        expect(w.state.engine.intents[key]!.dispatch).toBe('unknown');
        expect(w.plan(id).status).toBe('firing');
    });

    it('restore-past-needs-confirm-keep：重啟後第一筆已穿價 → 先問（本設計沒有「保留並等回升」，由使用者重新建立）', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(105);
        w.restart({ reopen: false });
        w.now += 1000;
        expect(prepares(w.trade(90))).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        w.gapClose('restart', w.now);
        w.now += 1;
        w.trade(98);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        w.trade(97);
        expect(w.intents(id)).toEqual([]);
    });

    it('restore-not-past-normal：重啟後未穿價 → 照常自動', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.restart();
        w.now += 1;
        w.trade(101);
        expect(prepares(w.trade(100))).toEqual([id]);
    });

    it('env-switch-isolation：切到正式環境停下，切回後第一筆決定', () => {
        const w = new World();
        const past = w.arm([stop(100)]);
        const safe = w.arm([stop(90)]);
        w.sendGates({ env: 'production' });
        expect(prepares(w.trade(80))).toEqual([]);
        w.now += 1000;
        w.sendGates({ env: 'simulation' });
        w.now += 1;
        expect(prepares(w.trade(95))).toEqual([]);
        expect(w.plan(past).status).toBe('needsConfirm');
        expect(prepares(w.trade(90))).toEqual([safe]);
    });

    it('disconnect-short-long-stall：短暫中斷照常，超過 60 秒由第一筆決定', () => {
        const w = new World();
        const a = w.arm([stop(100)]);
        const b = w.arm([stop(98)]);
        w.trade(105);
        const cut = (ms: number) => { const from = w.now; w.gapOpen('stream'); w.tick(ms); w.gapClose('stream', from); w.now += 1; };
        cut(30_000);
        expect(prepares(w.trade(100))).toEqual([a]);
        cut(60_001);
        expect(prepares(w.trade(97))).toEqual([]);
        expect(w.plan(b)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('unknown-outcome-live：不明之後的成交不重送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const key = w.send(id);
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        for (const p of [99, 105, 98]) w.trade(p);
        expect(w.intents(id)).toHaveLength(1);
        w.command({ op: 'resolve', intentKey: key, decision: { result: 'notSent' } });
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'closedUnknown' });
    });

    it('stock-limit-price-on-tick-grid：委託價一定在升降單位上，且不比要求的差', () => {
        const w = new World();
        const sell = w.arm([stop()], { price: { kind: 'limitOffset', base: 'last', ticks: 0 } });
        const buy = w.armEntry([stop()], { price: { kind: 'limitOffset', base: 'last', ticks: 0 } });
        w.trade(100);
        // 讀到的參考價不在檔位上時：賣出往上、買進往下
        w.prepare(sell, { contract: w.facts({ last: 99.93 }) });
        w.prepare(buy, { contract: w.facts({ last: 99.93 }) });
        expect(w.intents(sell)[0]!.order.price).toBe(100);
        expect(w.intents(buy)[0]!.order.price).toBe(99.9);
    });
});

describe('當機：每一筆紀錄之後中止', () => {
    it('重啟後狀態一定是未送出或不明，且不會再自動送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        const beforePrepare = w.journal.length;
        const key = w.send(id);
        w.accept(key, 'o1');
        const total = w.journal.length;
        const started = w.journal.findIndex(r => r.body.t === 'dispatchStarted');
        const accepted = w.journal.findIndex(r => r.body.t === 'dispatchResult');
        for (let n = beforePrepare; n <= total; n++) {
            const c = new World();
            c.journal = [...w.journal];
            c.now = w.now;
            c.restart({ upTo: n });
            const intent = c.state.engine.intents[key];
            if (intent) expect(intent.dispatch).toBe(n <= started ? 'notSent' : n <= accepted ? 'unknown' : 'accepted');
            c.now += 1;
            expect(prepares(c.trade(90))).toEqual([]);
            expect(core.finalCheck(c.state, key, c.gates)).not.toBeNull();
            expect(['needsConfirm', 'firing']).toContain(c.plan(id).status);
            c.expectReplayEqual();
        }
    });

    it('取代條件寫到一半：重啟後補取消舊的，不會兩邊都監看', () => {
        const w = new World();
        const a = w.arm([stop()]);
        const b = w.arm([stop()], {}, {}, a);
        const armed = w.journal.findIndex(r => r.body.t === 'planArmed' && r.body.plan.id === b);
        w.restart({ upTo: armed + 1 });
        expect([w.plan(a).status, w.plan(b).status]).toEqual(['cancelled', 'armed']);
    });
});

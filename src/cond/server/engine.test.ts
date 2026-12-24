// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeCore } from '../testing/fake-core';
import type { PlaceMode } from '../testing/fake-sidecar';
import { ACCOUNT_KEY, priceInput, OPEN_AT, Rig, type RigOptions } from '../testing/rig';

let rig: Rig;
const start = async (options: RigOptions = {}) => {
    rig = await Rig.create(options);
    rig.hold('2330', 5_000);
    rig.hold('2317', 5_000);
    rig.sidecar.stock('2317', 200);
    await rig.boot();
};
afterEach(async () => { await rig.close(); });

const exit = (over: Partial<Parameters<typeof priceInput>[0]> = {}) => priceInput({ accountKey: ACCOUNT_KEY, ...over });
const entry = (over: Partial<Parameters<typeof priceInput>[0]> = {}) => exit({ intent: 'entry', code: '2317', price: 190, ...over });
/** 推一筆會讓條件成立的成交 */
const fire = (code = '2330', price = 940) => rig.trade(code, price);

describe('送單', () => {
    it('條件成立送出一次，內容與標記正確，接受後等成交', async () => {
        await start();
        const plan = await rig.arm(exit());
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(1);
        const [sent] = rig.sidecar.placed;
        expect(sent!.tag).toMatch(/^c[0-9a-z]{5}$/);
        expect(sent!.body).toMatchObject({
            contract: { security_type: 'STK', region: 'TW', exchange: 'TSE', code: '2330', target_code: null },
            stock_order: { action: 'Sell', quantity: 1, price_type: 'LMT', order_lot: 'Common', order_cond: 'Cash', account: { account_id: '1234567' } },
        });
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'accepted', ref: { tradeId: sent!.id, instanceId: 'inst-1' } });
        rig.sidecar.fill(rig.sidecar.trades[0]!);
        await rig.clock.advance(31_000);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'done', result: 'filled' });
    });

    it('成交回報先到且重複：結果相同，只算一次', async () => {
        await start();
        const plan = await rig.arm(exit({ code: '2317', price: 190, quantity: 2 }));
        rig.sidecar.place = 'acceptWithEvents';
        await fire('2317', 189);
        await rig.until(() => rig.plan(plan.id).status === 'done');
        expect(rig.plan(plan.id).result).toBe('filled');
        expect(rig.intents(plan.id)[0]!.progress).toMatchObject({ filled: 2, terminal: true });
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it.each<[PlaceMode, string, string]>([
        ['failed200', 'refused', 'exitRefused'],
        ['refused400', 'refused', 'exitRefused'],
        ['notConnected503', 'notSent', 'exitNotSent'],
        ['waitingRefresh500', 'notSent', 'exitNotSent'],
    ])('%s：出場單轉為需要確認，不自動重送', async (mode, dispatch, reason) => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = mode;
        await fire();
        await rig.clock.advance(1_000);
        await fire('2330', 930);
        await rig.clock.advance(120_000);
        expect(rig.intents(plan.id).map(i => i.dispatch)).toEqual([dispatch]);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'needsConfirm', reason });
        expect(rig.sidecar.placed).toHaveLength(1);
        expect(JSON.stringify(rig.engine.host.engine)).not.toContain('1234567');
    });

    it('逾時但已成立：先是不明，以標記接回，不重送', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = 'noReplyButPlaced';
        rig.unanswered = 1;
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('dispatchStarted');
        await rig.clock.advance(9_000);
        rig.unanswered = 0;
        rig.sidecar.trades.splice(0).forEach(t => rig.sidecar.trades.push(t));
        await rig.clock.advance(3_000);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('accepted');
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('逾時且沒有成立：維持不明，依時程對帳，不重送', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = 'noReplyNotPlaced';
        rig.unanswered = 1;
        await fire();
        await rig.clock.advance(9_900);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('dispatchStarted');
        rig.unanswered = 0;
        await rig.clock.advance(1_000);
        const refreshes = () => rig.sidecar.requests.filter(r => r.path === '/api/v1/order/trades' && r.body.refresh === true).length;
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('unknown');
        expect(refreshes()).toBe(0);
        await rig.clock.advance(6_000);
        expect(refreshes()).toBe(1);
        await rig.clock.advance(45_000);
        expect(refreshes()).toBe(2);
        await rig.clock.advance(300_000);
        expect(refreshes()).toBe(3);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('unknown');
        expect(rig.sidecar.placed).toHaveLength(1);
    }, 20_000);

    it('連線中斷但已成立：視為不明並接回', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = 'closeButPlaced';
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.logs.some(l => l.includes('unknownOutcome'))).toBe(true);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('accepted');
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('預約單：接受並標記', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = 'reserved';
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'accepted', progress: { reserved: true } });
    });

    it('前一筆進場單沒有回應時，出場單照樣立刻送出', async () => {
        await start();
        await rig.arm(entry());
        await rig.arm(exit());
        rig.sidecar.place = 'noReplyNotPlaced';
        rig.unanswered = 1;
        await fire('2317', 189);
        await rig.clock.advance(100);
        rig.sidecar.place = 'accept';
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed.map(p => p.code)).toEqual(['2317', '2330']);
    });

    it('向券商對帳沒有回應時，出場單照樣送出', async () => {
        await start();
        await rig.arm(entry());
        await rig.arm(exit());
        rig.sidecar.place = 'noReplyNotPlaced';
        rig.unanswered = 1;
        await fire('2317', 189);
        await rig.clock.advance(9_900);
        rig.unanswered = 0;
        await rig.clock.advance(1_000);
        const release = rig.sidecar.hold('/api/v1/order/trades');
        await rig.clock.advance(6_000);
        expect(rig.sidecar.requests.some(r => r.path === '/api/v1/order/trades' && r.body.refresh === true)).toBe(true);
        rig.sidecar.place = 'accept';
        await fire();
        // 委託清單也讀不到：逾時 1 秒後以手上資料繼續
        await rig.clock.advance(1_500);
        expect(rig.sidecar.placed.map(p => p.code)).toEqual(['2317', '2330']);
        release();
    });

    it('同時排隊時出場優先', async () => {
        await start({ sendDelayMs: 60_000 });
        await rig.arm(entry());
        await rig.arm(exit());
        await fire('2317', 189);
        await fire();
        expect(rig.sidecar.placed).toHaveLength(0);
        await rig.clock.advance(60_000);
        expect(rig.sidecar.placed.map(p => p.code)).toEqual(['2330', '2317']);
    });

    it('影子模式：只記錄，不呼叫下單端點', async () => {
        await start({ env: { COND_ENGINE_SEND: 'off' } });
        const plan = await rig.arm(exit());
        await fire();
        await rig.clock.advance(5_000);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'done', result: 'shadow' });
        expect(rig.sidecar.count('/api/v1/order/place_order')).toBe(0);
        expect(() => rig.engine.client.placeOrder({ contract: {}, stock_order: {} })).toThrow();
        expect(() => rig.engine.client.cancelOrder('x')).toThrow();
    });
});

describe('模擬環境的三道保護：核心完全不檢查時仍各自有效', () => {
    const open = createFakeCore({ gateChecks: false });
    /** 條件在正常環境啟用後，再改變一件事 */
    const attempt = async (change: () => void) => {
        await start({ core: open });
        const plan = await rig.arm(exit());
        change();
        await fire();
        await rig.clock.advance(10_000);
        return rig.intents(plan.id)[0];
    };

    it('對照組：都符合時會送出', async () => {
        await attempt(() => undefined);
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it.each([undefined, '', 'true', 'False', '0', ' false'])('SJ_PRODUCTION=%j：不送', async value => {
        await start({ core: open, sendDelayMs: 15_000 });
        const plan = await rig.arm(exit());
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('prepared');
        Object.assign(rig.engine.config, { sjProduction: value });
        await rig.clock.advance(20_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'notSent', error: { code: 'productionBlocked' } });
    });

    it('sidecar 在 intent 落盤後切到正式環境：不送', async () => {
        await start({ core: open, sendDelayMs: 15_000 });
        const plan = await rig.arm(exit());
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('prepared');
        rig.sidecar.simulation = false;
        await rig.clock.advance(20_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'notSent', error: { code: 'envMismatch' } });
    });

    it('/info 讀不到新的：不送', async () => {
        const intent = await attempt(() => { rig.sidecar.hold('/api/v1/info'); });
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(intent).toMatchObject({ dispatch: 'notSent', error: { code: 'envMismatch' } });
    });

    it('條件屬於正式環境：不送', async () => {
        const forged: typeof open = {
            ...open,
            prepare: (state, planId, facts) => {
                const result = open.prepare(state, planId, facts);
                return JSON.parse(JSON.stringify(result).replaceAll('"env":"simulation"', '"env":"production"')) as typeof result;
            },
        };
        await start({ core: forged });
        const plan = await rig.arm(exit());
        await fire();
        await rig.clock.advance(3_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'notSent', error: { code: 'productionBlocked' } });
    });

    it('sidecar 換程序：不送，並全部暫停', async () => {
        await start({ core: open, sendDelayMs: 30_000 });
        const plan = await rig.arm(exit());
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('prepared');
        rig.sidecar.restart('inst-2');
        await rig.clock.advance(30_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'notSent', error: { code: 'instanceChanged' } });
        expect(rig.engine.host.engine.pausedAll).toMatchObject({ on: true, reason: 'instanceChanged' });
    });
});

describe('競態', () => {
    it('讀取期間全部暫停：不送', async () => {
        await start();
        const plan = await rig.arm(exit());
        const release = rig.sidecar.hold('/api/v1/portfolio/position_unit');
        await fire();
        expect(rig.engine.pauseAll('userPaused')).toBe(true);
        release();
        await rig.clock.advance(3_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.plan(plan.id).status).toBe('paused');
    });

    it('等待送單期間全部暫停：不送，記為未送出', async () => {
        await start({ sendDelayMs: 20_000 });
        const plan = await rig.arm(exit());
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('prepared');
        rig.engine.pauseAll('riskLocked');
        await rig.clock.advance(20_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('notSent');
        expect(rig.plan(plan.id).status).toBe('needsConfirm');
    });

    it('dispatchStarted 落盤之後才全部暫停：送出前仍會擋下', async () => {
        const base = createFakeCore();
        const late: typeof base = {
            ...base,
            startDispatch: (state, key, facts) => {
                const result = base.startDispatch(state, key, facts);
                // 模擬 fsync 期間狀態改變
                return { ...result, state: { ...result.state, engine: { ...result.state.engine, pausedAll: { on: true, reason: 'userPaused', at: 1 } } } };
            },
        };
        await start({ core: late });
        const plan = await rig.arm(exit());
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('notSent');
    });

    it('等回應期間 sidecar 換程序：全部暫停，委託以標記接回', async () => {
        await start();
        const plan = await rig.arm(exit());
        const release = rig.sidecar.hold('/api/v1/order/place_order');
        await fire();
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('dispatchStarted');
        rig.sidecar.instanceId = 'inst-2';
        release();
        await rig.settle();
        await rig.clock.advance(3_000);
        expect(rig.engine.host.engine.pausedAll.on).toBe(true);
        expect(rig.sidecar.placed).toHaveLength(1);
        expect(rig.intents(plan.id)[0]).toMatchObject({ dispatch: 'accepted' });
    });

    it('網頁服務連續三次失敗後停止送單，恢復後才可再送', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.webUp = false;
        await rig.clock.advance(9_000);
        expect(rig.engine.webReachable).toBe(true);
        await rig.clock.advance(6_000);
        expect(rig.engine.webReachable).toBe(false);
        await fire();
        await rig.clock.advance(1_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.plan(plan.id)).toMatchObject({ status: 'held', reason: 'webUnreachable' });
        rig.sidecar.webUp = true;
        await rig.clock.advance(5_000);
        expect(rig.engine.webReachable).toBe(true);
    });
});

describe('網頁服務重啟後自動恢復', () => {
    let lost = 0;
    const boot = async (options: { running?: boolean } = {}) => {
        lost = 0;
        // 與 main.ts 相同：通知後就停止
        await rig.boot({ ...options, onWebLost: () => { lost += 1; rig.engine.stop(); } });
        await rig.settle();
    };

    it('連不到兩分鐘才要求結束，只要求一次；中途恢復就重新計算', async () => {
        rig = await Rig.create();
        await boot();
        rig.sidecar.webUp = false;
        await rig.clock.advance(110_000);
        rig.sidecar.webUp = true;
        await rig.clock.advance(5_000);
        rig.sidecar.webUp = false;
        await rig.clock.advance(110_000);
        expect(lost).toBe(0);
        await rig.clock.advance(15_000);
        expect(lost).toBe(1);
    });

    it('啟動後從來沒有連上過：不結束，避免一直重啟', async () => {
        rig = await Rig.create();
        rig.sidecar.webUp = false;
        await boot();
        await rig.clock.advance(300_000);
        expect(lost).toBe(0);
    });

    it('有委託在等回應時不結束，等到有結果才結束', async () => {
        rig = await Rig.create();
        await boot();
        let busy = true;
        Object.defineProperty(rig.engine.dispatcher, 'busy', { get: () => busy });
        rig.sidecar.webUp = false;
        await rig.clock.advance(180_000);
        expect(lost).toBe(0);
        busy = false;
        await rig.clock.advance(5_000);
        expect(lost).toBe(1);
    });

    it('在安全模式也會結束：重啟後手機才看得到狀態', async () => {
        rig = await Rig.create();
        fs.writeFileSync(path.join(rig.stateDir, 'snapshot.json'), '{');
        await boot({ running: false });
        expect(rig.engine.host.safeReason).toBe('corrupt');
        rig.sidecar.webUp = false;
        await rig.clock.advance(125_000);
        expect(lost).toBe(1);
    });
});

describe('當機與重啟', () => {
    const journalOf = () => (rig.engine.host as unknown as { deps: { journal: { append(epoch: number, at: number, bodies: { t: string }[]): unknown } } }).deps.journal;
    /** 在 journal 寫入某種紀錄的前或後中止 */
    const crashOn = (type: string, when: 'before' | 'after') => {
        const journal = journalOf();
        const original = journal.append.bind(journal);
        const dead = rig.engine;
        journal.append = (epoch, at, bodies) => {
            if (!bodies.some(b => b.t === type)) return original(epoch, at, bodies);
            if (when === 'after') original(epoch, at, bodies);
            rig.kill(dead);
            throw new Error('crash');
        };
    };

    it.each<[string, 'before' | 'after', number, string[]]>([
        ['intentsPrepared', 'before', 0, []],
        ['intentsPrepared', 'after', 0, ['notSent']],
        ['dispatchStarted', 'before', 0, ['notSent']],
        ['dispatchStarted', 'after', 0, ['unknown']],
        // 券商已收到：以標記接回
        ['dispatchResult', 'before', 1, ['accepted']],
        ['dispatchResult', 'after', 1, ['accepted']],
    ])('在 %s 落盤（%s）時中止：重啟後最多收到一次下單', async (type, when, placed, dispatch) => {
        await start();
        const plan = await rig.arm(exit());
        crashOn(type, when);
        await fire().catch(() => undefined);
        await rig.clock.advance(100);
        expect(rig.engine.host.writable).toBe(false);
        await rig.boot();
        await rig.clock.advance(20_000);
        await rig.trade('2330', 930);
        await rig.clock.advance(20_000);
        expect(rig.sidecar.placed).toHaveLength(placed);
        expect(rig.intents(plan.id).map(i => i.dispatch)).toEqual(dispatch);
        // 重啟期間已穿價：一律先問，不自動補送
        if (!placed && dispatch[0] !== 'unknown') expect(rig.plan(plan.id).status).toBe('needsConfirm');
    });

    it('送出後、收到結果前中止：重啟後為不明，接回後不重送', async () => {
        await start();
        const plan = await rig.arm(exit());
        rig.sidecar.place = 'noReplyButPlaced';
        rig.unanswered = 1;
        await fire();
        expect(rig.sidecar.placed).toHaveLength(1);
        rig.kill();
        rig.unanswered = 0;
        await rig.settle();
        const release = rig.sidecar.hold('/api/v1/order/trades');
        await rig.boot({ running: false });
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('unknown');
        release();
        await rig.until(() => rig.engine.ready);
        await rig.clock.advance(20_000);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('accepted');
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('落盤失敗：不送出，進入安全模式', async () => {
        await start();
        const plan = await rig.arm(exit());
        journalOf().append = () => { throw new Error('ENOSPC'); };
        await fire();
        await rig.clock.advance(5_000);
        expect(rig.engine.host.safeReason).toBe('writeFailed');
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.plan(plan.id).status).toBe('armed');
    });

    it('舊封存檔刪不掉：照常監看與寫入，只記一筆警告', async () => {
        // 14:00 之後每天輪替一次
        await start({ at: Date.UTC(2026, 11, 23, 5, 59, 30) });
        const plan = await rig.arm(exit());
        const old = path.join(rig.stateDir, 'archive', 'journal-000000000001.jsonl');
        fs.writeFileSync(old, '');
        fs.utimesSync(old, new Date(0), new Date(0));
        const rm = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('EBUSY'); });
        try {
            await rig.clock.advance(100_000);
        } finally {
            rm.mockRestore();
        }
        expect(rig.logs.join('\n')).toContain('archivePruneFailed');
        expect(rig.engine.host.safeReason).toBeNull();
        expect(rig.engine.pauseAll('userPaused')).toBe(true);
        expect(rig.plan(plan.id).status).toBe('paused');
    });

    it('全部暫停在重啟後仍然有效', async () => {
        await start();
        await rig.arm(exit());
        rig.engine.pauseAll('riskLocked');
        rig.kill();
        await rig.boot();
        expect(rig.engine.host.engine.pausedAll).toMatchObject({ on: true, reason: 'riskLocked' });
        await fire();
        await rig.clock.advance(20_000);
        expect(rig.sidecar.placed).toHaveLength(0);
    });

    it('輪替後重啟：狀態與歷程相同', async () => {
        await start({ at: OPEN_AT + 4.5 * 3600_000 });
        const plan = await rig.arm(exit());
        rig.engine.host.maybeRotate();
        rig.engine.pauseAll('userPaused');
        const history = [...rig.engine.host.history];
        rig.kill();
        await rig.boot();
        expect(rig.plan(plan.id).status).toBe('paused');
        expect(rig.engine.host.history.slice(0, history.length)).toEqual(history);
    });
});

describe('雙實例', () => {
    it('新實例啟動後，舊的不再寫入與送單', async () => {
        await start();
        const plan = await rig.arm(exit());
        const old = rig.engine;
        rig.sidecar.stock('2330', 940);
        const next = await rig.boot({ sendDelayMs: 15_000 });
        await fire();
        await rig.clock.advance(20_000);
        expect(old.host.safeReason).toBe('superseded');
        expect(next.host.safeReason).toBeNull();
        // 重啟缺口中已穿價：新實例先問；舊實例沒有送
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(next.host.engine.plans[plan.id]!.status).toBe('needsConfirm');
    });

    it('舊實例已在等待送單：新實例出現後不再送出', async () => {
        await start({ sendDelayMs: 10_000 });
        await rig.arm(exit());
        await fire();
        const old = rig.engine;
        expect(rig.intents()[0]!.dispatch).toBe('prepared');
        await rig.boot({ running: false, sendDelayMs: 15_000 });
        await rig.clock.advance(30_000);
        expect(old.host.safeReason).toBe('superseded');
        expect(rig.sidecar.placed).toHaveLength(0);
    });

    it('取得世代後的等待期間不送單', async () => {
        await start({ sendDelayMs: 15_000 });
        await rig.arm(exit());
        await fire();
        await rig.clock.advance(5_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        await rig.clock.advance(15_000);
        expect(rig.sidecar.placed).toHaveLength(1);
    });
});

import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { DraftContext } from './contract';
import { FEATURES, FIRST_BATCH_FEATURES, type Leaf, type LeafKind, type PlanInput } from './model';
import { ACCOUNT, at, CHEAP, ENTRY, leaf, planInput, World } from './test-kit';

const stop = () => leaf('price', { mode: 'touchLte', price: 95 });
const draft = (w: World, plans: PlanInput[], ctx: Partial<DraftContext> = {}, group: 'none' | 'oco' | 'ladder' = 'none', replaces: string | null = null) =>
    core.buildDraft(w.state, { plans, group, replaces }, w.ctx(ctx));
const code = (r: ReturnType<typeof draft>) => (r.ok ? null : r.code);
const one = (r: ReturnType<typeof draft>) => { if (!r.ok) throw new Error(JSON.stringify(r)); return { plan: r.plans[0]!, preview: r.previews[0]! }; };

describe('尚未開放的功能', () => {
    const later: { [K in Exclude<LeafKind, 'bookLevel' | 'bookDrop' | 'bookRatio' | 'price' | 'changePct' | 'dayExtreme' | 'flatten' | 'atTime' | 'dayVolume'>]: Leaf } = {
        trailing: leaf('trailing', { activateAt: null, giveback: { kind: 'pct', value: 1 }, direction: 'fromHigh' }),
        limitOpen: leaf('limitOpen', { limit: 'up' }),
        largeTrade: leaf('largeTrade', { volume: 1, tickSide: 'any' }),
        burst: leaf('burst', { volume: 1, windowSec: 1 }),
        vwap: leaf('vwap', { mode: 'crossUp' }),
        positionPnl: leaf('positionPnl', { cmp: 'gte', unit: 'pct', value: 1 }),
    };
    it.each(Object.entries(later))('%s', (_k, l) => expect(code(draft(new World(), [planInput([l])]))).toBe('FEATURE_NOT_ENABLED'));

    it('其他商品、組合、零股、信用、放空、期貨、興櫃、夜盤；即使伺服器全部開啟也一樣', () => {
        const w = new World();
        const all = { features: FEATURES };
        const fut = { ...CHEAP, securityType: 'FUT' as const };
        const inputs: PlanInput[] = [
            planInput([leaf('price', { mode: 'touchLte', price: 20 }, 0, CHEAP)]),
            planInput([stop()], {}, { protect: { stop: null, take: null, trail: null, exitPrice: { kind: 'market' } } }),
            planInput([stop()], { lot: 'IntradayOdd' }),
            planInput([stop()], { cond: 'MarginTrading' }),
            planInput([stop()], { daytradeShort: true }),
            planInput([stop()], { side: 'Buy' }),
            planInput([stop()], { ...ENTRY, side: 'Sell' }),
            planInput([leaf('price', { mode: 'touchLte', price: 20 }, 0, fut)], {}, { contract: fut }),
            planInput([stop()], {}, { contract: { ...planInput([]).contract, exchange: 'OES' } }),
            planInput([stop()], {}, { validity: { kind: 'date', date: '2026-12-24', session: 'night' } }),
            planInput([later.vwap]),
        ];
        for (const p of inputs) expect(code(draft(w, [p], all))).toBe('FEATURE_NOT_ENABLED');
        for (const g of ['oco', 'ladder'] as const) expect(code(draft(w, [planInput([stop()]), planInput([stop()])], all, g))).toBe('FEATURE_NOT_ENABLED');
    });

    it('伺服器沒有開啟的功能也擋下', () => {
        const w = new World();
        expect(code(draft(w, [planInput([stop()])], { features: [] }))).toBe('FEATURE_NOT_ENABLED');
        expect(code(draft(w, [planInput([stop(), stop()])], { features: FIRST_BATCH_FEATURES.filter(f => f !== 'and') }))).toBe('FEATURE_NOT_ENABLED');
    });
});

describe('環境與帳戶', () => {
    it('正式環境、環境不符、找不到帳戶、安全模式', () => {
        const w = new World();
        const g = w.ctx().gates;
        const acc = (env: 'simulation' | 'production' | null, more = {}) => ({ accounts: [{ account: { ...ACCOUNT, ...more }, env, usable: true }] });
        const p = [planInput([stop()])];
        expect(code(draft(w, p, { gates: { ...g, env: 'production' } }))).toBe('PRODUCTION_DISABLED');
        expect(code(draft(w, p, acc('production')))).toBe('PRODUCTION_DISABLED');
        expect(code(draft(w, p, acc(null)))).toBe('ENV_MISMATCH');
        expect(code(draft(w, p, { gates: { ...g, env: null } }))).toBe('ENV_MISMATCH');
        expect(code(draft(w, p, acc('simulation', { broker: 'esun' })))).toBe('FEATURE_NOT_ENABLED');
        expect(code(draft(w, p, { accounts: [] }))).toBe('NOT_FOUND');
        expect(code(draft(w, p, { gates: { ...g, safeMode: true } }))).toBe('SAFE_MODE');
        expect(code(draft(w, p, { contracts: [] }))).toBe('FEED_UNAVAILABLE');
    });
});

describe('內容檢查', () => {
    it('價格級距、時間、期限、數量', () => {
        const w = new World();
        const bad = (l: Leaf[], a = {}, more: Partial<PlanInput> = {}) => code(draft(w, [planInput(l, a, more)]));
        expect(bad([stop()], { price: { kind: 'fixed', price: 95.03 } })).toBe('INVALID_INPUT');
        expect(bad([leaf('bookLevel', { book: 'bid', price: 95.03, cmp: 'lte', volume: 1, holdSec: 0 })])).toBe('INVALID_INPUT');
        expect(bad([leaf('atTime', { at: w.now - 1 })])).toBe('INVALID_INPUT');
        expect(bad([leaf('atTime', { at: at('13:30') })])).toBe('INVALID_INPUT');
        expect(bad([leaf('atTime', { at: at('08:59', '2026-12-24') })], {}, { validity: { kind: 'date', date: '2026-12-25', session: 'day' } })).toBe('INVALID_INPUT');
        expect(bad([leaf('flatten', { time: '13:30' })])).toBe('INVALID_INPUT');
        expect(bad([leaf('flatten', { time: '13:20' })], ENTRY)).toBe('INVALID_INPUT');
        expect(bad([stop()], { ...ENTRY, quantity: 'allClosable' })).toBe('INVALID_INPUT');
        for (const date of ['2026-12-22', '2026-12-26']) expect(bad([stop()], {}, { validity: { kind: 'date', date, session: 'day' } })).toBe('INVALID_INPUT');
        expect(bad([stop()], {}, { validity: { kind: 'date', date: '2027-01-25', session: 'day' } })).toBe('LIMIT_EXCEEDED');
        expect(bad([stop()], { ...ENTRY, guard: { min: 120, max: null } })).toBe('INVALID_INPUT');
        expect(bad([stop()], { extra: 1 } as never)).toBe('INVALID_INPUT');
    });

    it('上限：張數、金額、啟用中條件、監看商品', () => {
        const w = new World();
        const { limits } = w.ctx();
        expect(code(draft(w, [planInput([stop()], { quantity: 11 })]))).toBe('LIMIT_EXCEEDED');
        expect(code(draft(w, [planInput([stop()], ENTRY)], { limits: { ...limits, amountPerOrder: 1_000 } }))).toBe('LIMIT_EXCEEDED');
        expect(code(draft(w, [planInput([stop()], { quantity: 2 })], { limits: { ...limits, amountPerOrder: 1_000 } }))).toBeNull();
        const id = w.arm([stop()]);
        expect(code(draft(w, [planInput([stop()])], { limits: { ...limits, activePlans: 1 } }))).toBe('LIMIT_EXCEEDED');
        expect(code(draft(w, [planInput([stop()])], { limits: { ...limits, activePlans: 1 } }, 'none', id))).toBeNull();
        expect(code(draft(w, [planInput([stop()])], { limits: { ...limits, watchedSymbols: 0 } }))).toBe('LIMIT_EXCEEDED');
    });

    it('可賣量不足或讀不到', () => {
        const w = new World();
        expect(code(draft(w, [planInput([stop()], { quantity: 3 })], { positions: w.snapshot(2999) }))).toBe('INSUFFICIENT_POSITION');
        expect(code(draft(w, [planInput([stop()], { quantity: 'allClosable' })], { positions: w.snapshot(999) }))).toBe('INSUFFICIENT_POSITION');
        const empty = { ...w.state, runtime: { ...w.state.runtime, positions: {} } };
        expect(core.buildDraft(empty, { plans: [planInput([stop()])], group: 'none', replaces: null }, w.ctx({ positions: null }))).toMatchObject({ ok: false, code: 'INSUFFICIENT_POSITION' });
    });

    it('瀏覽器已有同一部位的停損停利', () => {
        const w = new World();
        w.command({ op: 'browser', digest: { clientId: 'a', label: '', locked: false, entryBlocked: false, receivedAt: 0, leaseUntil: 0, exits: [{ id: '1', source: 'flatten', env: 'simulation', accountKey: 'acc-1', code: null, side: null, lot: null, cond: null }] } });
        expect(code(draft(w, [planInput([stop()])]))).toBe('BROWSER_CONFLICT');
        expect(code(draft(w, [planInput([stop()], ENTRY)]))).toBeNull();
    });

    it('取代：不存在、已送出、已結束', () => {
        const w = new World();
        const id = w.arm([stop()]);
        expect(code(draft(w, [planInput([stop()])], {}, 'none', 'toString'))).toBe('NOT_FOUND');
        w.trade(95);
        w.prepare(id);
        expect(code(draft(w, [planInput([stop()])], {}, 'none', id))).toBe('ALREADY_DISPATCHED');
        const b = w.arm([stop()]);
        w.command({ op: 'cancel', planId: b });
        expect(code(draft(w, [planInput([stop()])], {}, 'none', b))).toBe('BAD_STATE');
    });

    it('編號不足丟出例外', () => expect(() => draft(new World(), [planInput([stop()])], { ids: [] })).toThrow());
});

describe('預覽', () => {
    it('一句話描述、實際委託、最壞金額、警告', () => {
        const w = new World();
        const { plan, preview } = one(draft(w, [planInput([stop()], { quantity: 2 })], { contracts: [w.facts({ dayTrade: null })], positions: w.snapshot(2500) }));
        expect(plan).toMatchObject({ status: 'draft', digest: '', rev: 0, validity: { endAt: at('13:30'), session: 'day' } });
        expect(preview.sentence).toBe('台積電：當成交價≤ 95 元時，自動以跌停價賣出 2 張（有效到 2026-12-23 13:30）');
        expect(preview).toMatchObject({ orders: [{ price: 90, quantity: 2 }], worstAmount: 180_000, closable: { oddShares: 500 } });
        expect(preview.warnings.sort()).toEqual(['noDaytrade', 'oddSharesNotSold']);
    });

    it('條件已成立、先問我、市價、測試模式、共用部位、掛單消失', () => {
        const w = new World();
        w.arm([stop()]);
        w.last = 94;
        const g = w.ctx().gates;
        const r = one(draft(w, [planInput([stop()], { price: { kind: 'market' } }, { onFire: 'ask' })], { gates: { ...g, send: 'off' } }));
        expect([...r.preview.warnings].sort()).toEqual(['alreadyTrue', 'askOnly', 'closingAuction', 'shadowMode', 'sharedPosition']);
        const b = one(draft(w, [planInput([leaf('bookLevel', { book: 'ask', price: 95, cmp: 'lte', volume: 1, holdSec: 0 })], ENTRY)]));
        expect(b.preview.warnings).toEqual(['limitMayNotFill', 'askWhenEmpty']);
        expect(b.preview.closable).toBeNull();
    });

    it('進場護欄：依設定價 ±2%，使用者只能收窄', () => {
        const w = new World();
        const guard = (g: { min: number | null; max: number | null }) => one(draft(w, [planInput([leaf('price', { mode: 'touchGte', price: 100 })], { ...ENTRY, guard: g })])).plan.action.guard;
        expect(guard({ min: null, max: null })).toEqual({ min: 98, max: 102 });
        expect(guard({ min: 99, max: 110 })).toEqual({ min: 99, max: 102 });
    });

    it('收盤後建立：期限是下一個交易日，並記下收盤價供比對', () => {
        const w = new World(at('15:00', '2026-12-25'));
        const { plan } = one(draft(w, [planInput([stop()])]));
        expect(plan.validity.endAt).toBe(at('13:30', '2026-12-28'));
        expect(plan.lastClose).toEqual({ date: '2026-12-25', price: 100 });
        expect(one(draft(new World(), [planInput([stop()])])).plan.lastClose).toBeNull();
    });
});

describe('確認內容的固定字串', () => {
    it('與欄位順序、狀態、時間無關；內容不同就不同', () => {
        const w = new World();
        const { plan } = one(draft(w, [planInput([stop()])]));
        const text = core.canonicalPlan(plan);
        const shuffled = Object.fromEntries(Object.entries(plan).reverse()) as typeof plan;
        expect(core.canonicalPlan({ ...shuffled, status: 'armed', rev: 9, digest: 'x', updatedAt: 1 })).toBe(text);
        expect(core.canonicalPlan({ ...plan, action: { ...plan.action, quantity: 2 } })).not.toBe(text);
        expect(core.canonicalPlan({ ...plan, env: 'production' })).not.toBe(text);
        expect(core.canonicalPlan({ ...plan, replaces: 'p' })).not.toBe(text);
    });
});

describe('查詢', () => {
    it('監看清單、可能失去保護的部位、歷程', () => {
        const w = new World();
        const id = w.arm([stop()]);
        expect(w.effects.filter(e => e.type === 'watch')).toHaveLength(1);
        expect(core.watched(w.state).map(c => c.code)).toEqual(['2330']);
        expect(core.unprotected(w.state)).toHaveLength(1);
        w.trade(95);
        const key = w.send(id);
        w.accept(key, 'o1');
        w.deal('o1', 1, 's1');
        expect(core.watched(w.state)).toEqual([]);
        expect(core.unprotected(w.state)).toEqual([]);
        expect(core.view(w.state, 'nope', w.now)).toBeNull();
        const texts = w.journal.map(r => core.history(r, w.state.engine)).filter(h => h?.planId === id).map(h => h!.text);
        expect(texts).toEqual([
            expect.stringContaining('已啟用：台積電'), '條件成立', '已觸發', '準備送出：賣出 1 張，限價 90 元', '送出委託', '券商已接受委託',
            '委託更新：成交 1 張，委託已結束', '已結束（全部成交）',
        ]);
    });
});

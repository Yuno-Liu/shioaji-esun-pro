// 建立表單：每種條件的檢查、送出格式、期限、修改既有條件（時間一律以 UTC 計算，CI 的時區是 UTC）
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, FEATURES, FIRST_BATCH_FEATURES, type Leaf } from '../../../cond/core/model';
import { INFO, NOW, plan, REF, stopLeaf } from './cond-test-data';
import {
    closedFeatures, defaultDay, enabledKinds, fillDefaultPrices, firstBadStep, fixedPriceFix, formFromPlan, hints, leafProblems, maxLeaves, newForm, newLeaf, nextLeafId,
    snapPrice, stepPrice, stepProblems, toPlanInput, type BatchKind, type CheckContext, type WizardForm,
} from './wizard-model';

const ctx: CheckContext = { now: NOW, contract: INFO, limits: DEFAULT_LIMITS, closableLots: 3, last: 1000 };
const seed = { contract: REF, accountKey: 'k' };
const form = (over: Partial<WizardForm> = {}, purpose: WizardForm['purpose'] = 'custom'): WizardForm => ({ ...newForm(purpose, NOW, seed), ...over });
const withLeaf = (kind: BatchKind, f: Record<string, string> = {}) => form({ leaves: [newLeaf(kind, 'c1', f)] });

describe('條件的輸入與送出格式', () => {
    const cases: [BatchKind, Record<string, string>, unknown][] = [
        ['price', { mode: 'touchLte', price: '950' }, { mode: 'touchLte', price: 950 }],
        ['changePct', { dir: 'down', pct: '3.5' }, { cmp: 'lte', pct: -3.5 }],
        ['changePct', { dir: 'up', pct: '2' }, { cmp: 'gte', pct: 2 }],
        ['bookLevel', { book: 'ask', price: '1005', cmp: 'gte', volume: '1,200', holdSec: '0' }, { book: 'ask', price: 1005, cmp: 'gte', volume: 1200, holdSec: 0 }],
        ['bookDrop', { price: '995', dropPct: '40', windowSec: '15', minBase: '100' }, { book: 'bid', price: 995, dropPct: 40, windowSec: 15, minBase: 100 }],
        ['bookRatio', { ratio: '2.5' }, { cmp: 'gte', ratio: 2.5, holdSec: 3 }],
        ['dayExtreme', { extreme: 'low' }, { extreme: 'low' }],
        ['dayVolume', { volume: '20000' }, { volume: 20000 }],
        ['atTime', { date: '2026-12-23', time: '11:15' }, { at: Date.UTC(2026, 11, 23, 3, 15) }],
        ['flatten', { time: '13:20' }, { time: '13:20' }],
    ];
    it.each(cases)('%s %o', (kind, f, params) => {
        const v = withLeaf(kind, f);
        expect(leafProblems(v.leaves[0]!, ctx)).toEqual({});
        const leaf = toPlanInput(v).rule.all[0]!;
        expect(leaf).toMatchObject({ id: 'c1', kind, contract: REF, params });
        expect(leaf.latchSec).toBe(kind === 'bookDrop' || kind === 'dayExtreme' ? 5 : 0);
    });

    it.each<[BatchKind, Record<string, string>, string, string]>([
        ['price', { price: '' }, 'price', '請輸入價格'],
        ['price', { price: 'abc' }, 'price', '請輸入數字'],
        ['price', { price: '0' }, 'price', '大於 0'],
        ['price', { price: '1002' }, 'price', '1,000 或 1,005'],
        ['changePct', { pct: '0' }, 'pct', '0.01 到 10%'],
        ['changePct', { pct: '1.234' }, 'pct', '2 位小數'],
        ['bookLevel', { price: '1000', volume: '0' }, 'volume', '1 到'],
        ['bookLevel', { price: '1000', volume: '1.5' }, 'volume', '整數'],
        ['bookLevel', { price: '1000', holdSec: '301' }, 'holdSec', '0 到 300 秒'],
        ['bookDrop', { price: '1000', dropPct: '101' }, 'dropPct', '1 到 100%'],
        ['bookDrop', { price: '1000', windowSec: '0' }, 'windowSec', '1 到 300 秒'],
        ['bookDrop', { price: '1000', minBase: '' }, 'minBase', '原本至少要有'],
        ['bookRatio', { ratio: '101' }, 'ratio', '到 100 倍'],
        ['dayExtreme', { extreme: '' }, 'extreme', '請選一個'],
        ['dayVolume', { volume: '0' }, 'volume', '1 到'],
        ['atTime', { date: '2026-12-23', time: '09:30' }, 'time', '已經過了'],
        ['atTime', { date: '2026-12-22' }, 'date', '已經過了'],
        ['atTime', { date: '2026-12-26' }, 'date', '週末'],
        ['atTime', { date: '2026-12-24', time: '13:30' }, 'time', '開盤時間內'],
        ['atTime', { date: '2027-02-01' }, 'date', '最久'],
        ['flatten', { time: '08:59' }, 'time', '開盤時間內'],
    ])('%s %o → %s', (kind, f, key, text) => {
        const v = withLeaf(kind, f);
        expect(leafProblems(v.leaves[0]!, ctx)[`c1.${key}`]).toContain(text);
        expect(firstBadStep(v, ctx)).toBe('rules');
    });

    it('跌停以下只提醒、不擋；多個條件說明要同時成立', () => {
        const v = form({ leaves: [newLeaf('price', 'c1', { price: '850' }), newLeaf('dayExtreme', 'c2')] });
        expect(stepProblems(v, 'rules', ctx)).toEqual({});
        expect(hints(v, 'rules', ctx).join()).toContain('超出今天的漲跌停範圍');
        expect(hints(v, 'rules', ctx).join()).toContain('同時成立');
        expect(hints(v, 'rules', ctx).join()).toContain('保留 5 秒');
        expect(nextLeafId(v.leaves)).toBe('c3');
    });
});

describe('目的的預設值', () => {
    it('停損：到價（不是跌破）、賣出全部可賣、市價；價格帶低 5%、停利高 5%，並貼齊跳動單位', () => {
        const v = fillDefaultPrices(newForm('exit', NOW, seed), INFO, 1003, NOW);
        expect(v.leaves[0]!.f).toEqual({ mode: 'touchLte', price: '953' });
        expect(toPlanInput(v)).toMatchObject({ accountKey: 'k', onFire: 'send', protect: null, validity: { kind: 'today' }, action: { side: 'Sell', intent: 'exit', quantity: 'allClosable', cond: 'Cash', lot: 'Common', price: { kind: 'market' }, tif: 'IOC' } });
        const take = fillDefaultPrices(form({ leaves: [newLeaf('price', 'c1', { mode: 'touchGte' })] }, 'exit'), INFO, 1000, NOW);
        expect(take.leaves[0]!.f.price).toBe('1050');
    });
    it('已填的價格不會被改；沒有成交價用參考價', () => {
        const typed = form({ leaves: [newLeaf('price', 'c1', { price: '940' })] }, 'exit');
        expect(fillDefaultPrices(typed, INFO, 1000, NOW)).toBe(typed);
        expect(fillDefaultPrices(newForm('entry', NOW, seed), INFO, null, NOW).leaves[0]!.f.price).toBe('1000');
    });
    it('買進：觸發價加 2 檔、當天有效；賣出的檔數是負的', () => {
        const v = form({ lots: '2', leaves: [newLeaf('price', 'c1', { price: '1000' })] }, 'entry');
        expect(toPlanInput(v).action).toMatchObject({ side: 'Buy', intent: 'entry', quantity: 2, price: { kind: 'limitOffset', base: 'trigger', ticks: 2 }, tif: 'ROD' });
        expect(toPlanInput({ ...v, side: 'Sell', all: false }).action).toMatchObject({ intent: 'exit', quantity: 2, price: { ticks: -2 } });
        expect(toPlanInput({ ...v, priceMode: 'limit' }).action.price).toEqual({ kind: 'limitUp' });
        expect(toPlanInput({ ...v, side: 'Sell', all: true, priceMode: 'limit' }).action.price).toEqual({ kind: 'limitDown' });
        expect(toPlanInput({ ...v, priceMode: 'fixed', fixed: '995', min: '990', max: '1005' }).action).toMatchObject({ price: { kind: 'fixed', price: 995 }, guard: { min: 990, max: 1005 } });
    });
    it('收盤前出清：只有一個時間條件', () => {
        const v = newForm('flatten', NOW, seed);
        expect(v.leaves.map(l => l.kind)).toEqual(['flatten']);
        expect(firstBadStep(v, ctx)).toBeNull();
        expect(maxLeaves(FIRST_BATCH_FEATURES, 'flatten')).toBe(1);
    });
});

describe('下單方式與期限的檢查', () => {
    const good = form({ leaves: [newLeaf('price', 'c1', { price: '950' })] }, 'exit');
    it('張數：整數、每筆上限、可賣數量、沒有整張', () => {
        const some = { ...good, all: false };
        expect(stepProblems({ ...some, lots: '0' }, 'action', ctx).lots).toContain('1 以上');
        expect(stepProblems({ ...some, lots: '11' }, 'action', ctx).lots).toContain('最多 10 張');
        expect(stepProblems({ ...some, lots: '4' }, 'action', ctx).lots).toBe('超過目前可賣的張數');
        expect(stepProblems({ ...some, lots: '4' }, 'action', { ...ctx, closableLots: null })).toEqual({});
        expect(stepProblems(good, 'action', { ...ctx, closableLots: 0 }).all).toContain('沒有整張');
    });
    it('價格範圍與限價要合理', () => {
        expect(stepProblems({ ...good, min: '1000', max: '900' }, 'action', ctx).max).toContain('高於');
        expect(stepProblems({ ...good, priceMode: 'fixed', fixed: '900', min: '950' }, 'action', ctx).fixed).toContain('不在');
        expect(stepProblems({ ...good, priceMode: 'fixed', fixed: '' }, 'action', ctx).fixed).toBe('請輸入價格');
        expect(stepProblems({ ...good, priceMode: 'offset', ticks: '51' }, 'action', ctx).ticks).toContain('0 到 50');
        expect(hints({ ...good, min: '930' }, 'action', ctx).join()).toContain('停損可能因此不會送出');
    });
    it('自己指定的價格超出今天的漲跌停：說明條件成立時會怎樣，提供改用停板價；在範圍內不提醒', () => {
        const at = (side: 'Buy' | 'Sell', fixed: string) => fixedPriceFix({ ...good, side, priceMode: 'fixed', fixed }, ctx);
        expect(at('Buy', '1105')).toEqual({ text: '1,105 元高於今天的漲停價 1,100 元。條件成立時會改用 1,100 元。', label: '改用漲停價', price: '1100' });
        expect(at('Sell', '899')).toEqual({ text: '899 元低於今天的跌停價 900 元。條件成立時會改用 900 元。', label: '改用跌停價', price: '900' });
        expect(at('Sell', '1105')).toMatchObject({ text: expect.stringContaining('不會直接送出，會先問你'), label: '改用漲停價' });
        expect(at('Buy', '899')).toMatchObject({ text: expect.stringContaining('不會直接送出，會先問你'), label: '改用跌停價' });
        for (const ok of ['1100', '900', '1000', '', 'abc', '0']) expect(at('Buy', ok)).toBeNull();
        expect(fixedPriceFix({ ...good, priceMode: 'market', fixed: '1105' }, ctx)).toBeNull();
    });
    it('漲跌停不是今天的、不知道，或條件不只今天有效：委託價與觸發價都不拿來判斷', () => {
        const v = { ...good, side: 'Buy' as const, priceMode: 'fixed' as const, fixed: '1105', leaves: [newLeaf('price', 'c1', { price: '850' })] };
        const said = (over: Partial<WizardForm>, c: Partial<CheckContext> = {}) =>
            [fixedPriceFix({ ...v, ...over }, { ...ctx, ...c }) !== null, hints({ ...v, ...over }, 'rules', { ...ctx, ...c }).join().includes('今天不會成立')];
        expect(said({})).toEqual([true, true]);
        for (const contract of [undefined, { ...INFO, update_date: '2026/12/22' }, { ...INFO, update_date: '' }, { ...INFO, limit_up: 0, limit_down: 0 }]) expect(said({}, { contract })).toEqual([false, false]);
        // 台北已經是隔天凌晨（UTC 還是同一天）
        expect(said({}, { now: Date.UTC(2026, 11, 23, 16, 30) })).toEqual([false, false]);
        expect(said({ validity: 'date', date: '2026-12-24' })).toEqual([false, false]);
        expect(said({ validity: 'date', date: '2026-12-23' })).toEqual([true, true]);
        const later = [...v.leaves, newLeaf('atTime', 'c2', { date: '2026-12-24', time: '10:00' })];
        expect(said({ leaves: later })).toEqual([false, false]);
    });
    it('買進金額超過每筆上限會提醒，賣出不提醒', () => {
        expect(hints({ ...good, side: 'Buy', all: false, lots: '2' }, 'action', ctx).join()).toContain('超過每筆買進上限 1,000,000 元');
        // 賣出不看金額：高價股 1 張就可能超過
        expect(hints({ ...good, all: false, lots: '2' }, 'action', ctx).join()).not.toContain('上限');
        expect(hints({ ...good, all: false, lots: '1' }, 'action', { ...ctx, last: 500 }).join()).not.toContain('上限');
    });
    it('收盤後與週末改成下一個平日；期限要涵蓋指定時間', () => {
        expect(defaultDay(NOW)).toEqual({ today: true, date: '2026-12-23' });
        expect(defaultDay(Date.UTC(2026, 11, 23, 5, 30))).toEqual({ today: false, date: '2026-12-24' });
        // 台北週六 00:30（UTC 週五 16:30）
        expect(defaultDay(Date.UTC(2026, 11, 25, 16, 30))).toEqual({ today: false, date: '2026-12-28' });
        expect(stepProblems(good, 'validity', { ...ctx, now: Date.UTC(2026, 11, 23, 6, 0) }).validity).toContain('已經收盤');
        const late = { ...good, leaves: [newLeaf('atTime', 'c1', { date: '2026-12-25', time: '10:00' })] };
        expect(stepProblems(late, 'validity', ctx).validity).toContain('2026-12-25');
        const dated = { ...late, validity: 'date' as const, date: '2026-12-25' };
        expect(stepProblems(dated, 'validity', ctx)).toEqual({});
        expect(toPlanInput(dated).validity).toEqual({ kind: 'date', date: '2026-12-25', session: 'day' });
        expect(hints(dated, 'validity', ctx).join()).toContain('除權息');
        expect(stepProblems({ ...dated, date: '2027-03-01' }, 'validity', ctx).date).toContain('最久');
    });
});

describe('開放範圍', () => {
    it('第一批以外的功能即使伺服器開放也不出現', () => {
        expect(enabledKinds(FEATURES, 'custom')).toEqual(['price', 'changePct', 'bookLevel', 'bookDrop', 'bookRatio', 'dayExtreme', 'dayVolume', 'atTime']);
        expect(closedFeatures(FEATURES)).toEqual(expect.arrayContaining(['移動停利', '分批進出']));
        expect(closedFeatures(FEATURES)).toHaveLength(FEATURES.length - FIRST_BATCH_FEATURES.length);
    });
    it('伺服器沒開放的不出現；沒有「同時成立」時只能一個條件', () => {
        expect(enabledKinds(['price'], 'custom')).toEqual(['price']);
        expect(enabledKinds(['price'], 'flatten')).toEqual([]);
        expect(maxLeaves(['price'], 'custom')).toBe(1);
        expect(maxLeaves(FIRST_BATCH_FEATURES, 'custom')).toBe(4);
    });
});

describe('修改既有條件', () => {
    it('帶回表單再送出，內容相同', () => {
        const leaves: Leaf[] = [
            stopLeaf,
            { id: 'x', kind: 'bookDrop', contract: REF, params: { book: 'bid', price: 950, dropPct: 50, windowSec: 10, minBase: 50 }, latchSec: 9 },
            { id: 'y', kind: 'changePct', contract: REF, params: { cmp: 'lte', pct: -3 }, latchSec: 0 },
        ];
        const p = plan({ rule: { all: leaves }, onFire: 'ask', note: '備註' });
        const input = toPlanInput(formFromPlan(p)!);
        expect(input).toEqual({ accountKey: 'key-sim', contract: REF, rule: { all: leaves }, onFire: 'ask', action: p.action, validity: { kind: 'today' }, protect: null, note: '備註' });
        const last = { ...p, action: { ...p.action, quantity: 2, price: { kind: 'limitOffset', base: 'bid1', ticks: -3 }, tif: 'ROD' } } as const;
        expect(toPlanInput(formFromPlan(last)!).action).toEqual(last.action);
    });
    it('畫面做不出來的內容不開放修改', () => {
        const a = plan().action;
        expect(formFromPlan(plan({ action: { ...a, lot: 'IntradayOdd', quantity: 5 } }))).toBeNull();
        expect(formFromPlan(plan({ action: { ...a, tif: 'ROD' } }))).toBeNull();
        expect(formFromPlan(plan({ rule: { all: [{ id: 'c1', kind: 'limitOpen', contract: REF, params: { limit: 'up' }, latchSec: 5 }] } }))).toBeNull();
        expect(formFromPlan(plan({ group: { kind: 'oco', id: 'g' } }))).toBeNull();
        expect(formFromPlan(plan({ rule: { all: [{ ...stopLeaf, contract: { ...REF, code: '2317' } }] } }))).toBeNull();
    });
});

it('價格步進依跳動單位，往下跨級距用下方的單位', () => {
    expect(stepPrice(INFO, '1000', 1, null)).toBe('1005');
    expect(stepPrice(INFO, '1000', -1, null)).toBe('999');
    expect(stepPrice(INFO, '', 1, 500)).toBe('501');
    expect(snapPrice(INFO, 1002)).toBe(1000);
});

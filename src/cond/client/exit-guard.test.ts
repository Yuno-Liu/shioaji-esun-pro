// 瀏覽器停損停利的事前檢查與摘要：每一種觸價單指令、括號單、收盤前平倉、待確認都被擋下或列入摘要；沒有引擎時全部放行
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BracketPlan } from '../../lib/bracket-core';
import type { NewTrigger, TriggerOrder } from '../../lib/trigger-engine';
import type { PositionKey } from '../core/model';
import { condAccountKey } from './account-key';
import { recordEngineList, resetEngineLinkForTest, setEngineRefresh } from './engine-link';
import { assertNoServerExit, CHECKED_OPS, ENGINE_LIST_MAX_AGE_MS, STALE_LIST_TEXT, UNCHECKED_OPS, type GuardCommand } from './exit-guard';
import { bracketExit, triggerExit } from './exit-shape';

const account = { account_type: 'S', broker_id: '9A95', account_id: '0012345' } as const;
const ENV = '|simulation';
const NOW = Date.UTC(2026, 11, 23, 2, 0);

const stop: TriggerOrder = {
    id: 't1', code: '2330', orderCode: '2330', env: ENV, account, condition: 'below', price: 900, action: 'Sell', quantity: 2, kind: 'stop',
};
const without = ({ id: _id, ...rest }: TriggerOrder): NewTrigger => rest;
const engineExit = (over: Partial<PositionKey> = {}): PositionKey =>
    ({ env: 'simulation', accountKey: condAccountKey(account), code: '2330', cond: 'Cash', exitSide: 'Sell', ...over });
const list = (engineExits: PositionKey[], requestedAt = Date.now()) => recordEngineList({ requestedAt, watched: [], engineExits, conflicts: [] });
const run = (cmd: GuardCommand, triggers: TriggerOrder[] = [stop]) => () => assertNoServerExit(cmd, triggers);

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('localStorage', undefined);
    resetEngineLinkForTest();
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const n = without(stop);
const pending: TriggerOrder = { ...stop, id: 'p1', pending: { price: 890, at: NOW } };
const paused: TriggerOrder = { ...stop, id: 'z1', paused: true };
const flatten = (scope: 'code' | 'account'): NewTrigger => ({ ...n, action: 'Sell', quantity: 0, price: 0, time: { kind: 'flatten', at: NOW + 1000, scope } });

/** 會新增或啟動出場的每一種指令 */
const STARTS: [string, GuardCommand, TriggerOrder[]?][] = [
    ['新增停損', { op: 'add', trigger: n }],
    ['新增停利', { op: 'add', trigger: { ...n, kind: 'take', condition: 'above' } }],
    ['新增指定時間送單', { op: 'add', trigger: { ...n, time: { kind: 'send', at: NOW + 1000 } } }],
    ['新增收盤前平倉（此商品）', { op: 'add', trigger: flatten('code') }],
    ['新增收盤前平倉（此帳戶）', { op: 'add', trigger: flatten('account') }],
    ['新增賣出現股的觸價單（role entry）', { op: 'add', trigger: { ...n, role: 'entry' } }],
    ['整組新增：只有一邊衝突', { op: 'add-group', triggers: [{ ...n, action: 'Buy' }, n] }],
    ['圖表停損停利', { op: 'add-chart-exit', trigger: { ...n, closeOnly: true } }],
    ['增量', { op: 'modify', id: 't1', patch: { quantity: 3 } }],
    ['整組增量', { op: 'modify-group', patches: [{ id: 't1', patch: { quantity: 3 } }] }],
    ['恢復', { op: 'resume', id: 'z1' }, [paused]],
    ['整組恢復', { op: 'group', action: 'resume', ids: ['z1'] }, [paused]],
    ['待確認送出', { op: 'resolve-pending', id: 'p1', choice: 'send' }, [pending]],
];
/** 停止、減少或只是顯示 */
const HARMLESS: [string, GuardCommand, TriggerOrder[]?][] = [
    ['刪除', { op: 'remove', id: 't1' }],
    ['暫停', { op: 'pause', id: 't1' }],
    ['整組刪除', { op: 'group', action: 'remove', ids: ['t1'] }],
    ['整組暫停', { op: 'group', action: 'pause', ids: ['t1'] }],
    ['減量', { op: 'modify', id: 't1', patch: { quantity: 1 } }],
    ['修改已暫停的單', { op: 'modify', id: 'z1', patch: { price: 880, quantity: 9 } }, [paused]],
    ['待確認保留', { op: 'resolve-pending', id: 'p1', choice: 'keep' }, [pending]],
    ['待確認取消', { op: 'resolve-pending', id: 'p1', choice: 'cancel' }, [pending]],
    ['結果不明確認', { op: 'ack-exit', id: 'x' }],
    ['更新價格', { op: 'publish-prices' }],
    ['到價警示', { op: 'add', trigger: { ...n, kind: 'alert' } }],
    ['現股買進進場', { op: 'add', trigger: { ...n, role: 'entry', action: 'Buy' } }],
    ['現股當沖先賣', { op: 'add', trigger: { ...n, role: 'entry', daytradeShort: true } }],
    ['融券賣出', { op: 'add', trigger: { ...n, role: 'entry', orderCond: 'ShortSelling' } }],
];

describe('沒有部署引擎（這個頁面從未讀到清單）', () => {
    it.each([...STARTS, ...HARMLESS])('%s：放行', (_name, cmd, triggers) => {
        expect(run(cmd, triggers)).not.toThrow();
    });
});

describe('伺服器有同一部位的出場條件', () => {
    it.each(STARTS)('%s：擋下並說明', (_name, cmd, triggers) => {
        list([engineExit()]);
        expect(run(cmd, triggers)).toThrow(/伺服器條件單已有 2330.*賣出/);
    });
    it('改價也擋下', () => {
        list([engineExit()]);
        expect(run({ op: 'modify', id: 't1', patch: { price: 880 } })).toThrow(/伺服器條件單/);
    });
    it.each(HARMLESS)('%s：放行', (_name, cmd, triggers) => {
        list([engineExit()]);
        expect(run(cmd, triggers)).not.toThrow();
    });
    it('重送的同一個指令（requestId 已建立）不當成新的', () => {
        list([engineExit()]);
        const sent = { ...n, requestId: 'r1' };
        expect(run({ op: 'add', trigger: sent }, [{ ...stop, requestId: 'r1' }])).not.toThrow();
        expect(run({ op: 'add', trigger: sent }, [stop])).toThrow();
    });
    it('不同部位（環境、帳戶、商品、信用別、方向）不擋', () => {
        for (const other of [{ env: 'production' }, { accountKey: 'x' }, { code: '2317' }, { cond: 'MarginTrading' }, { exitSide: 'Buy' }] as const) {
            list([engineExit(other)]);
            expect(run({ op: 'add', trigger: n })).not.toThrow();
        }
        // 收盤前平倉不分方向與信用別
        list([engineExit({ cond: 'MarginTrading' })]);
        expect(run({ op: 'add', trigger: flatten('code') })).toThrow();
        list([engineExit({ code: '2317' })]);
        expect(run({ op: 'add', trigger: flatten('code') })).not.toThrow();
        expect(run({ op: 'add', trigger: flatten('account') })).toThrow();
    });
});

describe('連上過但清單逾時', () => {
    it.each(STARTS)('%s：拒絕並立刻重讀', (_name, cmd, triggers) => {
        const refresh = vi.fn();
        list([]);
        setEngineRefresh(refresh);
        expect(run(cmd, triggers)).not.toThrow();
        vi.advanceTimersByTime(ENGINE_LIST_MAX_AGE_MS + 1);
        expect(run(cmd, triggers)).toThrow(STALE_LIST_TEXT);
        expect(refresh).toHaveBeenCalled();
        list([]);
        expect(run(cmd, triggers)).not.toThrow();
    });
    it.each(HARMLESS)('%s：放行', (_name, cmd, triggers) => {
        list([]);
        vi.advanceTimersByTime(ENGINE_LIST_MAX_AGE_MS + 1);
        expect(run(cmd, triggers)).not.toThrow();
    });
    it('只改價（不增量）放行', () => {
        list([]);
        vi.advanceTimersByTime(ENGINE_LIST_MAX_AGE_MS + 1);
        expect(run({ op: 'modify', id: 't1', patch: { price: 880 } })).not.toThrow();
    });
    it('較早送出的回應晚到，不會蓋掉較新的清單', () => {
        list([engineExit()], NOW);
        list([], NOW - 5000);
        expect(run({ op: 'add', trigger: n })).toThrow();
    });
});

it('trigger-engine 的每一種指令都已決定要不要檢查（上游新增指令時這裡會失敗）', () => {
    const source = readFileSync(new URL('../../lib/trigger-engine.ts', import.meta.url), 'utf8');
    const type = /type Command =([\s\S]*?);\r?\n\r?\n/.exec(source)![1]!;
    const ops = [...type.matchAll(/\bop: '([\w-]+)'/g)].map(x => x[1]!).sort();
    expect([...CHECKED_OPS, ...UNCHECKED_OPS].sort()).toEqual(ops);
    expect(source).toContain('handle: cmd => { assertNoServerExit(cmd, triggers); return handleCommand(cmd); }');
});

describe('換成部位', () => {
    it('來源：觸價單、待確認、括號單的腿、收盤前平倉', () => {
        expect(triggerExit(stop)).toEqual({
            id: 't1', source: 'trigger', env: 'simulation', accountKey: condAccountKey(account), code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash',
        });
        expect(triggerExit(pending)!.source).toBe('pending');
        expect(triggerExit({ ...stop, bracketId: 'b' })!.source).toBe('bracket');
        expect(triggerExit(flatten('account'), 'f')).toMatchObject({ id: 'f', source: 'flatten', code: null, side: null, lot: null, cond: null });
        expect(triggerExit({ ...stop, orderLot: 'IntradayOdd' })!.lot).toBe('IntradayOdd');
    });
    it('期貨：用實際月份、信用別為 null；新倉不算，其他倉別無法排除', () => {
        const fut: TriggerOrder = { ...stop, code: 'TXFR1', orderCode: 'TXFA7', account: { ...account, account_type: 'F' }, role: 'entry' };
        expect(triggerExit(fut)).toMatchObject({ code: 'TXFA7', lot: 'Contract', cond: null });
        expect(triggerExit({ ...fut, octype: 'New' })).toBeNull();
    });
    it('玉山帳戶的環境看帳戶，不看永豐伺服器的模式', () => {
        expect(triggerExit({ ...stop, account: { ...account, broker_id: '8840' } })!.env).toBe('production');
        expect(triggerExit({ ...stop, env: '|production', account: { ...account, broker_id: '8840-SIM' } })!.env).toBe('simulation');
    });
    it('括號單：出場方向與進場相反', () => {
        const plan = { id: 'b1', env: ENV, account, market: 'stock', orderCode: '2330', action: 'Buy' } as BracketPlan;
        expect(bracketExit(plan)).toMatchObject({ id: 'b1', source: 'bracket', side: 'Sell', cond: 'Cash', lot: 'Common' });
    });
});

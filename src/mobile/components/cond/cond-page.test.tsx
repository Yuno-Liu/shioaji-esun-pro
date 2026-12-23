// 條件單清單與詳細面板：每一種錯誤狀態、分組、全部暫停只送一次、滑動前不送出、輪詢啟停、結果不明不重送
import { createElement, type ReactElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
    status: vi.fn(), plans: vi.fn(), plan: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), confirmOffer: vi.fn(), confirm: vi.fn(),
    resolve: vi.fn(), cancelIntentOrder: vi.fn(), pauseAll: vi.fn(), resumeAll: vi.fn(), dismissBrowser: vi.fn(),
}));
vi.mock('../../../cond/client/api', async original => ({ ...await original<typeof import('../../../cond/client/api')>(), condApi: api }));

import { resetCondStoreForTest } from '../../../cond/client/store';
import type { EngineStatus, PlanView } from '../../../cond/core/model';
import { noteEngineContact, resetEngineLinkForTest } from '../../../cond/client/engine-link';
import { CondPage } from './cond-page';
import { getCondWizardRequest, resetCondLinkForTest } from './cond-link';
import { fail, intent, notDeployed, NOW, offer, ok, order, plan, rejected, row, status, unknownOutcome, unreachable, view } from './cond-test-data';

let tree: ReactTestRenderer | undefined;
let engine: { status: EngineStatus; plans: PlanView[] };
const all = (id: string) => tree!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => { const n = all(id)[0]; if (!n) throw new Error(`${id} not found`); return n; };
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const click = async (id: string) => { await act(async () => { one(id).props.onClick?.({ preventDefault() {} }); }); await flush(); };
const slide = async (id: string) => {
    await flush(400);
    for (const key of ['End', 'Enter']) await act(async () => { one(`${id}-handle`).props.onKeyDown({ key, preventDefault() {} }); });
    await flush();
};
const slideOff = (id: string) => one(`${id}-handle`).props['aria-disabled'] === true;
const render = async (el: ReactElement = createElement(CondPage)) => { await act(async () => { tree = create(el); }); await flush(); };
const open = async (v: PlanView, detail: object = {}) => {
    engine.plans = [v];
    api.plan.mockImplementation(async () => ok({ ...engine.plans[0]!, history: [], candidates: [], ...detail }));
    await render();
    await click('cond-plan');
};

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    engine = { status: status(), plans: [] };
    for (const f of Object.values(api)) f.mockReset();
    api.status.mockImplementation(async () => ok(engine.status));
    api.plans.mockImplementation(async () => ok({ rev: engine.status.rev, plans: engine.plans }));
    api.plan.mockImplementation(async () => ok({ ...engine.plans[0]!, history: [], candidates: [] }));
    resetEngineLinkForTest();
    noteEngineContact(NOW);
});
afterEach(async () => {
    await act(async () => tree?.unmount());
    tree = undefined;
    resetCondStoreForTest();
    resetCondLinkForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('清單', () => {
    it('沒有條件：空白說明、可新增', async () => {
        await render();
        expect(text(one('cond-headline'))).toBe('監看中');
        expect(text(one('cond-env'))).toBe('模擬環境');
        expect(all('cond-empty')).toHaveLength(1);
        expect(text(one('cond-page'))).toContain('不會推播通知');
        await click('cond-create');
        expect(getCondWizardRequest()).not.toBeNull();
    });

    it('分三組並顯示原因', async () => {
        engine.plans = [view({ id: 'a' }), view({ id: 'b', status: 'needsConfirm', reason: 'crossedInGap' }), view({ id: 'c', status: 'done', result: 'filled' })];
        await render();
        expect(text(one('cond-group-attention'))).toContain('需要你處理（1）');
        expect(text(one('cond-group-attention'))).toContain('行情中斷期間已到價，沒有自動送出');
        expect(text(one('cond-group-watching'))).toContain('台積電 2330');
        expect(text(one('cond-group-watching'))).toContain('跌到 950 元以下');
        expect(text(one('cond-group-ended'))).toContain('全部成交');
    });

    it('讀到清單後斷線：狀態未知、舊清單標示時間、不能新增；重試後恢復', async () => {
        engine.plans = [view()];
        await render();
        api.status.mockResolvedValue(fail(unreachable));
        await flush(5_000);
        expect(text(one('cond-headline'))).toBe('目前狀態未知');
        expect(text(one('cond-env'))).toBe('環境未知');
        expect(text(one('cond-note-unreachable'))).toContain('無法連線條件單伺服器，目前狀態未知');
        expect(text(one('cond-stale-list'))).toContain('不是目前狀態');
        expect(text(one('cond-group-watching'))).toContain('上次是監看中');
        expect(text(one('cond-plan-status'))).toBe('上次：監看中');
        expect(one('cond-create').props.disabled).toBe(true);
        api.status.mockImplementation(async () => ok(engine.status));
        await click('cond-retry');
        expect(text(one('cond-headline'))).toBe('監看中');
        expect(all('cond-stale-list')).toHaveLength(0);
    });

    it('一開始就連不到：不顯示空清單，避免誤會成沒有條件', async () => {
        api.status.mockResolvedValue(fail(unreachable));
        api.plans.mockResolvedValue(fail(unreachable));
        await render();
        expect(all('cond-empty')).toHaveLength(0);
        expect(all('cond-note-unreachable')).toHaveLength(1);
    });

    it('沒有部署：不顯示內容並通知委託頁', async () => {
        resetEngineLinkForTest();
        api.status.mockResolvedValue(fail(notDeployed));
        api.plans.mockResolvedValue(fail(notDeployed));
        const onAbsent = vi.fn();
        await render(createElement(CondPage, { onAbsent }));
        expect(onAbsent).toHaveBeenCalled();
        expect(tree!.toJSON()).toBeNull();
    });

    it.each([
        ['測試中', { send: 'off' }, 'cond-note-shadow', '測試中：只記錄，不會送單'],
        ['安全模式', { safeMode: true, unprotected: [intent().position] }, 'cond-note-safeMode', '已停止送單'],
        ['停止進場', { entryStopped: { on: true, reason: 'entryStopped' } }, 'cond-note-entryStopped', '停損停利仍會送出'],
        ['只能查看', { exposure: { bind: 'network', basicAuth: false, serverNames: false, writable: false } }, 'cond-note-exposure', '沒有設定密碼'],
        ['正式環境', { env: 'production' }, 'cond-note-env', '只能在模擬環境'],
        ['網頁中斷', { webReachable: false }, 'cond-note-web', '已停止送單'],
    ] as const)('%s', async (_, over, id, words) => {
        engine.status = status(over as Partial<EngineStatus>);
        await render();
        expect(text(one(id))).toContain(words);
        if ('unprotected' in over) expect(text(one('cond-unprotected'))).toContain('2330 持股');
    });
});

describe('全部暫停與恢復', () => {
    it('連點只送一次，並說明來不及攔下的筆數', async () => {
        let done!: (v: unknown) => void;
        api.pauseAll.mockReturnValue(new Promise(r => { done = r; }));
        await render();
        const press = one('cond-pause-all').props.onClick;
        await act(async () => { press(); press(); });
        await act(async () => { press(); });
        expect(api.pauseAll).toHaveBeenCalledTimes(1);
        expect(api.pauseAll).toHaveBeenCalledWith('userPaused');
        await act(async () => { done(ok({ rev: 8, paused: 2, alreadyDispatched: ['x'] })); });
        await flush();
        expect(text(one('cond-action-note'))).toContain('已全部暫停（2 筆）');
        expect(text(one('cond-action-note'))).toContain('1 筆已在送出');
        expect(all('cond-orders-link')).toHaveLength(1);
    });

    it('沒有連到：明說尚未暫停', async () => {
        api.pauseAll.mockResolvedValue(fail(unreachable));
        await render();
        await click('cond-pause-all');
        expect(text(one('cond-action-note'))).toContain('尚未暫停');
    });

    it('恢復要滑動，並帶目前的版本', async () => {
        engine.status = status({ pausedAll: { on: true, reason: 'riskLocked', at: NOW } });
        api.resumeAll.mockResolvedValue(ok({ rev: 9, resumed: 1 }));
        await render();
        expect(text(one('cond-note-pausedAll'))).toContain('風控鎖單');
        await click('cond-resume-all');
        expect(api.resumeAll).not.toHaveBeenCalled();
        await slide('cond-resume-all-slide');
        expect(api.resumeAll).toHaveBeenCalledTimes(1);
        expect(api.resumeAll).toHaveBeenCalledWith(7);
    });
});

describe('輪詢', () => {
    it('在畫面上每 5 秒讀一次，離開就停止', async () => {
        await render();
        expect(api.status).toHaveBeenCalledTimes(1);
        await flush(5_000);
        expect(api.status).toHaveBeenCalledTimes(2);
        await act(async () => tree!.unmount());
        tree = undefined;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(api.status).toHaveBeenCalledTimes(2);
    });
});

describe('詳細', () => {
    it('條件目前值、不知道的原因、歷程', async () => {
        await open(
            view({}, { leaves: [{ leafId: 'c1', value: 'unknown', askFirst: null, observed: null, reason: 'feedDown', asOf: null }] }),
            { history: [{ seq: 1, at: NOW, planId: 'p1', text: '開始監看', reason: null }] },
        );
        expect(text(one('cond-detail-leaves'))).toContain('目前無法判斷：行情中斷，暫停判斷');
        expect(text(one('cond-detail-history'))).toContain('開始監看');
        expect(text(one('cond-detail'))).toContain('永豐模擬 ···456');
    });

    it('待確認：取得報價後滑動才送出，且只送一次', async () => {
        await open(view({ status: 'needsConfirm', reason: 'askFirst' }));
        api.confirmOffer.mockResolvedValue(ok(offer()));
        api.confirm.mockResolvedValue(ok(view({ status: 'firing', rev: 4 })));
        await click('cond-offer-get');
        expect(api.confirmOffer).toHaveBeenCalledWith('p1', 3);
        expect(text(one('cond-offer'))).toContain('賣出 台積電 2330 3 張・市價');
        expect(text(one('cond-offer'))).toContain('900～1,100 元');
        expect(api.confirm).not.toHaveBeenCalled();
        await flush(400);
        const press = one('cond-detail-slide-handle').props.onKeyDown;
        await act(async () => { press({ key: 'End', preventDefault() {} }); });
        await act(async () => { const h = one('cond-detail-slide-handle').props.onKeyDown; h({ key: 'Enter', preventDefault() {} }); h({ key: 'Enter', preventDefault() {} }); });
        await flush();
        expect(api.confirm).toHaveBeenCalledTimes(1);
        expect(api.confirm).toHaveBeenCalledWith('p1', 'cd1');
        expect(text(one('cond-action-note'))).toContain('已確認');
    });

    it('報價逾時不能滑；伺服器說過期就回到重新取得', async () => {
        await open(view({ status: 'needsConfirm', reason: 'askFirst' }));
        api.confirmOffer.mockResolvedValue(ok(offer({ expiresAt: NOW + 10_000 })));
        await click('cond-offer-get');
        await flush(10_500);
        expect(all('cond-detail-slide-handle')).toHaveLength(0);
        api.confirmOffer.mockResolvedValue(ok(offer({ expiresAt: NOW + 60_000 })));
        await click('cond-reoffer');
        api.confirm.mockResolvedValue(fail(rejected('CONFIRM_EXPIRED')));
        await slide('cond-detail-slide');
        expect(text(one('cond-action-note'))).toContain('重新取得報價');
        expect(all('cond-offer-get')).toHaveLength(1);
    });

    it('結果不明的動作：不重送，重新讀取前鎖住', async () => {
        await open(view({ status: 'needsConfirm', reason: 'askFirst' }));
        api.confirmOffer.mockResolvedValue(ok(offer()));
        await click('cond-offer-get');
        api.confirm.mockResolvedValue(fail(unknownOutcome));
        api.status.mockResolvedValue(fail(unreachable));
        await slide('cond-detail-slide');
        expect(api.confirm).toHaveBeenCalledTimes(1);
        expect(text(one('cond-action-note'))).toContain('可能已經執行');
        expect(slideOff('cond-detail-slide')).toBe(true);
        api.status.mockImplementation(async () => ok(engine.status));
        await click('cond-recheck');
        expect(text(one('cond-action-note'))).toContain('已重新讀取');
        expect(api.confirm).toHaveBeenCalledTimes(1);
    });

    it('委託結果不明：挑候選或勾選後才能結案', async () => {
        await open(view({ status: 'firing', reason: 'unknownOutcome' }, { intents: [intent({ dispatch: 'unknown' })] }), { candidates: [row] });
        api.resolve.mockResolvedValue(ok(view({ status: 'firing', rev: 4 })));
        expect(text(one('cond-unknown-intent'))).toContain('系統不會重送');
        await click('cond-not-sent');
        expect(slideOff('cond-detail-slide')).toBe(true);
        await act(async () => { one('cond-pending-check').props.onChange({ target: { checked: true } }); });
        expect(slideOff('cond-detail-slide')).toBe(false);
        expect(api.resolve).not.toHaveBeenCalled();
        await click('cond-candidate');
        await slide('cond-detail-slide');
        expect(api.resolve).toHaveBeenCalledWith('p1', 'p1#1#1', { result: 'found', tradeId: 't9' });
    });

    it('瀏覽器衝突：清單標示、列出哪個瀏覽器，勾選並滑動後才記錄已不存在', async () => {
        engine.status = status({
            browsers: [{
                clientId: 'desk', label: '桌面網頁', locked: false, entryBlocked: false, receivedAt: NOW, leaseUntil: NOW,
                exits: [{ id: '1', source: 'trigger', env: 'simulation', accountKey: 'key-sim', code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash' }],
            }],
        });
        await open(view({ status: 'held', reason: 'browserConflict' }));
        expect(text(one('cond-plan-reason'))).toContain('請選擇保留哪一邊');
        expect(text(one('cond-conflict'))).toContain('桌面網頁');
        expect(all('cond-resume')).toHaveLength(0);
        api.dismissBrowser.mockResolvedValue(ok({ rev: 8 }));
        await click('cond-dismiss');
        expect(slideOff('cond-detail-slide')).toBe(true);
        await act(async () => { one('cond-pending-check').props.onChange({ target: { checked: true } }); });
        await slide('cond-detail-slide');
        expect(api.dismissBrowser).toHaveBeenCalledWith('desk');
    });

    it('暫停點一下；取消停損要再確定並提醒', async () => {
        await open(view());
        api.pause.mockImplementation(async () => { engine.plans = [view({ status: 'paused', reason: 'userPaused', rev: 4 })]; return ok(engine.plans[0]); });
        await click('cond-pause');
        expect(api.pause).toHaveBeenCalledWith('p1', 3);
        expect(text(one('cond-detail-status'))).toBe('已暫停');
        await click('cond-cancel');
        expect(api.cancel).not.toHaveBeenCalled();
        expect(text(one('cond-detail-sheet'))).toContain('不會再幫你賣出');
    });

    it('恢復：帶使用者勾選過的原因', async () => {
        await open(view({ status: 'held', reason: 'referenceChanged' }));
        api.resume.mockResolvedValue(ok(view({ rev: 5 })));
        await click('cond-resume');
        expect(slideOff('cond-detail-slide')).toBe(true);
        await act(async () => { one('cond-pending-check').props.onChange({ target: { checked: true } }); });
        await slide('cond-detail-slide');
        expect(api.resume).toHaveBeenCalledWith('p1', 3, ['referenceChanged']);
    });

    it('已在送出：無法取消，附委託頁連結', async () => {
        await open(view());
        api.cancel.mockResolvedValue(fail(rejected('ALREADY_DISPATCHED', '委託已在送出，無法取消；請到委託頁處理')));
        await click('cond-cancel');
        await click('cond-cancel-confirm');
        expect(text(one('cond-action-note'))).toContain('無法取消');
        expect(all('cond-orders-link')).toHaveLength(1);
    });

    it('刪單要滑動；斷線時停用，暫停仍可按', async () => {
        await open(view({}, { intents: [intent({ order })] }));
        api.cancelIntentOrder.mockResolvedValue(ok(view({ rev: 4 })));
        await click('cond-cancel-order');
        expect(api.cancelIntentOrder).not.toHaveBeenCalled();
        await slide('cond-detail-slide');
        expect(api.cancelIntentOrder).toHaveBeenCalledWith('p1', 'p1#1#1');
        api.status.mockResolvedValue(fail(unreachable));
        await flush(5_000);
        expect(text(one('cond-detail-unknown'))).toContain('目前狀態未知');
        expect(one('cond-cancel-order').props.disabled).toBe(true);
        expect(one('cond-edit').props.disabled).toBe(true);
        expect(one('cond-pause').props.disabled).toBe(false);
    });

    it('修改：關閉詳細並以原內容開啟面板；已觸發的不能修改', async () => {
        await open(view());
        await click('cond-edit');
        expect(getCondWizardRequest()?.edit?.plan.id).toBe('p1');
        await act(async () => tree!.unmount());
        await open({ ...view(), plan: plan({ status: 'firing' }) });
        expect(all('cond-edit')).toHaveLength(0);
        expect(all('cond-cancel')).toHaveLength(0);
    });
});

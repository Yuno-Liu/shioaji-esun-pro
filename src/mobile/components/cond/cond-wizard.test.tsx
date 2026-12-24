// 建立面板：五步流程與送出的內容、不能建立時的原因、滑動前不送出、只送一次、草稿過期、結果不明不重送、修改
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ status: vi.fn(), plans: vi.fn(), closable: vi.fn(), createDraft: vi.fn(), arm: vi.fn() }));
const m = vi.hoisted(() => ({ tradeOld: false, live: { snapshot: undefined as { close: number } | undefined, loading: false }, pin: vi.fn(), navigate: vi.fn(), notify: vi.fn(), pick: null as null | ((price: number, side: 'bid' | 'ask') => void) }));
vi.mock('../../../lib/trading-state', () => ({}));
vi.mock('../../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../../../cond/client/api', async original => ({ ...await original<typeof import('../../../cond/client/api')>(), condApi: api }));
vi.mock('../../../cond/client/pin-quotes', () => ({ pinPlanQuotes: m.pin }));
vi.mock('../../lib/hash-router', async original => ({ ...await original<typeof import('../../lib/hash-router')>(), navigate: m.navigate }));
vi.mock('../../../hooks/use-stream', () => ({
    useQuote: (code: string | null) => (code ? { tick: { close: '1000', high: '1010', low: '990', total_volume: 12345 } } : undefined),
}));
vi.mock('../../hooks/use-paced-quote', async original => {
    const { useQuote } = await import('../../../hooks/use-stream');
    // 五檔只從這裡來：訂閱中斷過的舊五檔由它濾掉
    const usePacedQuote = (code: string | null) => (code ? { ...useQuote(code), bidask: { bid_price: ['995'], bid_volume: [300], ask_price: ['1000'], ask_volume: [150] }, ...(m.tradeOld ? { tradeOld: true } : {}) } : undefined);
    return { ...await original<typeof import('../../hooks/use-paced-quote')>(), usePacedQuote };
});
// 何時重讀見 hooks/use-ticket-continuity.test.ts
vi.mock('../../hooks/use-live-snapshot', () => ({ useLiveSnapshot: (_c: unknown, needed: boolean) => (needed ? m.live : { snapshot: undefined, loading: false }) }));
vi.mock('../../../lib/contracts-cache', async () => {
    const { INFO } = await import('./cond-test-data');
    return { useContract: (code: string | null) => (code ? INFO : undefined), ensureContract: async () => INFO };
});
vi.mock('../../hooks/use-product-search', () => ({
    suggestionSubText: () => '股票',
    useProductSearch: (q: string) => ({
        status: q ? 'done' : 'idle',
        results: q ? [{ code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', detail: '' }, { code: 'TXFR1', name: '台指近', security_type: 'FUT', exchange: 'TAIFEX', detail: '' }] : [],
    }),
}));
vi.mock('../depth-ladder', async original => ({
    ...await original<typeof import('../depth-ladder')>(),
    DepthLadder: (p: { onPick: (price: number, side: 'bid' | 'ask') => void }) => { m.pick = p.onPick; return null; },
}));

import { noteEngineContact, resetEngineLinkForTest } from '../../../cond/client/engine-link';
import { resetCondStoreForTest } from '../../../cond/client/store';
import { FIRST_BATCH_FEATURES, type EngineStatus, type PlanInput, type PlanView } from '../../../cond/core/model';
import { setPrivacyMoney } from '../../../lib/privacy';
import { closeCondWizard, getCondWizardRequest, openCondWizard, resetCondLinkForTest, useCondWizardRequest, type CondWizardRequest } from './cond-link';
import { anyUnsettled } from '../../lib/unsettled';
import { fail, NOW, ok, plan, preview, REF, rejected, status, unknownOutcome, unreachable, view } from './cond-test-data';
import { SheetPresenceContext } from '../../ui/sheet-context';
import { CondWizardSheet } from './cond-wizard-sheet';
import { WizardPreview } from './wizard-preview';

let tree: ReactTestRenderer | undefined;
let engine: { status: EngineStatus; plans: PlanView[] };
const Host = () => createElement(CondWizardSheet, { request: useCondWizardRequest() });
const all = (id: string) => tree!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => { const n = all(id)[0]; if (!n) throw new Error(`${id} not found`); return n; };
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const click = async (id: string) => { await act(async () => { one(id).props.onClick(); }); await flush(); };
const type = async (id: string, value: string) => { await act(async () => { one(id).props.onChange({ target: { value } }); }); };
const slideOff = () => one('cond-arm-slide-handle').props['aria-disabled'] === true;
const slide = async () => {
    await flush(400);
    for (const key of ['End', 'Enter']) await act(async () => { one('cond-arm-slide-handle').props.onKeyDown({ key, preventDefault() {} }); });
    await flush();
};
const start = async (req: CondWizardRequest = { contract: REF, purpose: 'exit', accountKey: 'key-sim' }) => {
    openCondWizard(req);
    await act(async () => { tree = create(createElement(Host)); });
    await flush();
};
const step = () => one('cond-wizard').props['data-step'];
const toPreview = async () => { while (step() !== 'preview') await click('cond-next'); };
const sent = (): PlanInput => api.createDraft.mock.calls.at(-1)![0].plans[0];

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    engine = { status: status(), plans: [] };
    for (const f of Object.values(api)) f.mockReset();
    m.pin.mockReset();
    m.tradeOld = false;
    m.live = { snapshot: undefined, loading: false };
    m.navigate.mockReset();
    m.notify.mockReset();
    api.status.mockImplementation(async () => ok(engine.status));
    api.plans.mockImplementation(async () => ok({ rev: engine.status.rev, plans: engine.plans }));
    api.closable.mockResolvedValue(ok(preview().closable!));
    api.createDraft.mockImplementation(async () => ok({ draftId: `d${api.createDraft.mock.calls.length}`, digest: 'dg', previews: [preview()], expiresAt: Date.now() + 300_000 }));
    api.arm.mockImplementation(async () => { engine.plans = [view({ id: 'new' })]; return ok({ rev: 8, planIds: ['new'] }); });
    resetEngineLinkForTest();
    noteEngineContact(NOW);
});
afterEach(async () => {
    await act(async () => tree?.unmount());
    tree = undefined;
    setPrivacyMoney(false);
    resetCondStoreForTest();
    resetCondLinkForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('流程', () => {
    it('遮蔽金額：填寫時不顯示可賣張數（說明與錯誤都是）；啟用前的預覽全部照實顯示', async () => {
        setPrivacyMoney(true);
        api.closable.mockResolvedValue(ok({ ...preview().closable!, held: 47_030, available: 47_000, oddShares: 30 }));
        await start();
        await click('cond-next');
        expect(text(one('cond-wizard'))).toContain('目前可賣 ••••• 張，預覽時會顯示');
        expect(text(one('cond-wizard'))).not.toMatch(/47|30 股|大約/);
        await toPreview();
        const last = text(one('cond-wizard'));
        expect(text(one('cond-worst'))).toBe('2,700,000 元');
        expect(last).toContain('3 張');
        expect(last).not.toContain('•••••');
        expect(all('cond-arm-slide-handle')).toHaveLength(1);
    });

    it('持倉帶入：從條件開始，預設停損到價、全部可賣、市價；滑動前不啟用', async () => {
        await start();
        expect(step()).toBe('rules');
        expect(one('cond-c1-price').props.value).toBe('950');
        expect(text(one('cond-wizard'))).toContain('停損（跌到）');
        await click('cond-next');
        expect(api.closable).toHaveBeenCalledWith('key-sim', '2330', expect.anything());
        expect(text(one('cond-wizard'))).toContain('目前可賣 3 張');
        await toPreview();
        expect(sent()).toMatchObject({
            accountKey: 'key-sim', contract: REF, onFire: 'send', validity: { kind: 'today' },
            rule: { all: [{ kind: 'price', params: { mode: 'touchLte', price: 950 } }] }, action: { side: 'Sell', intent: 'exit', quantity: 'allClosable', price: { kind: 'market' } },
        });
        expect(api.createDraft.mock.calls[0]![0]).toMatchObject({ group: 'none', replaces: null, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(text(one('cond-sentence'))).toContain('就用市價賣出全部');
        expect(text(one('cond-worst'))).toBe('2,700,000 元');
        expect(text(one('cond-preview-leaves'))).toContain('還沒成立');
        expect(api.arm).not.toHaveBeenCalled();
        await slide();
        expect(m.pin).toHaveBeenCalledWith(REF);
        expect(m.pin.mock.invocationCallOrder[0]!).toBeLessThan(api.arm.mock.invocationCallOrder[0]!);
        expect(api.arm).toHaveBeenCalledTimes(1);
        expect(api.arm).toHaveBeenCalledWith('d1', 'dg', []);
        expect(text(one('cond-armed'))).toContain('已啟用，監看中');
        await click('cond-armed-view');
        expect(m.navigate).toHaveBeenCalledWith({ name: 'orders', view: 'conditional' });
        expect(getCondWizardRequest()).toBeNull();
    });

    it('自己指定的價格超出今天漲停：邊填邊說明，按了才改成漲停價', async () => {
        await start();
        await click('cond-next');
        await click('cond-price-fixed');
        await type('cond-fixed', '1105');
        expect(text(one('cond-fixed-limit'))).toContain('高於今天的漲停價 1,100 元');
        expect(one('cond-fixed').props.value).toBe('1105');
        expect(one('cond-next').props.disabled).toBe(false);
        await click('cond-fixed-limit-use');
        expect(one('cond-fixed').props.value).toBe('1100');
        expect(all('cond-fixed-limit')).toHaveLength(0);
        await toPreview();
        expect(sent().action.price).toEqual({ kind: 'fixed', price: 1100 });
    });

    it('成交之後訂閱中斷過：不帶舊價也不帶參考價，重讀的快照到了才帶入；自己填的不蓋掉', async () => {
        m.tradeOld = true;
        m.live = { snapshot: undefined, loading: true };
        const reload = async (close: number) => {
            m.live = { snapshot: { close }, loading: false };
            await act(async () => { tree!.update(createElement(Host)); });
        };
        await start();
        expect(one('cond-c1-price').props.value).toBe('');
        expect(all('cond-c1-current')).toHaveLength(0);
        expect(one('cond-next').props.disabled).toBe(true);
        await reload(1040);
        expect(one('cond-c1-price').props.value).toBe('988'); // 1040 的 95%
        await act(async () => { tree!.unmount(); });
        m.live = { snapshot: undefined, loading: true };
        await start();
        await type('cond-c1-price', '960');
        await reload(1040);
        expect(one('cond-c1-price').props.value).toBe('960');
    });

    it('使用者清空的價格，重新連線後不補回；停損改停利、換商品才重新帶入', async () => {
        const reconnect = async () => {
            for (const live of [{ snapshot: undefined, loading: true }, { snapshot: { close: 1040 }, loading: false }]) {
                m.tradeOld = true;
                m.live = live;
                await act(async () => { tree!.update(createElement(Host)); });
            }
        };
        await start();
        expect(one('cond-c1-price').props.value).toBe('950');
        await type('cond-c1-price', '');
        await reconnect();
        expect(one('cond-c1-price').props.value).toBe('');
        await click('cond-c1-mode-touchGte');
        expect(one('cond-c1-price').props.value).toBe('1090'); // 1040 的 105%，貼齊 5 元一檔
        await type('cond-c1-price', '');
        await reconnect();
        expect(one('cond-c1-price').props.value).toBe('');
        await click('cond-prev');
        await act(async () => { tree!.root.findAll(n => n.type === 'button' && text(n) === '更換')[0]!.props.onClick(); });
        await type('cond-search', '2330');
        await click('cond-search-result');
        await reconnect();
        await click('cond-next');
        expect(one('cond-c1-price').props.value).toBe('1090');
    });

    it('從空白開始：搜尋選股票（期貨不能選）、選目的才能往下；切換停利會重帶價格', async () => {
        await start({});
        expect(step()).toBe('purpose');
        expect(one('cond-next').props.disabled).toBe(true);
        await type('cond-search', '2330');
        expect(all('cond-search-result').map(n => n.props.disabled)).toEqual([false, true]);
        await click('cond-search-result');
        expect(text(one('cond-contract'))).toBe('台積電 2330');
        expect(text(one('cond-wizard'))).toContain('尚未開放：');
        await click('cond-next');
        await click('cond-c1-mode-touchGte');
        expect(one('cond-c1-price').props.value).toBe('1050');
    });

    it('自己設定：加條件、從五檔點選價位、輸入有問題不能往下、上一步保留內容', async () => {
        await start({ contract: REF, purpose: 'custom', accountKey: 'key-sim' });
        await click('cond-add-leaf');
        await click('cond-kind-bookLevel');
        await act(async () => { m.pick!(1000, 'ask'); });
        expect(one('cond-c2-price').props.value).toBe('1000');
        expect(text(one('cond-c2-current'))).toBe('這個價位目前 150 張');
        await type('cond-c2-volume', '0');
        expect(one('cond-next').props.disabled).toBe(true);
        expect(text(one('cond-problem'))).toContain('1 到');
        await type('cond-c2-volume', '80');
        await click('cond-next');
        await type('cond-lots', '1');
        await click('cond-prev');
        expect(one('cond-c2-volume').props.value).toBe('80');
        await toPreview();
        expect(sent().rule.all).toEqual([
            expect.objectContaining({ id: 'c1', kind: 'price' }),
            expect.objectContaining({ id: 'c2', kind: 'bookLevel', params: { book: 'ask', price: 1000, cmp: 'lte', volume: 80, holdSec: 3 } }),
        ]);
        expect(sent().action).toMatchObject({ side: 'Buy', quantity: 1 });
    });

    it('最多 4 個條件；伺服器沒開放的條件與目的不出現', async () => {
        engine.status = status({ features: FIRST_BATCH_FEATURES.filter(f => f !== 'flatten' && f !== 'bookDrop') });
        await start({ contract: REF, purpose: 'custom', accountKey: 'key-sim' });
        for (const kind of ['changePct', 'dayVolume', 'atTime']) { await click('cond-add-leaf'); expect(all('cond-kind-bookDrop')).toHaveLength(0); await click(`cond-kind-${kind}`); }
        expect(all('cond-add-leaf')).toHaveLength(0);
        await click('cond-prev');
        expect(all('cond-purpose-flatten')).toHaveLength(0);
        expect(all('cond-purpose-entry')).toHaveLength(1);
    });

    it('測試中：每一步與啟用鍵都寫明不會送單', async () => {
        engine.status = status({ send: 'off' });
        await start();
        expect(text(one('cond-wizard-shadow'))).toBe('測試中：只記錄，不會送單');
        await toPreview();
        expect(all('cond-preview-shadow')).toHaveLength(1);
        await slide();
        expect(text(one('cond-armed'))).toContain('不會送單');
    });
});

describe('啟用後依實際狀態顯示', () => {
    it.each([
        [{ status: 'paused', reason: 'pausedAll' }, {}, '全部暫停中'],
        [{ status: 'held', reason: 'feedDown' }, {}, '行情中斷，暫停判斷'],
        [{ status: 'held', reason: 'browserConflict' }, {}, '瀏覽器已有同一部位'],
        [{ status: 'needsConfirm', reason: 'askFirst' }, {}, '需要你確認'],
        [{ status: 'armed' }, { ready: false }, '尚未就緒'],
    ] as const)('%j %j：不說監看中', async (over, st, words) => {
        engine.status = status(st);
        api.arm.mockImplementation(async () => { engine.plans = [view({ id: 'new', ...over })]; return ok({ rev: 8, planIds: ['new'] }); });
        await start();
        await toPreview();
        await slide();
        expect(text(one('cond-armed'))).toContain(words);
        expect(text(one('cond-armed'))).not.toMatch(/監看中|開始監看/);
    });
    it('啟用後讀不到狀態：明說未知', async () => {
        api.arm.mockImplementation(async () => { api.status.mockResolvedValue(fail(unreachable)); return ok({ rev: 8, planIds: ['new'] }); });
        await start();
        await toPreview();
        await slide();
        expect(text(one('cond-armed'))).toContain('目前讀不到');
        expect(text(one('cond-armed'))).not.toContain('監看中');
    });
});

it('預覽：列出實際的價格範圍，標示系統自動加的', async () => {
    const action = { ...plan().action, side: 'Buy', intent: 'entry', quantity: 1, guard: { min: 931, max: 960 } } as const;
    api.createDraft.mockImplementation(async () => ok({ draftId: 'd', digest: 'dg', previews: [preview({ plan: plan({ id: 'new', status: 'draft', action, inputGuard: { min: null, max: 965 } }) })], expiresAt: Date.now() + 300_000 }));
    await start({ contract: REF, purpose: 'entry', accountKey: 'key-sim' });
    await toPreview();
    expect(text(one('cond-guard-min'))).toBe('931 元（系統自動加）');
    expect(text(one('cond-guard-max'))).toBe('960 元（系統收窄，你填的是 965 元）');
    expect(text(one('cond-preview'))).toContain('會先問你');
});

it('手機時鐘快 10 分鐘：預覽不會一開始就過期', async () => {
    const skew = -600_000;
    engine.status = status();
    Object.defineProperty(engine.status, 'now', { get: () => Date.now() + skew });
    api.createDraft.mockImplementation(async () => ok({ draftId: 'd', digest: 'dg', previews: [preview()], expiresAt: Date.now() + skew + 300_000 }));
    await start();
    await toPreview();
    expect(slideOff()).toBe(false);
    await flush(301_000);
    expect(slideOff()).toBe(true);
});

it('收盤前出清：說明只觸發一次；多日有效時在期限與預覽都提醒', async () => {
    const flat = plan({ id: 'new', status: 'draft', validity: { kind: 'date', endAt: NOW + 5 * 86_400_000, session: 'day' }, rule: { all: [{ id: 'c1', kind: 'flatten', contract: REF, params: { time: '13:20' }, latchSec: 0 }] } });
    api.createDraft.mockImplementation(async () => ok({ draftId: 'd', digest: 'dg', previews: [preview({ plan: flat })], expiresAt: Date.now() + 300_000 }));
    await start({ contract: REF, purpose: 'flatten', accountKey: 'key-sim' });
    expect(text(one('cond-wizard'))).toContain('只會觸發一次');
    expect(text(one('cond-wizard'))).not.toContain('每天');
    while (step() !== 'validity') await click('cond-next');
    expect(text(one('cond-wizard'))).not.toContain('不會每天重複');
    await click('cond-validity-date');
    await type('cond-date', '2026-12-25');
    expect(text(one('cond-wizard'))).toContain('不會每天重複');
    await click('cond-next');
    expect(text(one('cond-preview'))).toContain('不會每天重複');
});

it('全部暫停中：可以建立，但說明啟用後不會動作', async () => {
    engine.status = status({ pausedAll: { on: true, reason: 'userPaused', at: NOW } });
    await start();
    expect(text(one('cond-wizard-paused'))).toContain('啟用後也不會動作');
    expect(one('cond-next').props.disabled).toBe(false);
    await toPreview();
    expect(text(one('cond-preview-idle'))).toContain('啟用後不會開始監看');
    expect(text(one('cond-preview'))).toContain('滑動啟用（先不監看）');
});

describe('不能建立', () => {
    it.each<[string, () => void, CondWizardRequest, string]>([
        ['連不到伺服器', () => api.status.mockResolvedValue(fail(unreachable)), {}, '目前狀態未知'],
        ['正式環境', () => { engine.status = status({ env: 'production' }); }, {}, '正式環境'],
        ['沒有模擬帳戶', () => { engine.status = status({ accounts: [] }); }, {}, '永豐模擬'],
        ['持股屬於其他帳戶', () => undefined, { contract: REF, purpose: 'exit', accountKey: 'other' }, '這筆持股的帳戶'],
        ['商品不支援', () => undefined, { problem: '這個商品還沒開放' }, '這個商品還沒開放'],
        ['內容不能在手機修改', () => undefined, { edit: view({ group: { kind: 'oco', id: 'g' } }) }, '不能在手機修改'],
    ])('%s：只顯示原因', async (_, arrange, req, words) => {
        arrange();
        await start(req);
        expect(text(one('cond-wizard-blocked'))).toContain(words);
        expect(all('cond-wizard')).toHaveLength(0);
    });

    it('填到一半斷線：保留內容、不能啟用；恢復後可以繼續', async () => {
        await start();
        await toPreview();
        api.status.mockResolvedValue(fail(unreachable));
        await flush(5_000);
        expect(slideOff()).toBe(true);
        expect(text(one('cond-preview'))).toContain('目前狀態未知');
        api.status.mockImplementation(async () => ok(engine.status));
        await flush(30_000);
        expect(slideOff()).toBe(false);
    });
});

describe('啟用', () => {
    it('提醒要逐項勾選，並一起送出', async () => {
        api.createDraft.mockImplementation(async () => ok({ draftId: 'd', digest: 'dg', previews: [preview({ warnings: ['alreadyTrue', 'oddSharesNotSold'] })], expiresAt: Date.now() + 300_000 }));
        await start();
        await toPreview();
        expect(text(one('cond-warnings'))).toContain('啟用後會立刻觸發');
        expect(slideOff()).toBe(true);
        const ack = (id: string) => act(async () => { one(id).props.onChange({ target: { checked: true } }); });
        await ack('cond-ack-alreadyTrue');
        expect(slideOff()).toBe(true);
        await ack('cond-ack-oddSharesNotSold');
        await slide();
        expect(api.arm).toHaveBeenCalledWith('d', 'dg', ['alreadyTrue', 'oddSharesNotSold']);
    });

    it('連續觸發只送一次；送出中不能關閉', async () => {
        let done!: (v: unknown) => void;
        api.arm.mockReturnValue(new Promise(r => { done = r; }));
        await start();
        await toPreview();
        await flush(400);
        await act(async () => { one('cond-arm-slide-handle').props.onKeyDown({ key: 'End', preventDefault() {} }); });
        const key = one('cond-arm-slide-handle').props.onKeyDown;
        await act(async () => { key({ key: 'Enter', preventDefault() {} }); key({ key: 'Enter', preventDefault() {} }); });
        await slide();
        expect(api.arm).toHaveBeenCalledTimes(1);
        expect(one('cond-prev').props.disabled).toBe(true);
        await act(async () => { done(ok({ rev: 8, planIds: ['new'] })); });
        await flush();
        expect(all('cond-armed')).toHaveLength(1);
    });

    it.each([
        ['成功', () => ok({ rev: 8, planIds: ['new'] }), 'ok', '條件單已啟用'],
        ['被拒絕', () => fail(rejected('FORBIDDEN', '伺服器拒絕')), 'err', '條件單沒有啟用'],
        ['結果不明', () => fail(unknownOutcome), 'err', '不確定條件單有沒有啟用'],
    ] as const)('啟用送出後面板被關掉（換商品、離開交易頁），%s：用通知告知，不再送', async (_name, result, kind, title) => {
        let done!: (v: unknown) => void;
        api.arm.mockReturnValue(new Promise(r => { done = r; }));
        await start();
        await toPreview();
        await slide();
        await act(async () => { closeCondWizard(); });
        expect(m.notify).not.toHaveBeenCalled();
        await act(async () => { done(result()); });
        await flush();
        expect(m.notify).toHaveBeenCalledTimes(1);
        expect(m.notify).toHaveBeenCalledWith({ kind, title, body: expect.stringContaining('台積電 2330') });
        expect(api.arm).toHaveBeenCalledTimes(1);
        expect(anyUnsettled()).toBe(false);
    });

    // 真的瀏覽器會播退場動畫，這段時間內容還掛著（上面的測試關掉就立即卸載）
    describe('面板正在退場、內容還掛著', () => {
        const PLAN: PlanInput = { accountKey: 'key-sim', contract: REF, rule: plan().rule, onFire: 'send', action: plan().action, validity: { kind: 'today' }, protect: null, note: '' };
        const onArmed = vi.fn();
        let exiting = false;
        const mount = async () => {
            onArmed.mockReset();
            exiting = false;
            const presence = { phase: 'open', settled: true, shownAt: 0, isExiting: () => exiting } as const;
            await act(async () => {
                tree = create(createElement(SheetPresenceContext.Provider, { value: presence }, createElement(WizardPreview, {
                    input: PLAN, replaces: null, shadow: false, idle: null, entryGuardPct: null, blocked: null, onBack: () => undefined, onArmed, onBusy: () => undefined,
                })));
            });
            await flush();
        };
        const told = (kind: string, title: string) => {
            expect(m.notify.mock.calls).toEqual([[{ kind, title, body: expect.stringContaining('台積電 2330') }]]);
            expect(onArmed).not.toHaveBeenCalled();
            expect(all('cond-preview-note')).toHaveLength(0);
            expect(api.arm).toHaveBeenCalledTimes(1);
            expect(api.createDraft).toHaveBeenCalledTimes(1);
            expect(anyUnsettled()).toBe(false);
        };

        it.each([
            ['成功', () => ok({ rev: 8, planIds: ['new'] }), 'ok', '條件單已啟用'],
            ['被拒絕', () => fail(rejected('FORBIDDEN', '伺服器拒絕')), 'err', '條件單沒有啟用'],
            ['預覽過期', () => fail(rejected('DRAFT_EXPIRED', '預覽已過期')), 'err', '條件單沒有啟用'],
            ['結果不明', () => fail(unknownOutcome), 'err', '不確定條件單有沒有啟用'],
        ] as const)('啟用%s：用通知告知一次', async (_name, result, kind, title) => {
            let done!: (v: unknown) => void;
            api.arm.mockReturnValue(new Promise(r => { done = r; }));
            await mount();
            await slide();
            exiting = true;
            await act(async () => { done(result()); });
            await flush();
            told(kind, title);
        });

        it('結果不明、重新讀取期間開始退場：用通知告知一次', async () => {
            api.arm.mockResolvedValue(fail(unknownOutcome));
            await mount();
            let read!: () => void;
            api.status.mockImplementation(() => new Promise(r => { read = () => r(ok(engine.status)); }));
            await slide();
            expect(m.notify).not.toHaveBeenCalled();
            exiting = true;
            await act(async () => { read(); });
            await flush();
            expect(m.notify.mock.calls).toEqual([[{ kind: 'err', title: '不確定條件單有沒有啟用', body: expect.stringContaining('台積電 2330') }]]);
            expect(onArmed).not.toHaveBeenCalled();
            expect(api.arm).toHaveBeenCalledTimes(1);
        });
    });

    it('結果不明、重新讀取狀態時面板被關掉：用通知告知', async () => {
        api.arm.mockResolvedValue(fail(unknownOutcome));
        await start();
        await toPreview();
        let read!: () => void;
        api.status.mockImplementation(() => new Promise(r => { read = () => r(ok(engine.status)); }));
        await slide();
        await act(async () => { closeCondWizard(); });
        expect(m.notify).not.toHaveBeenCalled();
        await act(async () => { read(); });
        await flush();
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', title: '不確定條件單有沒有啟用' }));
    });

    it.each(['DRAFT_EXPIRED', 'DIGEST_MISMATCH'] as const)('%s：重新取得預覽、清掉勾選，不自動再送', async code => {
        api.createDraft.mockImplementation(async () => ok({ draftId: `d${api.createDraft.mock.calls.length}`, digest: 'dg', previews: [preview({ warnings: ['noDaytrade'] })], expiresAt: Date.now() + 300_000 }));
        api.arm.mockResolvedValue(fail(rejected(code, '草稿已過期')));
        await start();
        await toPreview();
        await act(async () => { one('cond-ack-noDaytrade').props.onChange({ target: { checked: true } }); });
        await slide();
        expect(api.createDraft).toHaveBeenCalledTimes(2);
        expect(api.createDraft.mock.calls[1]![0].requestId).not.toBe(api.createDraft.mock.calls[0]![0].requestId);
        expect(text(one('cond-preview-note'))).toContain('請重新看過再確認');
        expect(one('cond-ack-noDaytrade').props.checked).toBe(false);
        expect(slideOff()).toBe(true);
        expect(api.arm).toHaveBeenCalledTimes(1);
    });

    it('預覽放到過期：停用，按下重新取得', async () => {
        api.createDraft.mockImplementation(async () => ok({ draftId: 'd', digest: 'dg', previews: [preview()], expiresAt: Date.now() + 10_000 }));
        await start();
        await toPreview();
        await flush(10_500);
        expect(slideOff()).toBe(true);
        await click('cond-redraft');
        expect(slideOff()).toBe(false);
    });

    it('草稿請求連不到：用同一個識別碼再試', async () => {
        api.createDraft.mockResolvedValueOnce(fail(unreachable));
        await start();
        await toPreview();
        expect(text(one('cond-draft-failure'))).toContain('尚未啟用任何條件');
        await act(async () => { tree!.root.findAll(n => n.type === 'button' && text(n) === '再試一次')[0]!.props.onClick(); });
        await flush();
        expect(api.createDraft.mock.calls[1]![0].requestId).toBe(api.createDraft.mock.calls[0]![0].requestId);
        expect(all('cond-preview')).toHaveLength(1);
    });

    it('結果不明但清單已有：算成功，不重送', async () => {
        api.arm.mockImplementation(async () => { engine.plans = [view({ id: 'new' })]; return fail(unknownOutcome); });
        await start();
        await toPreview();
        await slide();
        expect(api.arm).toHaveBeenCalledTimes(1);
        expect(all('cond-armed')).toHaveLength(1);
    });

    it('結果不明而且讀不到：鎖住；讀到沒有啟用後，才能由使用者再滑一次', async () => {
        await start();
        await toPreview();
        api.arm.mockResolvedValueOnce(fail(unknownOutcome));
        api.status.mockResolvedValue(fail(unreachable));
        await slide();
        expect(text(one('cond-preview-note'))).toContain('請先不要重複操作');
        expect(slideOff()).toBe(true);
        expect(anyUnsettled()).toBe(true);
        await flush(20_000);
        expect(api.arm).toHaveBeenCalledTimes(1);
        api.status.mockImplementation(async () => ok(engine.status));
        await click('cond-preview-recheck');
        expect(text(one('cond-preview-note'))).toContain('還沒有啟用');
        expect(anyUnsettled()).toBe(false);
        expect(api.arm).toHaveBeenCalledTimes(1);
        await slide();
        expect(api.arm).toHaveBeenCalledTimes(2);
        expect(all('cond-armed')).toHaveLength(1);
    });

    it('伺服器拒絕：顯示原因、沒有啟用', async () => {
        api.arm.mockResolvedValue(fail(rejected('BROWSER_CONFLICT', '瀏覽器已有同一部位的停損停利')));
        await start();
        await toPreview();
        await slide();
        expect(text(one('cond-preview-note'))).toBe('沒有啟用：瀏覽器已有同一部位的停損停利');
        expect(all('cond-armed')).toHaveLength(0);
    });
});

it('修改：帶回原內容並以 replaces 取代；達到數量上限也能修改', async () => {
    engine.status = status({ usage: { ...status().usage, activePlans: 30 } });
    const action = { ...plan().action, guard: { min: 931, max: 969 } };
    const original = { ...view(), plan: plan({ id: 'old', note: '原本', action, inputGuard: { min: null, max: 1000 } }) };
    await start({ edit: original });
    expect(step()).toBe('rules');
    expect(one('cond-c1-price').props.value).toBe('950');
    await type('cond-c1-price', '940');
    await toPreview();
    expect(api.createDraft.mock.calls[0]![0].replaces).toBe('old');
    // 系統自動加上的範圍不可變成使用者填的
    expect(sent().action.guard).toEqual({ min: null, max: 1000 });
    expect(sent()).toMatchObject({ note: '原本', rule: { all: [{ id: 'c1', params: { price: 940 } }] } });
    closeCondWizard();
});

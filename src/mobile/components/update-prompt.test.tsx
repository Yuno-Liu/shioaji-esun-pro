// 新版提示：比對入口檔名、檢查時機與請求數；有面板或未定的委託時不顯示、不重新整理；從不自行重新整理
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ confirm: null as object | null, reasons: [] as string[], mutation: null as ((e: object) => void) | null, trading: new Set<() => void>(), loading: false, updatedAt: 1 }));
vi.mock('../../lib/order-confirm', () => ({ getPendingOrderConfirm: () => m.confirm, subscribeOrderConfirm: () => () => undefined, accountConfirmLabel: () => '' }));
vi.mock('../../lib/trading-state', () => ({ getTradingState: () => ({ loading: m.loading, queries: { orders: { reasons: m.reasons, updatedAt: m.updatedAt } } }), subscribeTradingState: (l: () => void) => { m.trading.add(l); return () => { m.trading.delete(l); }; } }));
vi.mock('../../lib/trade-mutations', () => ({ onTradeMutation: (l: (e: object) => void) => { m.mutation = l; } }));

import { CHECK_INTERVAL_MS, entryScriptOf, RESUME_GAP_MS, resetAppUpdateForTest } from '../lib/app-update';
import { closeOrderAction, closeTicket, openOrderAction, openTicket, resetMobileUiForTest } from '../lib/mobile-store';
import { registerSheet, resetSheetStackForTest } from '../lib/sheet-stack';
import { beginOrderDispatch, resetTradingActivityForTest } from '../lib/trading-activity';
import { MUTATION_STALE_MS } from '../lib/trade-mutation-tracker';
import { holdUntilOrdersRead, resetUnsettledForTest, trackUnsettled } from '../lib/unsettled';
import { closeCondWizard, openCondWizard, resetCondLinkForTest } from './cond/cond-link';
import { UPDATE_TEXT, UpdatePrompt } from './update-prompt';

const page = (entry: string) => `<!doctype html><head><script>(function(){})()</script><script type="module" crossorigin src="${entry}"></script><link rel="modulepreload" href="/x.js"></head>`;
const fetchMock = vi.fn();
const reload = vi.fn();
let doc: EventTarget & { visibilityState: string };
let win: EventTarget;
let view: ReactTestRenderer | undefined;

const prompt = () => view!.root.findAll(n => n.props['data-testid'] === 'update-prompt' && typeof n.type === 'string');
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (state: string) => { await act(async () => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); }); await flush(); };
const readOrders = () => act(async () => {
    m.loading = true;
    [...m.trading].forEach(l => l());
    Object.assign(m, { loading: false, updatedAt: m.updatedAt + 1 });
    [...m.trading].forEach(l => l());
});
const serve = (entry: string) => fetchMock.mockImplementation(async () => new Response(page(entry)));

beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible', querySelector: () => ({ getAttribute: () => '/mobile-old.js' }) });
    win = new EventTarget();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('location', { reload });
    fetchMock.mockReset();
    reload.mockReset();
    m.confirm = null;
    m.reasons = [];
    resetAppUpdateForTest();
    await act(async () => { view = create(createElement(UpdatePrompt)); });
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetMobileUiForTest();
    resetSheetStackForTest();
    resetTradingActivityForTest();
    resetUnsettledForTest();
    resetCondLinkForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('entryScriptOf：找 module script，忽略 inline script 與查詢字串；不是 App 的頁面回 null', () => {
    expect(entryScriptOf(page('/mobile-abc.js'))).toBe('/mobile-abc.js');
    expect(entryScriptOf('<script src="/src/mobile/main.tsx?t=1" type="module"></script>')).toBe('/src/mobile/main.tsx');
    expect(entryScriptOf('<h1>502 Bad Gateway</h1><script src="/a.js"></script>')).toBeNull();
});

describe('檢查時機', () => {
    it('啟動時不查；回到前景查一次，短時間內反覆切換不再查；背景時不查', async () => {
        serve('/mobile-old.js');
        expect(fetchMock).not.toHaveBeenCalled();
        await show('hidden');
        await flush(RESUME_GAP_MS);
        expect(fetchMock).not.toHaveBeenCalled();
        await show('visible');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith('/mobile.html', { cache: 'no-cache' });
        await show('hidden');
        await show('visible');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await flush(CHECK_INTERVAL_MS);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await show('hidden');
        await flush(3 * CHECK_INTERVAL_MS);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(prompt()).toHaveLength(0);
    });

    it('延遲載入的檔案載入失敗：立即查一次，連續失敗只查一次；是新版就提示', async () => {
        serve('/mobile-new.js');
        await flush(10_000);
        await act(async () => { win.dispatchEvent(new Event('vite:preloadError')); win.dispatchEvent(new Event('vite:preloadError')); });
        await flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(prompt()).toHaveLength(1);
        // 已經知道有新版：不再查
        await flush(2 * CHECK_INTERVAL_MS);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['沒有網路', async () => { throw new TypeError('Failed to fetch'); }],
        ['伺服器錯誤', async () => new Response(page('/mobile-new.js'), { status: 502 })],
        ['不是 App 的頁面', async () => new Response('<h1>登入</h1>')],
    ])('%s：不提示', async (_, answer) => {
        fetchMock.mockImplementation(answer);
        await flush(CHECK_INTERVAL_MS);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(prompt()).toHaveLength(0);
    });
});

describe('提示', () => {
    beforeEach(async () => {
        serve('/mobile-new.js');
        await flush(CHECK_INTERVAL_MS);
    });

    it('不自行重新整理；按下才重新整理', async () => {
        expect(prompt()[0]!.children).toEqual([UPDATE_TEXT]);
        await flush(CHECK_INTERVAL_MS);
        await show('hidden');
        await show('visible');
        expect(reload).not.toHaveBeenCalled();
        prompt()[0]!.props.onClick();
        expect(reload).toHaveBeenCalledOnce();
    });

    const sheet = { layer: 'sheet' as const, getPanel: () => null, isDismissible: () => true, requestClose: () => undefined };
    it.each<[string, () => () => void]>([
        ['下單面板', () => { openTicket({ code: '2330' }); return closeTicket; }],
        ['委託操作', () => { openOrderAction('t1'); return closeOrderAction; }],
        ['條件單建立面板', () => { openCondWizard(); return closeCondWizard; }],
        ['任何面板（確認、批次出清…）', () => { const s = registerSheet(sheet); return () => s.unregister(); }],
        ['新單送出中', () => beginOrderDispatch()],
        ['改價在送出前的查詢卡住（lib 還沒開始送）', () => trackUnsettled('amend', 'o1')],
        ['條件單寫入送出中（例如全部暫停）', () => trackUnsettled('cond', '')],
        ['刪改單送出中', () => { m.mutation!({ phase: 'begin', token: 'a' }); return () => m.mutation!({ phase: 'settled', token: 'a' }); }],
    ])('%s：不顯示；按下的瞬間才開始也不重新整理；結束後再出現', async (_, begin) => {
        const press = prompt()[0]!.props.onClick as () => void;
        let end!: () => void;
        await act(async () => { end = begin(); });
        expect(prompt()).toHaveLength(0);
        press();
        expect(reload).not.toHaveBeenCalled();
        await act(async () => { end(); });
        expect(prompt()).toHaveLength(1);
    });

    it('委託結果未知：不顯示，直到之後的委託讀取成功', async () => {
        const press = prompt()[0]!.props.onClick as () => void;
        await act(async () => { holdUntilOrdersRead(); });
        expect(prompt()).toHaveLength(0);
        press();
        expect(reload).not.toHaveBeenCalled();
        await readOrders();
        expect(prompt()).toHaveLength(1);
    });

    it('改價超過 lib 追蹤的時間仍沒有結果：還是不顯示', async () => {
        let end!: () => void;
        await act(async () => { m.mutation!({ phase: 'begin', token: 'b' }); end = trackUnsettled('amend', 'o1'); });
        await flush(MUTATION_STALE_MS + 1);
        expect(prompt()).toHaveLength(0);
        await act(async () => { m.mutation!({ phase: 'settled', token: 'b' }); end(); });
        expect(prompt()).toHaveLength(1);
    });

    it('等待確認、改刪單結果待確認時按下：不重新整理', () => {
        m.confirm = {};
        prompt()[0]!.props.onClick();
        m.confirm = null;
        m.reasons = ['mutation-outcome'];
        prompt()[0]!.props.onClick();
        expect(reload).not.toHaveBeenCalled();
    });
});

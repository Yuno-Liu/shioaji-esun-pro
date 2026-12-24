// 根層錯誤邊界：共用元件渲染出錯時顯示說明與重新整理，留下紀錄；掛載後移除 mobile.html 的載入畫面
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ERROR_RECORD_KEY } from '../lib/error-record';
import { ROOT_ERROR_TEXT, RootErrorBoundary } from './root-error-boundary';

let view: ReactTestRenderer | undefined;
const store = new Map<string, string>();
const reload = vi.fn();
const remove = vi.fn();
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const render = (child: () => null) => act(async () => { view = create(createElement(RootErrorBoundary, null, createElement(child))); });

beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    vi.stubGlobal('location', { reload });
    vi.stubGlobal('document', { getElementById: (id: string) => (id === 'boot-loading' ? { remove } : null) });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('渲染出錯：說明已送出的委託要到委託頁核對；按下才重新整理；留下紀錄', async () => {
    await render(() => { throw new Error('壞掉 A123456789'); });
    expect(text(all('root-error')[0]!)).toContain(ROOT_ERROR_TEXT.body);
    expect(text(all('root-error')[0]!)).toContain('壞掉 ***');
    expect(reload).not.toHaveBeenCalled();
    all('root-error-reload')[0]!.props.onClick();
    expect(reload).toHaveBeenCalledOnce();
    expect(store.get(ERROR_RECORD_KEY)).toContain('壞掉 ***');
    // 一開始就出錯也要移除載入畫面，否則會蓋住說明
    expect(remove).toHaveBeenCalledOnce();
});

it('正常時只渲染內容，並移除載入畫面', async () => {
    await render(() => null);
    expect(all('root-error')).toHaveLength(0);
    expect(remove).toHaveBeenCalledOnce();
});

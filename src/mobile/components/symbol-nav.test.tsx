// 上一檔／下一檔的全螢幕過場與版面：瀏覽器全螢幕的接手、沒有買賣鍵的過場畫面、360px 寬放得下
import { readFileSync } from 'node:fs';
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/contracts-cache', () => ({ getCachedContract: (code: string) => (code === '2317' ? { name: '鴻海' } : undefined) }));

import { leaveApiFullscreen, newFullscreenKeep, useChartFullscreen } from '../hooks/use-chart-fullscreen';
import { FullscreenPlaceholder, SymbolNavContext, SymbolPendingView, symbolText, TradeKeepContext, type SymbolNav, type TradeKeep } from './symbol-nav';

let view: ReactTestRenderer | undefined;
let doc: { fullscreenEnabled: boolean; fullscreenElement: unknown; documentElement: { requestFullscreen: () => Promise<void> }; exitFullscreen: ReturnType<typeof vi.fn>; addEventListener: unknown; removeEventListener: unknown };
const listeners = new Set<() => void>();
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    listeners.clear();
    doc = {
        fullscreenEnabled: true,
        fullscreenElement: null,
        documentElement: { requestFullscreen: async () => { doc.fullscreenElement = {}; } },
        exitFullscreen: vi.fn(async () => { doc.fullscreenElement = null; }),
        addEventListener: (_t: string, l: () => void) => { listeners.add(l); },
        removeEventListener: (_t: string, l: () => void) => { listeners.delete(l); },
    };
    vi.stubGlobal('document', doc);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('全螢幕狀態留到下一張圖', () => {
    let fs: ReturnType<typeof useChartFullscreen>;
    const keep = newFullscreenKeep();
    const Probe = () => { fs = useChartFullscreen(keep); return null; };
    const mount = (key: string) => act(async () => { if (view) view.update(createElement(Probe, { key })); else view = create(createElement(Probe, { key })); });

    it('換圖不離開瀏覽器全螢幕；由交易頁卸載時離開；途中使用者自己離開就不再進入', async () => {
        await mount('a');
        await act(async () => fs.enter());
        expect(fs.fullscreen).toBe(true);
        await mount('b');
        expect(fs.fullscreen).toBe(true);
        expect(doc.exitFullscreen).not.toHaveBeenCalled();
        leaveApiFullscreen(keep);
        expect(doc.exitFullscreen).toHaveBeenCalledTimes(1);
        await act(async () => fs.exit());
        await act(async () => fs.enter());
        doc.fullscreenElement = null; // 換圖途中按了系統返回鍵
        await mount('c');
        expect(fs.fullscreen).toBe(false);
    });
});

describe('換商品途中的畫面', () => {
    const nav: SymbolNav = { title: '持倉', position: 2, total: 3, prev: { key: '2330' }, next: { key: '2454' }, step: vi.fn() };
    const wrap = (keep: TradeKeep, child: ReactNode) => createElement(TradeKeepContext.Provider, { value: keep }, createElement(SymbolNavContext.Provider, { value: nav }, child));
    const keepWith = (shown: boolean): TradeKeep => ({ fs: { ...newFullscreenKeep(), manual: shown, shown }, carryTo: null, tabs: {}, focus: null });

    it('上一張圖是全螢幕：接手整個畫面，有上一檔／下一檔與退出，沒有買賣鍵；不是全螢幕時不出現', async () => {
        await act(async () => { view = create(wrap(keepWith(true), createElement(SymbolPendingView, { entry: { key: '2317' } }))); });
        expect(byId('chart-fs-placeholder')).toHaveLength(1);
        const labels = view!.root.findAll(n => n.type === 'button').map(b => b.props['aria-label'] ?? b.children.join(''));
        expect(labels).toEqual(['退出全螢幕', '上一檔 2330', '下一檔 2454']);
        await act(async () => { view!.root.findAll(n => n.type === 'button')[0]!.props.onClick(); });
        expect(byId('chart-fs-placeholder')).toHaveLength(0);
        await act(async () => { view!.update(wrap(keepWith(false), createElement(FullscreenPlaceholder, { key: 'x', title: '2317', children: null }))); });
        expect(byId('chart-fs-placeholder')).toHaveLength(0);
    });

    it('名稱：清單沒帶名稱時用合約快取，美股顯示代碼', () => {
        expect(symbolText({ key: '2317' })).toBe('2317 鴻海');
        expect(symbolText({ key: 'US:AAPL', name: 'Apple' })).toBe('AAPL Apple');
        expect(symbolText({ key: '9999' })).toBe('9999');
    });
});

describe('版面：360px 寬、字級 1.3 不超出', () => {
    const css = readFileSync(new URL('../styles/symbol-nav.css.ts', import.meta.url), 'utf8');

    it('兩顆鍵各 44px 固定寬、買賣鍵可縮；3/12 只在 390px 以上且字級不是「大」時顯示', () => {
        const nav = Number(/width: '(\d+)px'/.exec(css)![1]);
        const gap = Number(/gap: '(\d+)px'/.exec(css)![1]);
        expect(nav).toBeGreaterThanOrEqual(44);
        expect(css).toContain('minmax(0, 1fr) minmax(0, 1fr)');
        expect(css).toContain("padding: '0 4px'");
        expect(css).toMatch(/'\(min-width: 390px\)'[\s\S]*?data-sj-font-scale="1\.3"[\s\S]*?display: 'none'/);
        // 360 − 左右內距 2rem − 兩顆鍵與間距 − 買賣鍵間距 12×2，每顆買賣鍵要放得下「買 進」（1.1875rem 粗體 2 字＋空格）＋左右內距
        const rem = 16 * 1.3;
        const each = (360 - 2 * rem - (nav * 2 + gap) - 12 * 2) / 2;
        expect(each).toBeGreaterThan(1.1875 * rem * 2.35 + 8);
    });
});

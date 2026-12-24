// 殼層的離開期間整理：掛載就開始監看、卸載停止；沒點通知前不載入面板
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), load: vi.fn(), startClose: vi.fn(), stopClose: vi.fn() }));
vi.mock('../lib/away-summary', () => ({ startAwaySummary: () => { m.start(); return m.stop; } }));
vi.mock('../lib/close-refusal', () => ({ startCloseRefusals: () => { m.startClose(); return m.stopClose; }, closeRefusalTells: () => false }));
vi.mock('../lib/deferred-modules', () => ({
    loadAwaySheet: async () => { m.load(); return { AwaySummarySheet: ({ view }: { view: unknown }) => createElement('div', { 'data-open': view !== null }) }; },
}));

import { closeAwayView, openAwayView } from '../lib/away-notice';
import { AwaySummaryHost } from './away-summary-host';

let view: ReactTestRenderer;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(() => { closeAwayView(); vi.unstubAllGlobals(); });

it('點了通知才載入面板；關閉後保留面板播退場', async () => {
    await act(async () => { view = create(createElement(AwaySummaryHost)); });
    expect(m.start).toHaveBeenCalledTimes(1);
    expect(m.startClose).toHaveBeenCalledTimes(1);
    expect(m.load).not.toHaveBeenCalled();
    await act(async () => { openAwayView([]); });
    await act(async () => { await Promise.resolve(); });
    expect(m.load).toHaveBeenCalledTimes(1);
    expect(view.root.findByType('div').props['data-open']).toBe(true);
    await act(async () => { closeAwayView(); });
    expect(view.root.findByType('div').props['data-open']).toBe(false);
    await act(async () => view.unmount());
    expect(m.stop).toHaveBeenCalledTimes(1);
    expect(m.stopClose).toHaveBeenCalledTimes(1);
});

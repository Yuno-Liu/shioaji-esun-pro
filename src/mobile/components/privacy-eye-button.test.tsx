// 頁首眼睛鍵：與設定裡的「遮蔽金額」開關是同一個狀態，兩邊互相跟著變
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPrivacyMoney, setPrivacyMoney } from '../../lib/privacy';
import { DisplayCard } from './account/display-card';
import { PrivacyEyeButton } from './privacy-eye-button';

let view: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
    await act(async () => { view?.unmount(); setPrivacyMoney(false); });
    view = undefined;
    vi.unstubAllGlobals();
});

it('按眼睛鍵與按設定開關互相同步', async () => {
    await act(async () => { view = create(createElement('div', null, createElement(PrivacyEyeButton), createElement(DisplayCard))); });
    const host = (id: string) => view!.root.find(n => n.props['data-testid'] === id && typeof n.type === 'string');
    const eye = () => host('privacy-eye');
    const toggle = () => host('display-privacy-money');
    expect([eye().props['aria-pressed'], toggle().props['aria-checked']]).toEqual([false, false]);
    await act(async () => { eye().props.onClick(); });
    expect(getPrivacyMoney()).toBe(true);
    expect([eye().props['aria-pressed'], toggle().props['aria-checked']]).toEqual([true, true]);
    await act(async () => { toggle().props.onClick(); });
    expect([eye().props['aria-pressed'], toggle().props['aria-checked']]).toEqual([false, false]);
});

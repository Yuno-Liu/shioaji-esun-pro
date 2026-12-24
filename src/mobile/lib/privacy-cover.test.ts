// @vitest-environment happy-dom
// 切到其他 App 時的遮蓋：只在遮蔽金額開啟時出現、回來就移除、不動到面板與焦點
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setPrivacyMoney } from '../../lib/privacy';
import { installPrivacyCover } from './privacy-cover';

let visibility: DocumentVisibilityState = 'visible';
let uninstall: () => void = () => undefined;
const covers = () => document.querySelectorAll('[data-testid="privacy-cover"]');
const go = (state: DocumentVisibilityState, event = true) => {
    visibility = state;
    if (event) document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    uninstall = installPrivacyCover();
});
afterEach(() => {
    uninstall();
    setPrivacyMoney(false);
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

it('沒開遮蔽金額：頁面隱藏時什麼都不加', () => {
    go('hidden');
    expect(covers()).toHaveLength(0);
});

it('開啟時：隱藏就同步加上，回來就移除；面板與焦點不變', () => {
    setPrivacyMoney(true);
    document.body.innerHTML = '<div role="dialog"><button id="inside">x</button></div>';
    const button = document.getElementById('inside')!;
    button.focus();
    go('hidden');
    go('hidden');
    expect(covers()).toHaveLength(1);
    expect(covers()[0]!.getAttribute('aria-hidden')).toBe('true');
    expect(document.activeElement).toBe(button);
    go('visible');
    expect(covers()).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(button);
});

it('回來時沒收到 visibilitychange：pageshow、focus 或點一下都會移除', () => {
    setPrivacyMoney(true);
    const back = [
        () => window.dispatchEvent(new Event('pageshow')),
        () => window.dispatchEvent(new Event('focus')),
        () => covers()[0]!.dispatchEvent(new Event('pointerdown')),
    ];
    for (const act of back) {
        go('hidden');
        expect(covers()).toHaveLength(1);
        go('visible', false);
        act();
        expect(covers()).toHaveLength(0);
    }
});

it('重複安裝只會有一組監聽器', () => {
    const append = vi.spyOn(document.body, 'appendChild');
    uninstall = installPrivacyCover();
    setPrivacyMoney(true);
    go('hidden');
    expect(append).toHaveBeenCalledTimes(1);
    uninstall();
    expect(covers()).toHaveLength(0);
    go('hidden');
    expect(covers()).toHaveLength(0);
});

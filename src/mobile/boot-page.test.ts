// @vitest-environment happy-dom
// mobile.html：載入畫面與啟動失敗畫面（React 掛載前，直接執行頁面裡的 inline script）
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STANDARD } from '../lib/theme-palette';

const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../mobile.html'), 'utf8');
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
const body = /<body>([\s\S]*?)<script type="module"/.exec(html)![1]!;

const reload = vi.fn();
const added: [EventTarget, string, EventListener, unknown][] = [];
const el = (id: string) => document.getElementById(id);

function boot(): HTMLScriptElement {
    new Function(inline[0]!)();
    document.body.innerHTML = body;
    const entry = document.createElement('div') as unknown as HTMLScriptElement;
    Object.defineProperties(entry, { tagName: { value: 'SCRIPT' }, src: { value: 'https://host/mobile-abc.js' } });
    document.body.appendChild(entry);
    return entry;
}

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    reload.mockClear();
    document.documentElement.removeAttribute('data-boot-theme');
    vi.stubGlobal('location', { reload });
    const original = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, fn: EventListener, opts: unknown) => {
        added.push([window, type, fn, opts]);
        original(type, fn, opts as boolean);
    }) as typeof window.addEventListener);
});
afterEach(() => {
    for (const [target, type, fn, opts] of added.splice(0)) target.removeEventListener(type, fn, opts as boolean);
    window.onerror = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('載入畫面', () => {
    it('在 #root 之外（啟動保護看 #root 是不是空的）、固定定位、沒有動畫；整頁只有一段 inline script', () => {
        boot();
        expect(inline).toHaveLength(1);
        expect(html.match(/<body>/g)).toHaveLength(1);
        // ES5：呼叫的參數結尾不可有逗號，也沒有 const、箭頭函式
        expect(inline[0]!).not.toMatch(/,\s*\)|=>|\b(?:const|let)\b/);
        expect(el('root')!.childNodes).toHaveLength(0);
        expect(el('boot-loading')!.textContent).toBe('載入中…');
        expect(css).toContain('position: fixed');
        expect(css).not.toMatch(/animation|transition/);
    });

    it('顏色與主題的背景、文字相同', () => {
        for (const c of [STANDARD.dark.background, STANDARD.dark.foreground, STANDARD.light.background, STANDARD.light.foreground]) expect(css).toContain(c);
    });

    it.each([
        [null, null],
        [{ mode: 'light' }, 'light'],
        [{ mode: 'midnight' }, 'dark'],
        [{ mode: 'custom', custom: { base: 'light' } }, 'light'],
        [{ mode: 'custom' }, 'dark'],
    ])('依 App 儲存的主題 %j → %s', (saved, expected) => {
        if (saved) localStorage.setItem('sj-pro-theme', JSON.stringify(saved));
        boot();
        expect(document.documentElement.getAttribute('data-boot-theme')).toBe(expected);
    });
});

it('沒有 inline 事件屬性：內容安全政策會擋下', () => {
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    expect(inline[0]!).not.toMatch(/setAttribute\(\s*'on|javascript:/i);
});

describe('啟動失敗', () => {
    it('入口 JS 下載失敗：移除載入畫面、說明原因、按下才重新整理', () => {
        const entry = boot();
        entry.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(250);
        expect(el('boot-loading')).toBeNull();
        expect(el('boot-error')!.textContent).toContain('可能是網路不穩');
        const button = el('boot-error')!.querySelector('button')!;
        expect(button.textContent).toBe('重新整理');
        expect(reload).not.toHaveBeenCalled();
        button.click();
        expect(reload).toHaveBeenCalledOnce();
    });

    it('程式執行錯誤：顯示錯誤內容，不把使用者帶到上游的回報頁', () => {
        boot();
        window.onerror!('Uncaught TypeError: x is not a function', 'https://host/a.js', 1, 2, undefined);
        vi.advanceTimersByTime(250);
        expect(el('boot-error')!.textContent).toContain('x is not a function');
        expect(el('boot-error')!.textContent).not.toContain('網路');
        expect(html).not.toMatch(/github\.com|issues/i);
    });

    it('React 已經掛載後的錯誤、圖片等其他資源失敗：不顯示', () => {
        const entry = boot();
        const img = document.body.appendChild(document.createElement('img'));
        img.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(250);
        expect(el('boot-error')).toBeNull();
        el('root')!.appendChild(document.createElement('div'));
        entry.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(250);
        expect(el('boot-error')).toBeNull();
    });
});

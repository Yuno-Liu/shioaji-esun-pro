// src/mobile/lib/app-update.ts — 偵測有沒有部署新版（只偵測，提示與重新整理在 components/update-prompt.tsx）
//
// 做法：重新讀取 mobile.html（伺服器設 no-cache，沒變時只回 304），比對它引用的入口 JS 和這個頁面正在執行的是不是同一個。
// 入口檔名帶內容雜湊，任何程式改動都會換名。
// 時機：回到前景、可見時每 CHECK_INTERVAL_MS、延遲載入的檔案載入失敗（重新部署後舊檔會是 404）。
// 每次最多一個請求；失敗一律不提示、不重試。找到新版後不再檢查。

import { useSyncExternalStore } from 'react';

const PAGE = '/mobile.html';
export const CHECK_INTERVAL_MS = 30 * 60_000;
/** 頻繁切換 App 時，兩次檢查至少隔這麼久 */
export const RESUME_GAP_MS = 60_000;
/** 一次預先載入多個檔案都失敗時，只檢查一次 */
const LOAD_ERROR_GAP_MS = 5_000;

let available = false;
let lastCheckAt = 0;
const listeners = new Set<() => void>();

const withoutQuery = (src: string) => src.split('?')[0]!;

/** HTML 裡第一個 module script 的網址；不是 App 的頁面（例如錯誤頁）回 null */
export function entryScriptOf(html: string): string | null {
    for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
        const src = /\btype="module"/i.test(tag) ? /\bsrc="([^"]+)"/i.exec(tag)?.[1] : undefined;
        if (src) return withoutQuery(src);
    }
    return null;
}

async function check(running: string, minGapMs: number): Promise<void> {
    if (available || document.visibilityState === 'hidden' || Date.now() - lastCheckAt < minGapMs) return;
    lastCheckAt = Date.now();
    try {
        const res = await fetch(PAGE, { cache: 'no-cache' });
        const latest = res.ok ? entryScriptOf(await res.text()) : null;
        if (latest === null || latest === running) return;
        available = true;
        listeners.forEach(l => l());
    } catch {
        // 沒有網路或伺服器正在重新啟動：下次再看
    }
}

/** 開始檢查；回傳停止函式。這個頁面沒有入口 script（單元測試）時不做事 */
export function startUpdateCheck(): () => void {
    const src = typeof document === 'undefined' ? null : document.querySelector?.('script[type="module"][src]')?.getAttribute('src');
    if (!src) return () => undefined;
    const running = withoutQuery(src);
    lastCheckAt = Date.now(); // 頁面剛載入，就是最新的
    const onVisibility = () => { void check(running, RESUME_GAP_MS); };
    // Vite 在任何動態 import 失敗時發出這個事件；不 preventDefault，錯誤照常交給各區塊的錯誤邊界
    const onLoadError = () => { void check(running, LOAD_ERROR_GAP_MS); };
    const timer = setInterval(() => { void check(running, 0); }, CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('vite:preloadError', onLoadError);
    return () => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('vite:preloadError', onLoadError);
    };
}

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};
const isAvailable = () => available;
export function useUpdateAvailable(): boolean {
    return useSyncExternalStore(subscribe, isAvailable, isAvailable);
}

/** 只給測試用 */
export function resetAppUpdateForTest(): void {
    available = false;
    lastCheckAt = 0;
    listeners.clear();
}

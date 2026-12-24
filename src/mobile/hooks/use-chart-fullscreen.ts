// src/mobile/hooks/use-chart-fullscreen.ts — 圖表全螢幕的狀態（trade-chart.tsx 與換商品時的過場畫面共用）
//
// - 手機轉橫向自動進入（lib/chart-fullscreen.ts）；手動進入時若支援才另對 <html> 呼叫 requestFullscreen。
// - keep：交易頁持有的狀態。換商品會重建圖表，手動進入、「這次橫向已退出」與瀏覽器全螢幕靠它留到下一張圖；
//   圖表卸載時不離開瀏覽器全螢幕，改由交易頁卸載時離開（leaveApiFullscreen）。沒有 keep 時狀態只屬於這張圖。

import { useEffect, useState } from 'react';
import { currentOrientationEnv, shouldAutoFullscreen } from '../lib/chart-fullscreen';

export interface FullscreenKeep {
    manual: boolean;
    /** 這次橫向已退出；轉回直向時清掉 */
    dismissed: boolean;
    /** 由我們進入的瀏覽器全螢幕 */
    api: boolean;
    /** 上一張圖是否正以全螢幕顯示（過場畫面據此接手） */
    shown: boolean;
}

export const newFullscreenKeep = (): FullscreenKeep => ({ manual: false, dismissed: false, api: false, shown: false });

const inApiFullscreen = () => typeof document !== 'undefined' && !!document.fullscreenElement;

export function leaveApiFullscreen(keep: FullscreenKeep): void {
    if (!keep.api) return;
    keep.api = false;
    try {
        if (inApiFullscreen()) void document.exitFullscreen?.().catch(() => undefined);
    } catch { /* 不支援 */ }
}

export function useChartFullscreen(shared: FullscreenKeep | null): { fullscreen: boolean; enter: () => void; exit: () => void } {
    const [keep] = useState(() => {
        const k = shared ?? newFullscreenKeep();
        // 換商品途中使用者從系統離開了瀏覽器全螢幕
        if (k.api && !inApiFullscreen()) k.api = k.manual = false;
        if (!shouldAutoFullscreen(currentOrientationEnv())) k.dismissed = false;
        return k;
    });
    const [manual, setManualState] = useState(keep.manual);
    const [auto, setAuto] = useState(() => shouldAutoFullscreen(currentOrientationEnv()));
    const [dismissed, setDismissedState] = useState(keep.dismissed);
    const setManual = (v: boolean) => { keep.manual = v; setManualState(v); };
    const setDismissed = (v: boolean) => { keep.dismissed = v; setDismissedState(v); };
    const fullscreen = manual || (auto && !dismissed);

    // 手機轉橫向自動進入；轉回直向時清掉「這次橫向已退出」
    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
        const onChange = () => {
            const a = shouldAutoFullscreen(currentOrientationEnv());
            setAuto(a);
            if (!a) {
                keep.dismissed = false;
                setDismissedState(false);
            }
        };
        window.addEventListener('resize', onChange);
        window.addEventListener('orientationchange', onChange);
        const so = typeof screen !== 'undefined' ? (screen as { orientation?: EventTarget }).orientation : undefined;
        try { so?.addEventListener?.('change', onChange); } catch { /* 舊瀏覽器 */ }
        return () => {
            window.removeEventListener('resize', onChange);
            window.removeEventListener('orientationchange', onChange);
            try { so?.removeEventListener?.('change', onChange); } catch { /* 舊瀏覽器 */ }
        };
    }, [keep]);

    // 使用者從系統（返回鍵）離開 Fullscreen API 時，一併離開 CSS 全螢幕
    useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        const onFsChange = () => {
            if (keep.api && !document.fullscreenElement) {
                keep.api = keep.manual = false;
                setManualState(false);
            }
        };
        document.addEventListener('fullscreenchange', onFsChange);
        return () => {
            document.removeEventListener('fullscreenchange', onFsChange);
            if (!shared) leaveApiFullscreen(keep);
        };
    }, [keep, shared]);

    const enter = () => {
        setManual(true);
        setDismissed(false);
        // 對 <html> 而不是圖表元素：下單、指標等底部面板在圖表之外，仍要看得到
        try {
            const root = typeof document !== 'undefined' ? document.documentElement : null;
            if (root && document.fullscreenEnabled && !document.fullscreenElement && typeof root.requestFullscreen === 'function') {
                keep.api = true;
                void root.requestFullscreen().catch(() => { keep.api = false; });
            }
        } catch {
            keep.api = false;
        }
    };
    const exit = () => {
        setManual(false);
        if (auto) setDismissed(true);
        leaveApiFullscreen(keep);
    };
    return { fullscreen, enter, exit };
}

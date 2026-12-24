// src/mobile/components/watch-sparkline.tsx — 自選列的迷你走勢（canvas；參考桌面 src/components/sparkline.tsx，不 import 它）
//
// - 當日 1 分 K 收盤價折線＋淡色面積；昨收（所畫那一段的參考價，lib windowReference；報價已經是下一段的就不用它的，
//   不知道時不畫虛線）畫虛線基準並決定顏色：最後一點高於參考價 up 色、低於 down 色、
//   相等（平盤）mutedForeground（vars.color.up／down，跟著台灣／國際配色）；沒有參考價時以第一點比較。
// - 即時價只更新尾端點（points＋last）；重繪以 rAF 合併，依 devicePixelRatio 設定畫布像素；主題變更時重畫。
//   即時成交造成的重畫每檔約每秒一次（lib/watch-sparkline-data.ts 的 SPARK_REDRAW_MS）。
// - 畫布尺寸與顏色讀一次就沿用（SparkLook），不必每次重畫都問版面與樣式；主題、配色改變，或 ResizeObserver 回報尺寸改變
//   （字級、旋轉、從隱藏變可見）時重讀。沒有 ResizeObserver 時每次都重讀。
// - 沒有動畫（減少動態下行為相同）。沒有 canvas／2D context 的環境（測試）不畫。
// - 預設尺寸是自選列的 56×32（styles.spark）；傳 className 時改用該尺寸，並以 ResizeObserver 在版面尺寸改變時重畫（指數列展開面板）。
// - 橫軸固定為交易時段（使用者要求；股票、指數 09:00–13:30，期貨／選擇權日盤 08:45–13:45、夜盤 15:00–05:00；
//   美股一般盤，紐約時間 09:30–16:00）：
//   每點依 xs（時段內位置 0–1）擺放，盤中線只畫到最後一點、隨時間往右延伸，淡色面積只填到最後一點，
//   昨收虛線仍橫跨全寬。附加即時價（last）或 xs 與點數不符時退回等距、填滿寬度。
// - 資料與請求上限在 lib/watch-sparkline-data.ts；本元件只負責畫。
// - 延遲載入（首屏體積）：自選頁經 lib/deferred-modules.ts 的 loadWatchSparkline() 載入 WatchSparkCell，
//   本檔與 lib/watch-sparkline-data.ts（含時段計算）都不進首屏 chunk。自選頁只為「可見列」掛載 WatchSparkCell，
//   不可見列沒有 canvas、沒有點陣、不排 rAF；卸載時把畫布尺寸歸 0，立即釋放點陣（iOS 對 canvas 總記憶體有上限）。

import { useEffect, useRef, useState } from 'react';
import { themeKey, useThemeSettings } from '../../lib/theme-store';
import type { ContractBase, ContractInfo } from '../../lib/types/contract';
import { vars } from '../../theme.css';
import { useSparkline, useSparkSnapshot, useSparkTick, windowReference } from '../lib/watch-sparkline-data';
import * as styles from '../styles/watchlist.css';

/** vanilla-extract 的 var(--x) 解析成實際顏色 */
function cssColor(el: Element, ref: string): string {
    if (!ref.startsWith('var(')) return ref;
    const name = ref.slice(4, -1).split(',')[0]!.trim();
    try {
        return getComputedStyle(el).getPropertyValue(name).trim() || '#888';
    } catch {
        return '#888';
    }
}

/** 純函式：決定走勢方向（供測試）；相等為平盤 flat，不畫成上漲色 */
export function sparkTone(data: readonly number[], reference: number | undefined): 'up' | 'down' | 'flat' {
    const last = data[data.length - 1]!;
    const base = reference !== undefined && reference > 0 ? reference : data[0]!;
    return last > base ? 'up' : last < base ? 'down' : 'flat';
}

const TONE_COLOR = { up: vars.color.up, down: vars.color.down, flat: vars.color.mutedForeground } as const;

/** 畫布的 CSS 尺寸與已解析的顏色 */
export interface SparkLook {
    w: number;
    h: number;
    colors: Record<keyof typeof TONE_COLOR, string>;
}

export function measureSparkLook(cv: HTMLCanvasElement): SparkLook {
    return {
        w: cv.clientWidth || 56,
        h: cv.clientHeight || 32,
        colors: { up: cssColor(cv, TONE_COLOR.up), down: cssColor(cv, TONE_COLOR.down), flat: cssColor(cv, TONE_COLOR.flat) },
    };
}

/** xs：每個點的橫向位置（0–1，時間軸）；缺少或長度不符時等距排列。look：沿用已讀過的尺寸與顏色 */
export function drawSparkline(
    cv: HTMLCanvasElement, data: readonly number[], reference: number | undefined, xs?: readonly number[] | null, look: SparkLook = measureSparkLook(cv),
): void {
    const { w: cssW, h: cssH, colors } = look;
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const pw = Math.max(1, Math.round(cssW * dpr));
    const ph = Math.max(1, Math.round(cssH * dpr));
    if (cv.width !== pw) cv.width = pw;
    if (cv.height !== ph) cv.height = ph;
    const ctx = typeof cv.getContext === 'function' ? cv.getContext('2d') : null;
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (data.length < 2) return;

    const ref = reference !== undefined && reference > 0 ? reference : undefined;
    let min = Math.min(...data);
    let max = Math.max(...data);
    if (ref !== undefined) {
        min = Math.min(min, ref);
        max = Math.max(max, ref);
    }
    if (max === min) {
        max += 1;
        min -= 1;
    }
    const pad = (max - min) * 0.08;
    min -= pad;
    max += pad;
    const timed = xs && xs.length === data.length ? xs : null;
    const x = (i: number) => (timed ? timed[i]! : i / (data.length - 1)) * cssW;
    const y = (v: number) => cssH - ((v - min) / (max - min)) * (cssH - 2) - 1;

    if (ref !== undefined) {
        ctx.strokeStyle = colors.flat;
        ctx.globalAlpha = 0.7;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y(ref)) + 0.5);
        ctx.lineTo(cssW, Math.round(y(ref)) + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    const color = colors[sparkTone(data, ref)];
    ctx.beginPath();
    data.forEach((v, i) => {
        if (i === 0) ctx.moveTo(x(0), y(v));
        else ctx.lineTo(x(i), y(v));
    });
    // 淡色面積：沿折線到底部封閉（單色＋低不透明度，不用漸層以免透明端偏黑）
    ctx.save();
    ctx.lineTo(x(data.length - 1), cssH);
    ctx.lineTo(x(0), cssH);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.14;
    ctx.fill();
    ctx.restore();

    ctx.beginPath();
    data.forEach((v, i) => {
        if (i === 0) ctx.moveTo(x(0), y(v));
        else ctx.lineTo(x(i), y(v));
    });
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.lineJoin = 'round';
    ctx.stroke();
}

export function WatchSparkline({ points, last, reference, className, xs }: { points: readonly number[] | null; last?: number; reference?: number; className?: string; xs?: readonly number[] | null }) {
    const ref = useRef<HTMLCanvasElement | null>(null);
    const theme = themeKey(useThemeSettings());
    // 畫布寬高改變（旋轉、字級、窄螢幕自選列改為 40px）時重畫
    const [resized, setResized] = useState(0);
    const look = useRef<{ theme: string; resized: number; value: SparkLook } | null>(null);
    useEffect(() => {
        const cv = ref.current;
        if (!cv || typeof ResizeObserver !== 'function') return;
        const ro = new ResizeObserver(() => setResized(n => n + 1));
        ro.observe(cv);
        return () => ro.disconnect();
    }, []);
    useEffect(() => {
        const cv = ref.current;
        if (!cv || typeof requestAnimationFrame !== 'function') return;
        const raf = requestAnimationFrame(() => {
            const base = points ?? [];
            const data = base.length > 0 && last !== undefined && Number.isFinite(last) ? [...base, last] : base;
            if (look.current?.theme !== theme || look.current.resized !== resized || typeof ResizeObserver !== 'function') {
                look.current = { theme, resized, value: measureSparkLook(cv) };
            }
            drawSparkline(cv, data, reference, data === base ? xs : null, look.current.value);
        });
        return () => cancelAnimationFrame(raf);
    }, [points, last, reference, theme, resized, xs]);
    // 卸載時釋放點陣（DPR 3 的 56×32 畫布約 64 KB；只靠 GC 時 iOS 可能遲遲不回收）
    useEffect(() => {
        const cv = ref.current;
        return () => {
            if (!cv) return;
            cv.width = 0;
            cv.height = 0;
        };
    }, []);
    return <canvas ref={ref} className={className ?? styles.spark} aria-hidden='true' data-testid='watch-spark' data-points={points ? points.length : 0} />;
}

export interface WatchSparkCellProps {
    contract: ContractBase & Partial<ContractInfo>;
    /** 列上的報價（快照、真實成交、指數）：台股的昨收由時間落在所畫時段的那一筆推得 */
    quote?: Parameters<typeof windowReference>[2];
    /** 只有美股用：列上報價的參考價；0 或缺少時用資料帶的前收，再沒有就不畫基準線 */
    reference?: number;
    /** 列已節流的即時成交（以分鐘為桶寫入尾段；試撮不算） */
    tick: Parameters<typeof useSparkTick>[1];
    /** 畫布尺寸（預設自選列的 styles.spark 56×32；底部指數列展開面板填滿欄寬） */
    className?: string;
}

/**
 * 自選列走勢欄（延遲載入的入口）：只在列可見時掛載，掛載期間 retain（請求上限見 lib/watch-sparkline-data.ts），
 * 卸載即釋放（尚未開始的請求移出佇列）。
 */
export function WatchSparkCell({ contract, quote, reference, tick, className }: WatchSparkCellProps) {
    const series = useSparkline(contract, true);
    useSparkTick(contract, tick);
    useSparkSnapshot(contract, quote?.snapshot, series?.win.start);
    const base = contract.region === 'US' ? reference || series?.reference : series ? windowReference(contract, series.win, quote ?? {}) : undefined;
    return <WatchSparkline points={series?.points ?? null} xs={series?.xs ?? null} reference={base} className={className} />;
}

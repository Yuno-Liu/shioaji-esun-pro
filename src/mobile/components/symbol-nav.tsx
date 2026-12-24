// src/mobile/components/symbol-nav.tsx — 交易頁［上一檔］［下一檔］（設計規格 §7.3「上一檔／下一檔」）
//
// 這裡只有畫面與交易頁留下的狀態；切換的流程在 hooks/use-symbol-nav.ts。
// - 清單取自 lib/symbol-list.ts 的快照（從哪個清單點進來就用哪個；直接開啟時用目前自選清單）；到頭到尾不繞圈。
// - 快速連按合併：按下後 250ms 內沒有再按才以 replace 導覽，只載入最後停下的那一檔；返回鍵仍回到清單。
// - 交易安全：按下的同時舊商品的頁面就整個卸載，改顯示目標商品的過場畫面（沒有價格、五檔、平倉、選價，買賣鍵停用）；
//   新商品的頁面掛上後才能下單，所以買賣一律是畫面上寫的那一檔。只導覽，不呼叫 openTicket 或任何送單函式。
// - 任何面板、下單或確認開著，或委託送出中（含其他分頁的刪改單）時按了沒有作用。
// - 不為上一檔／下一檔訂閱行情或查詢合約；名稱來自清單或合約快取。

import { ChevronDown } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { getCachedContract } from '../../lib/contracts-cache';
import { useChartFullscreen, type FullscreenKeep } from '../hooks/use-chart-fullscreen';
import { displayCode } from '../lib/product-key';
import type { SymbolEntry } from '../lib/symbol-list';
import * as cs from '../styles/chart.css';
import { focusRing, pressable } from '../styles/primitives.css';
import * as s from '../styles/symbol-nav.css';
import * as styles from '../styles/trade.css';

export type Step = -1 | 1;

export interface SymbolNav {
    title: string;
    /** 從 1 開始 */
    position: number;
    total: number;
    prev: SymbolEntry | null;
    next: SymbolEntry | null;
    step(dir: Step): void;
}

/** 交易頁持有、換商品重建頁面時留下來的狀態 */
export interface TradeKeep {
    fs: FullscreenKeep;
    /** 以上一檔／下一檔換到的商品：只有它沿用分頁選擇，其他方式換商品照舊回到預設 */
    carryTo: string | null;
    tabs: Record<string, string>;
    /** 全螢幕裡按的鍵：頁面重建後把焦點放回同一顆 */
    focus: Step | null;
}

export const SymbolNavContext = createContext<SymbolNav | null>(null);
export const TradeKeepContext = createContext<TradeKeep | null>(null);

/** 「2317 鴻海」；美股顯示 AAPL。沒有名稱時只有代碼 */
export function symbolText(e: SymbolEntry): string {
    const name = e.name || getCachedContract(e.key)?.name;
    return `${displayCode(e.key)}${name ? ` ${name}` : ''}`;
}

/** 分頁選擇（五檔／明細／公司、美股最佳一檔／明細）：以上一檔／下一檔換商品時沿用，其他情況用預設 */
export function useStepTab<T extends string>(scope: 'tw' | 'us', code: string, initial: T): [T, (v: T) => void] {
    const keep = useContext(TradeKeepContext);
    const [tab, setTab] = useState<T>(() => (keep?.carryTo === code ? keep.tabs[scope] as T | undefined : undefined) ?? initial);
    useEffect(() => {
        if (!keep) return;
        if (keep.carryTo !== code) {
            keep.carryTo = null;
            keep.tabs = {};
        }
        keep.tabs[scope] = tab;
    }, [keep, scope, code, tab]);
    return [tab, setTab];
}

/** 兩顆鍵＋「3/12」（放得下才顯示）。holding＝過場畫面：不清掉要還原焦點的鍵 */
export function SymbolNavButtons({ fullscreen = false, holding = false }: { fullscreen?: boolean; holding?: boolean }) {
    const nav = useContext(SymbolNavContext);
    const keep = useContext(TradeKeepContext);
    const prevRef = useRef<HTMLButtonElement | null>(null);
    const nextRef = useRef<HTMLButtonElement | null>(null);
    // 全螢幕的鍵跟著圖表重建：把焦點放回剛才按的那一顆（一般版面的鍵一直掛著，不需要）
    useEffect(() => {
        if (!fullscreen || !keep || keep.focus === null) return;
        (keep.focus < 0 ? prevRef : nextRef).current?.focus?.({ preventScroll: true });
        if (!holding) keep.focus = null;
    }, [fullscreen, holding, keep]);
    if (!nav) return null;
    const button = (dir: Step, entry: SymbolEntry | null) => {
        const word = dir < 0 ? '上一檔' : '下一檔';
        return (
            <button
                ref={dir < 0 ? prevRef : nextRef}
                type='button'
                className={`${s.button} ${pressable} ${focusRing}`}
                aria-label={entry ? `${word} ${symbolText(entry)}` : `${word}（已到${dir < 0 ? '第一' : '最後一'}檔）`}
                // 只標 aria-disabled：設 disabled 會讓剛按到底的鍵失去焦點
                aria-disabled={entry ? undefined : true}
                onClick={() => {
                    if (!entry) return;
                    if (fullscreen && keep) keep.focus = dir;
                    nav.step(dir);
                }}
                data-testid={dir < 0 ? 'symbol-prev' : 'symbol-next'}
            >
                <ChevronDown className={dir < 0 ? s.iconPrev : s.iconNext} size={24} aria-hidden='true' focusable='false' />
            </button>
        );
    };
    return (
        <div className={s.group} role='group' aria-label={`${nav.title}，第 ${nav.position} 檔，共 ${nav.total} 檔`} data-testid='symbol-nav'>
            {button(-1, nav.prev)}
            <span className={s.position} style={{ minWidth: `${String(nav.total).length * 2 + 1}ch` }} aria-hidden='true' data-testid='symbol-position'>
                {nav.position}/{nav.total}
            </span>
            {button(1, nav.next)}
        </div>
    );
}

/** 沒有買賣鍵的商品（指數、美股）：鍵旁寫出清單名稱；兩鍵之間放不下位置時，位置改寫在這裡 */
export function SymbolNavCaption() {
    const nav = useContext(SymbolNavContext);
    return nav && <span className={s.caption} aria-hidden='true' data-testid='symbol-caption'>{nav.title}<span className={s.captionPosition}>　{nav.position}/{nav.total}</span></span>;
}

/** 全螢幕圖表的下方列：［上一檔］［下一檔］＋買賣鍵（children；沒有時顯示清單名稱） */
export function FullscreenBottomRow({ children, holding = false }: { children?: ReactNode; holding?: boolean }) {
    const nav = useContext(SymbolNavContext);
    if (!nav) return children ? <div className={cs.fsTradeRow}>{children}</div> : null;
    return (
        <div className={s.fullscreenRow}>
            <SymbolNavButtons fullscreen holding={holding} />
            {children ? <div className={s.tradeButtons}>{children}</div> : <SymbolNavCaption />}
        </div>
    );
}

/** 換商品途中圖表還沒掛上：上一張圖是全螢幕時接手整個畫面，不閃回一般版面。沒有價格，也沒有買賣鍵 */
export function FullscreenPlaceholder({ title, children }: { title: string; children: ReactNode }) {
    const keep = useContext(TradeKeepContext)?.fs ?? null;
    const [wanted] = useState(() => keep?.shown === true);
    const { fullscreen, exit } = useChartFullscreen(keep);
    if (!wanted || !fullscreen) return null;
    return (
        <div className={cs.rootFullscreen} role='dialog' aria-label={`${title} 全螢幕圖表`} data-testid='chart-fs-placeholder'>
            <div className={cs.fsBar}>
                <span className={`${cs.fsTitle} ${s.grow}`}>{title}</span>
                <button type='button' className={cs.exitButton} onClick={exit}>退出全螢幕</button>
            </div>
            <div className={cs.frameFullscreen}>
                <div className={styles.chartOverlay}>{children}</div>
            </div>
            <FullscreenBottomRow holding />
        </div>
    );
}

/** 換商品途中：標頭已是目標商品，沒有任何價格與可以下單的東西 */
export function SymbolPendingView({ entry }: { entry: SymbolEntry }) {
    const title = symbolText(entry);
    return (
        <section className={styles.page} data-testid='page-trade' data-pending='true' aria-busy='true'>
            <header className={styles.header}>
                <h1 className={styles.title} data-testid='symbol-pending-title'>{title}</h1>
                <div className={styles.priceRow}><span className={styles.lastPrice}>—</span></div>
            </header>
            <div className={styles.chartWrap}>
                <div className={styles.chartOverlay}><span role='status'>切換到 {title}…</span></div>
            </div>
            <FullscreenPlaceholder title={title}><span>切換中…</span></FullscreenPlaceholder>
        </section>
    );
}

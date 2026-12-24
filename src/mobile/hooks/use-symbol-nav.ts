// src/mobile/hooks/use-symbol-nav.ts — 上一檔／下一檔的切換流程（畫面與安全說明見 components/symbol-nav.tsx）

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getPendingOrderConfirm } from '../../lib/order-confirm';
import { getCondWizardRequest } from '../components/cond/cond-link';
import type { Step, SymbolNav, TradeKeep } from '../components/symbol-nav';
import { getDerivSheet } from '../lib/deriv-link';
import { navigate } from '../lib/hash-router';
import { getMobileUi } from '../lib/mobile-store';
import { getAlertSheetView } from '../lib/price-alert-link';
import { rowKeyOf } from '../lib/product-key';
import { getSheetStackSnapshot } from '../lib/sheet-stack';
import {
    deriveSymbolList,
    dropDerivedSymbolList,
    getSymbolListState,
    inWatchOrder,
    moveSymbolList,
    subscribeSymbolList,
    symbolListFor,
    type SymbolEntry,
    type SymbolList,
} from '../lib/symbol-list';
import { orderDispatchInFlight, tradeMutationInFlight } from '../lib/trading-activity';
import { useOptionalMobileWatchlist } from '../lib/watchlist-context';
import { leaveApiFullscreen, newFullscreenKeep } from './use-chart-fullscreen';

/** 連按合併的時間 */
export const SYMBOL_STEP_MS = 250;

/** 面板、下單、設條件單、到價提醒、股期・權證（含還在載入、畫面上還看不到的）、確認開著，或委託送出中：不換商品 */
export function symbolStepBlocked(): boolean {
    const ui = getMobileUi();
    return getSheetStackSnapshot().depth > 0 || ui.ticket !== null || ui.orderAction !== null || ui.envSwitch !== null
        || getCondWizardRequest() !== null || getAlertSheetView() !== null || getDerivSheet() !== null || getPendingOrderConfirm() !== null || orderDispatchInFlight() || tradeMutationInFlight();
}

const currentHash = () => (typeof location === 'undefined' ? '' : location.hash);

interface Pending {
    from: string;
    target: string;
    list: SymbolList;
}

export function useSymbolNav(code: string): { nav: SymbolNav | null; pending: SymbolEntry | null; keep: TradeKeep } {
    const [keep] = useState<TradeKeep>(() => ({ fs: newFullscreenKeep(), carryTo: null, tabs: {}, focus: null }));
    const lists = useSyncExternalStore(subscribeSymbolList, getSymbolListState, getSymbolListState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const own = useMemo(() => symbolListFor(code), [lists, code]);
    const [pending, setPendingState] = useState<Pending | null>(null);
    const pendingRef = useRef<Pending | null>(null);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const setPending = useCallback((p: Pending | null) => {
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = null;
        pendingRef.current = p;
        setPendingState(p);
    }, []);

    // 路由已經換掉（換好了，或途中按了返回鍵、點了別的連結）：這次切換作廢，不再導覽
    useEffect(() => {
        if (pendingRef.current && pendingRef.current.from !== code) setPending(null);
    }, [code, setPending]);
    useEffect(() => () => {
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = null;
        pendingRef.current = null;
        leaveApiFullscreen(keep.fs);
    }, [keep]);

    const step = useCallback((dir: Step) => {
        if (symbolStepBlocked()) return;
        const before = pendingRef.current?.from === code ? pendingRef.current : null;
        const list = before?.list ?? symbolListFor(code);
        if (!list) return;
        const at = list.entries.findIndex(e => e.key === (before?.target ?? code));
        const target = at < 0 ? undefined : list.entries[at + dir]?.key;
        if (!target) return;
        const hash = currentHash();
        setPending({ from: code, target, list });
        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            // 剛按了返回鍵、網址已換而畫面還沒跟上：不可把上一頁的紀錄蓋掉
            if (currentHash() !== hash) {
                setPending(null);
                return;
            }
            keep.carryTo = target;
            // 按回原本那一檔：不導覽，頁面重新掛上
            if (target === code) {
                setPending(null);
                return;
            }
            // pending 留到路由真的換掉才清除（上面的 effect）：中間不會有一刻回到舊商品
            try {
                navigate({ name: 'trade', code: target }, { replace: true });
                moveSymbolList(code, target);
            } catch {
                // 瀏覽器拒絕改網址（Safari 30 秒 100 次上限）：回到原商品
                keep.carryTo = code;
                setPending(null);
            }
        }, SYMBOL_STEP_MS);
    }, [code, keep, setPending]);

    const active = pending?.from === code ? pending : null;
    const list = active?.list ?? own;
    const shown = active?.target ?? code;
    const nav = useMemo<SymbolNav | null>(() => {
        const at = list ? list.entries.findIndex(e => e.key === shown) : -1;
        if (!list || at < 0 || list.entries.length < 2) return null;
        return { title: list.title, position: at + 1, total: list.entries.length, prev: list.entries[at - 1] ?? null, next: list.entries[at + 1] ?? null, step };
    }, [list, shown, step]);
    const target = active ? active.list.entries.find(e => e.key === active.target) ?? { key: active.target } : null;
    return { nav, pending: target, keep };
}

/**
 * 直接開啟交易頁、或商品不在來源清單時，以目前自選清單補上（順序依自選頁最近一次顯示的排序）。
 * 自選狀態只在這個不輸出節點的元件訂閱，自選更新不重繪交易頁。
 */
export function WatchlistFallback({ code }: { code: string }) {
    const wl = useOptionalMobileWatchlist();
    const items = wl?.items;
    const listId = wl?.activeListId ?? '';
    const name = wl?.serverLists?.find(l => l.id === listId)?.name ?? '';
    const ready = !!wl && !wl.loading && !wl.structureBusy && !wl.loadError;
    useEffect(() => {
        if (!ready || !items || symbolListFor(code)) return;
        const entries = items.map(i => ({ key: rowKeyOf(i.contract), name: i.contract.name }));
        deriveSymbolList(`自選「${name}」`, inWatchOrder(listId, entries), code);
    }, [ready, items, listId, name, code]);
    useEffect(() => dropDerivedSymbolList, []);
    return null;
}

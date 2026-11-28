// src/mobile/hooks/use-us-feed-status.ts — 美股交易頁的行情狀態（唯讀看盤；第 3 期）
//
// 延遲載入：只由美股交易頁的面板（components/us/us-panel.tsx）使用，不進首屏。
// 判斷全部是啟發式（文案用「可能」，不下斷言）：
// - unsupported：美股代碼清單 unsupported、這個 sidecar 沒有美股歷史（usHistoryAvailable false，黏著狀態），
//   或快照查詢丟 UsHistoryUnavailable。重試只能重新載入頁面。
// - live：收到過這個商品的即時成交或一檔（逐筆通知 getUsTickMeta、行情 store 的 tick／bidask）。
// - subscribe-failed：掛載（或按重試）10 秒後，Tick／BidAsk 都沒有登記訂閱，且本頁是串流擁有者、串流 live。
// - no-data：10 秒後串流 live、訂閱已登記，但沒有即時資料且快照為空或失敗（可能是帳號或環境沒有美股行情；
//   無法與冷門股休市區分）。有快照資料（例如休市時的收盤快照）就是 snapshot-only，不顯示「未收到美股行情」。
// - snapshot-only：沒有即時資料、有快照；connecting：其餘（等待中、串流未連上）。
// 重試：重新 retain 這個商品的 Tick／BidAsk（quote-ownership 會對沒訂上的再送一次），並重新起算 10 秒；
//   快照由呼叫端（useUsSnapStatus／第 2 期 useMobileUsSnapshot 的 retry）強制重抓。
// 本 hook 不自己 retain：頁首 useQuote 已經持有訂閱（重複 retain 只是加計數，但會讓訂閱紀錄多一筆）。

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getCachedContract } from '../../lib/contracts-cache';
import { retainContractQuotes } from '../../lib/quote-ownership';
import { getQuote, getRegisteredSubscription, getStreamStatus, isStreamOwner, subscribeQuoteStore, subscribeStatusStore } from '../../lib/stream';
import type { ContractBase } from '../../lib/types/contract';
import { usCatalogStatus, type UsCatalogStatus } from '../../lib/us/us-contracts';
import { fetchUsSnapshotShared, isUsHistoryUnavailable, usHistoryAvailable, type UsSnapshot } from '../../lib/us/us-history';
import { getUsTickMeta, subscribeUsSessionTicks, type UsTradingSession } from '../../lib/us/us-quotes';
import type { UsClockPhase } from '../../lib/us/us-session-view';
import { useUsMarketClock } from '../../hooks/use-us-market-clock';
import { usSnapshotHasData } from '../../hooks/use-us-snapshot';

/** 掛載或重試後等多久才判斷「收不到行情」「訂閱失敗」 */
export const US_FEED_GRACE_MS = 10_000;
/** 判斷之後每隔多久重看一次訂閱登記（訂閱可能晚一點才完成） */
export const US_FEED_RECHECK_MS = 5_000;

export const US_FEED_TEXT = {
    unsupported: '這個伺服器版本沒有美股歷史行情',
    noData: '未收到美股行情：這個帳號或環境可能沒有美股行情',
    subscribeFailed: '美股即時行情訂閱失敗，目前顯示快照',
} as const;

export type UsSnapStatus = 'loading' | 'ready' | 'empty' | 'unavailable' | 'error';
export type UsFeedStatus = 'connecting' | 'live' | 'snapshot-only' | 'no-data' | 'subscribe-failed' | 'unsupported';

export interface UsFeedInputs {
    catalog: UsCatalogStatus;
    historyAvailable: boolean;
    snapStatus: UsSnapStatus;
    /** 收到過即時成交或一檔 */
    hasLive: boolean;
    /** 已過 US_FEED_GRACE_MS */
    waited: boolean;
    streamLive: boolean;
    /** Tick 或 BidAsk 已登記訂閱 */
    registered: boolean;
    /** 本頁是串流擁有者 */
    owner: boolean;
}

/** 行情狀態（純函式，供測試） */
export function usFeedStatusOf(i: UsFeedInputs): UsFeedStatus {
    if (i.catalog === 'unsupported' || !i.historyAvailable || i.snapStatus === 'unavailable') return 'unsupported';
    if (i.hasLive) return 'live';
    if (i.waited && i.streamLive) {
        if (i.owner && !i.registered) return 'subscribe-failed';
        if (i.registered && (i.snapStatus === 'empty' || i.snapStatus === 'error')) return 'no-data';
    }
    return i.snapStatus === 'ready' ? 'snapshot-only' : 'connecting';
}

/** 非交易時段的徽章；一般盤回 null */
export type UsSessionBadge = '盤前' | '盤後' | '夜盤' | '休市';

const SESSION_BADGE: Partial<Record<UsTradingSession, UsSessionBadge>> = { PreMarket: '盤前', AfterHours: '盤後', Overnight: '夜盤' };
const PHASE_BADGE: Partial<Record<UsClockPhase, UsSessionBadge>> = { pre: '盤前', post: '盤後', overnight: '夜盤', closed: '休市' };

/**
 * 非交易時段徽章：優先看資料的 session（最近一筆即時成交，其次快照），時鐘只當提示。
 * 例外：時鐘是週末收盤（closed）時一律「休市」— 資料的 session 是週五盤後的舊值。
 * 資料沒有 session（Unknown／null）時才用時鐘的時段。
 */
export function usSessionBadgeOf(tickSession: UsTradingSession | null | undefined, snapSession: UsTradingSession | null | undefined, phase: UsClockPhase): UsSessionBadge | null {
    if (phase === 'closed') return '休市';
    const data = [tickSession, snapSession].find(s => s && s !== 'Unknown');
    if (data) return SESSION_BADGE[data] ?? null;
    return PHASE_BADGE[phase] ?? null;
}

/**
 * 第 2 期 useMobileUsSnapshot 合入前的最小快照狀態：以 fetchUsSnapshotShared（15 秒共用，與頁首、一檔同一個請求）取得
 * 快照與狀態。美東時段界線改變或 retry 時強制重抓。contract 未就緒時維持 loading、不發請求。
 */
export function useUsSnapStatus(contract: Pick<ContractBase, 'code' | 'exchange'> | undefined): { row: UsSnapshot | null; status: UsSnapStatus; retry(): void } {
    const code = contract?.code;
    const exchange = contract?.exchange ?? null;
    const key = code ? `${exchange}:${code}` : null;
    const [state, setState] = useState<{ key: string; row: UsSnapshot | null; status: UsSnapStatus } | null>(null);
    const [seq, setSeq] = useState(0);
    const clock = useUsMarketClock();
    const phase = `${clock.date}:${clock.phase}`;
    // 已載入過的商品：之後（時段換了、按重試）不用 15 秒共用快取
    const loaded = useRef<string | null>(null);
    useEffect(() => {
        if (!key || !code) return;
        let cancelled = false;
        const force = loaded.current === key;
        fetchUsSnapshotShared({ code, exchange }, Date.now(), force ? { force: true } : undefined)
            .then(row => {
                if (cancelled) return;
                loaded.current = key;
                const ok = !!row && usSnapshotHasData(row);
                // 重抓回空的：保留已有的快照（背景重抓不清掉畫面）
                setState(prev => (ok ? { key, row, status: 'ready' } : prev?.key === key && prev.status === 'ready' ? prev : { key, row: null, status: 'empty' }));
            })
            .catch(e => {
                if (cancelled) return;
                loaded.current = key;
                setState(prev => {
                    const kept = prev?.key === key ? prev.row : null;
                    if (isUsHistoryUnavailable(e)) return { key, row: kept, status: 'unavailable' };
                    return kept ? { key, row: kept, status: 'ready' } : { key, row: null, status: 'error' };
                });
            });
        return () => { cancelled = true; };
    }, [key, code, exchange, phase, seq]);
    const retry = useCallback(() => setSeq(n => n + 1), []);
    const mine = state?.key === key ? state : null;
    return { row: mine?.row ?? null, status: mine?.status ?? 'loading', retry };
}

function hasLiveData(quoteKey: string): boolean {
    const q = getQuote(quoteKey);
    return !!(getUsTickMeta(quoteKey) || q?.tick || q?.bidask);
}

/** 行情狀態；retry 重新 retain 並重新起算 10 秒（快照由呼叫端重抓） */
export function useUsFeedStatus(quoteKey: string, snapStatus: UsSnapStatus): { status: UsFeedStatus; retry(): void } {
    const hasLive = useSyncExternalStore(
        useCallback((l: () => void) => {
            const offQuote = subscribeQuoteStore(quoteKey, l);
            const offTicks = subscribeUsSessionTicks(quoteKey, l);
            return () => { offQuote(); offTicks(); };
        }, [quoteKey]),
        () => hasLiveData(quoteKey),
    );
    const streamStatus = useSyncExternalStore(subscribeStatusStore, getStreamStatus);
    const [retrySeq, setRetrySeq] = useState(0);
    const [waited, setWaited] = useState(false);
    // 判斷之後定期重看訂閱登記（登記不是 store，沒有通知）
    const [, setRecheck] = useState(0);

    useEffect(() => {
        setWaited(false);
        const timer = setTimeout(() => setWaited(true), US_FEED_GRACE_MS);
        return () => clearTimeout(timer);
    }, [quoteKey, retrySeq]);

    useEffect(() => {
        if (!waited || hasLive) return;
        const timer = setInterval(() => setRecheck(n => n + 1), US_FEED_RECHECK_MS);
        return () => clearInterval(timer);
    }, [waited, hasLive]);

    // 重試：重新 retain（下一次重試或卸載時放掉這一份）
    useEffect(() => {
        if (retrySeq === 0) return;
        const contract = getCachedContract(quoteKey);
        if (!contract) return;
        return retainContractQuotes(contract);
    }, [quoteKey, retrySeq]);

    const streamLive = streamStatus === 'live';
    // 登記與擁有者只在等待期滿後才讀（這兩者沒有通知；等待期內用不到）
    const registered = waited && !hasLive && streamLive
        ? !!(getRegisteredSubscription(quoteKey, 'Tick') || getRegisteredSubscription(quoteKey, 'BidAsk'))
        : true;
    const owner = waited && !hasLive && streamLive ? isStreamOwner() : false;
    const status = usFeedStatusOf({
        catalog: usCatalogStatus(),
        historyAvailable: usHistoryAvailable(),
        snapStatus,
        hasLive,
        waited,
        streamLive,
        registered,
        owner,
    });
    const retry = useCallback(() => setRetrySeq(n => n + 1), []);
    return { status, retry };
}

// src/mobile/lib/esun-link.ts — 玉山連線監看：連線停止、沒有登入正式環境時提醒，並說明怎麼恢復
//
// Docker Desktop 重新啟動後 esun-bridge 不會自己啟動（刻意：啟動就會登入玉山，由使用者決定），啟動後也不會自動登入正式環境。
// - 只讀 /esun/health（與桌面同一個取得方式，bridge 不會因此呼叫券商）：不登入、不切換環境、不送任何委託（S1）。
// - 只在前景、而且這個裝置用過玉山時才檢查（沒有部署玉山的使用者不發請求、不提醒）；平常每分鐘一次，有問題時每 30 秒一次，
//   回到前景、網路恢復、玉山回報串流中斷或恢復、玉山狀態改變時另外檢查。
// - 「已停止」要有證據：/esun/health 回 502／503／504，而且網頁伺服器本身正常（/healthz）。手機沒有網路、整組服務不在、
//   回應逾時都不算，維持原本的結論，不說玉山停了。bridge 停止後 service 仍保留最後一次的 health，所以不能用它判斷。
// - 新的問題（含換成另一個問題）要連續看到兩次（相隔 CONFIRM_MS）才顯示：重新啟動、登入途中的幾秒不提醒。恢復立即消失。
//   使用者按「重新檢查」時一次就下結論；但沒有登入又沒有失敗原因，可能正在登入，仍要看第二次。
// - 環境切換、重新連線、bridge 自動重新登入進行中：維持原本的結論。

import { useSyncExternalStore } from 'react';
import { bridgeBase, esunTradeService, HttpEsunDriver, type EsunBridgeHealth, type EsunEnvironment } from '../../lib/esun';
import { ensureEsunOrderStream, onEsunStreamSignal } from '../../lib/esun/stream';
import { getEsunReconnectState } from './esun-reconnect';
import { getEnvSwitch } from './trading-activity';

/**
 * stopped＝連線程式沒有在執行；locked＝登入熔斷鎖定，而且正式環境沒有登入（仍登入時照常可用，不提醒）；relogin＝在正式環境但沒有登入（或登入失效）；
 * not-production＝目前是模擬環境、沒有登入；simulation＝已登入模擬環境，但這個裝置之前用的是正式環境。
 */
export type EsunLinkIssue = 'stopped' | 'locked' | 'relogin' | 'not-production' | 'simulation';

export interface EsunLinkState {
    issue: EsunLinkIssue | null;
    /** bridge 對登入失敗的說明（原文）；沒有時為 null */
    detail: string | null;
    /** 使用者已收起提醒列（同一個問題不再顯示；問題改變或恢復後重新計算） */
    dismissed: boolean;
    /** 說明面板 */
    helpOpen: boolean;
    checking: boolean;
    /** 最近一次有結論的檢查時間（epoch ms） */
    checkedAt: number;
    /** 使用者按的那次檢查：no-answer＝沒有結論（沒有網路、伺服器沒有回應、切換進行中）；starting＝已啟動，可能正在登入 */
    note: 'no-answer' | 'starting' | null;
    /** 使用者最近一次按「重新檢查」完成的時間（只有這個結果以螢幕報讀宣告） */
    manualAt: number;
}

export const CONFIRM_MS = 4_000;
export const TICK_MS = 30_000;
export const HEALTHY_INTERVAL_MS = 60_000;
/** 回到前景後稍等網路恢復 */
export const RESUME_DELAY_MS = 1_500;
const PROBE_TIMEOUT_MS = 3_000;

/** src/lib/esun/service.ts 收到 bridge 環境時寫入：有這個值＝這個裝置連上過玉山 */
const ESUN_SEEN_KEY = 'esun_trading_environment';
/** 這個裝置要用的玉山環境：看到登入正式、或在這個裝置切換時記住 */
const WANTED_KEY = 'sj-mobile-esun-wanted-env';
/** 這一次「已停止」使用者收起過：重新載入也不再提醒，直到玉山連線再次有回應 */
const STOPPED_DISMISSED_KEY = 'sj-mobile-esun-stopped-dismissed';

const INITIAL: EsunLinkState = { issue: null, detail: null, dismissed: false, helpOpen: false, checking: false, checkedAt: 0, note: null, manualAt: 0 };
let state: EsunLinkState = INITIAL;
const listeners = new Set<() => void>();

function setState(next: Partial<EsunLinkState>): void {
    state = { ...state, ...next };
    listeners.forEach(l => l());
}

export function getEsunLink(): EsunLinkState {
    return state;
}

export function useEsunLink(): EsunLinkState {
    return useSyncExternalStore(
        l => {
            listeners.add(l);
            return () => { listeners.delete(l); };
        },
        getEsunLink,
        getEsunLink,
    );
}

function readKey(key: string): string | null {
    try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); } catch { return null; }
}

function writeKey(key: string, value: string | null): void {
    if (readKey(key) === value) return;
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
    } catch { /* 不能儲存時只是下次會再提醒 */ }
}

/** 使用者在這個裝置選定的環境（esun-env-switch 切換成功、收起「目前是模擬環境」提醒時） */
export function rememberEsunEnv(env: EsunEnvironment): void {
    writeKey(WANTED_KEY, env);
}

function esunUsedHere(): boolean {
    return esunTradeService.getBridgeHealth() !== null || readKey(ESUN_SEEN_KEY) !== null;
}

type Verdict = { issue: EsunLinkIssue | null; detail: string | null };

/** 剛讀到的 health → 結論；undefined＝進行中，維持原本的結論 */
export function classifyEsunHealth(h: EsunBridgeHealth, wanted: string | null = readKey(WANTED_KEY)): Verdict | undefined {
    if (getEnvSwitch() !== null || esunTradeService.getSnapshot().switching) return undefined;
    if (getEsunReconnectState().running || esunTradeService.isReconnecting()) return undefined;
    // 型別沒有列出的欄位（舊版 bridge 沒有）
    const extra = h as { envSwitchInProgress?: unknown; manualReconnectRequired?: unknown };
    if (extra.envSwitchInProgress === true) return undefined;
    const detail = h.loginError || null;
    // bridge 正在自動重新登入（換日等）：等它的結果
    if (h.sessionExpired && extra.manualReconnectRequired === false) return undefined;
    const loggedIn = h.loggedIn !== false && !h.sessionExpired;
    // 鎖定只擋「再登入」：正式環境仍登入時照常可以下單
    if (h.loginLocked && !(loggedIn && h.environment === 'PRODUCTION')) return { issue: 'locked', detail: h.loginLockReason || detail };
    if (h.environment === 'PRODUCTION') return { issue: loggedIn ? null : 'relogin', detail: loggedIn ? null : detail };
    // 沒有正式環境的設定檔：沒有可以恢復的目標，不提醒
    if (!esunTradeService.isEnvironmentAvailable('PRODUCTION')) return { issue: null, detail: null };
    if (!loggedIn) return { issue: 'not-production', detail };
    return { issue: wanted === 'PRODUCTION' ? 'simulation' : null, detail: null };
}

/** 讀不到 health 時的原因：確定是 bridge 沒有在執行才回 stopped；其他（沒有網路、整組服務不在、逾時）回 undefined */
async function whyUnreachable(): Promise<Verdict | undefined> {
    try {
        await new HttpEsunDriver(bridgeBase()).health(PROBE_TIMEOUT_MS);
        return undefined; // 剛恢復：下一次檢查讀到完整狀態
    } catch (err) {
        const status = (err as { status?: unknown } | null)?.status;
        if (status !== 502 && status !== 503 && status !== 504) return undefined;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
    try {
        const res = await fetch('/healthz', { cache: 'no-store', signal: abort.signal });
        return res.ok ? { issue: 'stopped', detail: null } : undefined;
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

let busy: Promise<void> | null = null;
/** 自己的檢查進行中（service 在讀到 health 時會同步發通知，那時 busy 可能還沒指定） */
let reading = false;
let lastRunAt = 0;
let candidate: { issue: EsunLinkIssue; at: number } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;

function later(ms: number): void {
    if (!started) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
        timer = null;
        if (!foreground()) return;
        void checkEsunLink();
    }, ms);
}

function publish(v: Verdict): void {
    const from = state.issue;
    if (v.issue !== 'stopped') writeKey(STOPPED_DISMISSED_KEY, null);
    if (v.issue !== from) setState({ ...v, dismissed: v.issue === 'stopped' && readKey(STOPPED_DISMISSED_KEY) !== null, checkedAt: Date.now(), note: null });
    else setState({ detail: v.detail, checkedAt: Date.now(), note: null });
    // 開啟網頁時 bridge 還沒啟動：帳戶載入的背景重試有次數上限，這裡連上後確保回報串流已開（冪等）
    if (from === 'stopped' && v.issue !== 'stopped') ensureEsunOrderStream();
}

function conclude(v: Verdict | undefined, manual: boolean): void {
    if (!v) {
        if (manual) setState({ note: 'no-answer' });
        return;
    }
    const maybeLoggingIn = (v.issue === 'not-production' || v.issue === 'relogin') && v.detail === null;
    if (v.issue === null || v.issue === state.issue || (manual && !maybeLoggingIn)) {
        candidate = null;
        publish(v);
        return;
    }
    // 新的問題：連續看到兩次才顯示
    const now = Date.now();
    const seen = candidate?.issue === v.issue ? now - candidate.at : -1;
    if (seen >= CONFIRM_MS) {
        candidate = null;
        publish(v);
        return;
    }
    if (manual) setState({ note: 'starting' });
    if (seen < 0) candidate = { issue: v.issue, at: now };
    later(CONFIRM_MS);
}

/** 讀一次玉山狀態並更新結論；同時只有一個。manual：使用者按「重新檢查」，一次就下結論 */
export function checkEsunLink(manual = false): Promise<void> {
    if (busy) {
        if (!manual || state.checking) return busy;
        setState({ checking: true }); // 背景檢查進行中：按鈕立即反應，等它結束再查一次
        return busy.then(() => { setState({ checking: false }); return checkEsunLink(true); });
    }
    lastRunAt = Date.now();
    if (manual) setState({ checking: true });
    reading = true;
    busy = (async () => {
        try {
            const health = await esunTradeService.refreshHealth(PROBE_TIMEOUT_MS).catch(() => null);
            if (health?.environment === 'PRODUCTION' && health.loggedIn && !health.sessionExpired) rememberEsunEnv('PRODUCTION');
            // 沒連上過玉山的裝置（帳戶頁仍會讀一次 health）：讀不到只代表沒有部署，不再追問、不提醒
            const verdict = health ? classifyEsunHealth(health) : esunUsedHere() ? await whyUnreachable() : undefined;
            conclude(verdict, manual);
        } finally {
            busy = null;
            reading = false;
            if (manual) setState({ checking: false, manualAt: Date.now() });
        }
    })();
    return busy;
}

export function dismissEsunLink(): void {
    if (state.issue === 'simulation') {
        // 使用者就是要用模擬環境：之後不再提醒
        rememberEsunEnv('SIMULATION');
        setState({ issue: null, detail: null, dismissed: false });
        return;
    }
    if (state.issue === 'stopped') writeKey(STOPPED_DISMISSED_KEY, '1');
    setState({ dismissed: true });
}

export function openEsunLinkHelp(): void {
    setState({ helpOpen: true });
}

export function closeEsunLinkHelp(): void {
    setState({ helpOpen: false });
}

function foreground(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** 殼層掛載時啟動；回傳停止函式 */
export function startEsunLink(): () => void {
    if (started) return () => undefined;
    started = true;
    const soon = (ms: number) => { if (esunUsedHere()) later(ms); };
    // 自己的檢查也會讓 service 發出通知：只理會別處造成的改變
    const onService = () => { if (!reading) soon(300); };
    const onVisible = () => { if (foreground()) soon(RESUME_DELAY_MS); };
    const onOnline = () => soon(RESUME_DELAY_MS);
    const interval = setInterval(() => {
        if (!foreground() || !esunUsedHere()) return;
        if (state.issue !== null || Date.now() - lastRunAt >= HEALTHY_INTERVAL_MS) void checkEsunLink();
    }, TICK_MS);
    const stops = [esunTradeService.subscribe(onService), onEsunStreamSignal(() => soon(300))];
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
    soon(RESUME_DELAY_MS);
    return () => {
        started = false;
        clearInterval(interval);
        if (timer) clearTimeout(timer);
        timer = null;
        stops.forEach(stop => stop());
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
        if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
    };
}

/** 測試用 */
export function resetEsunLinkForTest(next: Partial<EsunLinkState> = {}): void {
    candidate = null;
    lastRunAt = 0;
    busy = null;
    reading = false;
    state = { ...INITIAL, ...next };
    listeners.forEach(l => l());
}

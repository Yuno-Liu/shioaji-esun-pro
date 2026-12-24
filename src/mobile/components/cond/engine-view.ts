// src/mobile/components/cond/engine-view.ts — 條件單伺服器的狀態 → 畫面上的說明，以及目前能不能建立（純函式）
//
// 連不到時 dataAt 之前的內容都不是現況：只回「目前狀態未知」，不再根據舊的 status 判斷其他狀態。

import { condFailureText } from '../../../cond/client/api';
import type { CondSnapshot } from '../../../cond/client/store';
import {
    API_ERRORS, CLOCK_SKEW_MS, FIRST_BATCH_SCOPE, WARNINGS, type AccountView, type BrowserDigest, type EngineStatus, type Plan, type PositionKey,
} from '../../../cond/core/model';
import type { ContractInfo } from '../../../lib/types/contract';
import { fmtInt } from '../../lib/num-format';
import { taipeiClock } from '../../lib/taipei-clock';
import { reasonText, whenText } from './cond-text';

export interface EngineNote {
    key: string;
    tone: 'info' | 'warn' | 'danger';
    title: string;
    body?: string;
}

/** 不是現況（連不到、被拒絕、太久沒更新、剛回前景） */
export const isUnknown = (s: CondSnapshot): boolean => s.stale || s.status === null;
/** 正在判斷條件；false 時不可顯示成監看中 */
export const engineReady = (st: EngineStatus | null): boolean => !!st && st.ready && st.env !== null && !st.safeMode;
const failed = (s: CondSnapshot): boolean => s.connection === 'unreachable' || s.connection === 'rejected';

export const SHADOW_TITLE = '測試中：只記錄，不會送單';
export const NOT_READY_TITLE = '尚未就緒，沒有在監看';

/** 頂部狀態列的一句話 */
export function engineHeadline(s: CondSnapshot): { text: string; tone: 'ok' | 'warn' | 'danger' } {
    if (failed(s)) return { text: '目前狀態未知', tone: 'danger' };
    if (isUnknown(s)) return { text: s.dataAt === null ? '讀取中…' : '更新中…', tone: 'warn' };
    const st = s.status!;
    if (st.safeMode) return { text: '狀態異常，已停止送單', tone: 'danger' };
    if (!engineReady(st)) return { text: NOT_READY_TITLE, tone: 'warn' };
    if (st.pausedAll.on) return { text: '全部暫停中', tone: 'warn' };
    if (st.send === 'off') return { text: '測試中，不會送單', tone: 'warn' };
    return { text: '監看中', tone: 'ok' };
}

/** 環境標籤；不是現況時不宣稱環境 */
export function envLabel(s: CondSnapshot): string {
    if (isUnknown(s) || !s.status!.env) return '環境未知';
    return s.status!.env === 'simulation' ? '模擬環境' : '正式環境';
}


export function engineNotes(s: CondSnapshot, now: number): EngineNote[] {
    const at = s.dataAt ? `下面是 ${taipeiClock(s.dataAt)} 讀到的內容，不是現在的狀態。` : undefined;
    if (failed(s) && s.failure) return [{ key: 'unreachable', tone: 'danger', title: condFailureText(s.failure), body: at }];
    if (!s.status) return [];
    if (s.stale) return [{ key: 'stale', tone: 'warn', title: '正在更新', body: at }];
    const st = s.status;
    const out: EngineNote[] = [];
    if (st.send === 'off') out.push({ key: 'shadow', tone: 'warn', title: SHADOW_TITLE, body: '條件成立時只會留下紀錄，方便核對，股票不會真的買賣，也沒有停損保護。' });
    if (st.safeMode) out.push({ key: 'safeMode', tone: 'danger', title: '狀態異常，已停止送單', body: `${reasonText('safeMode')}。只能查看，條件單目前沒有保護作用。引擎已送出的委託可能還有效或已成交，手動下單前請先到券商查今天的委託與成交。恢復方法：確認電腦磁碟還有空間，再到電腦的專案資料夾執行 docker compose restart cond-engine。還是這樣時不要刪除紀錄檔，請看 docs/fork/conditional-orders.md 的「安全模式怎麼恢復」。` });
    else if (!engineReady(st)) out.push({ key: 'notReady', tone: 'warn', title: NOT_READY_TITLE, body: '伺服器剛啟動或正在重新連線，條件成立也不會動作；就緒後會自動開始。' });
    if (!st.webReachable) out.push({ key: 'web', tone: 'danger', title: reasonText('webUnreachable') });
    if (st.pausedAll.on) out.push({ key: 'pausedAll', tone: 'warn', title: '全部暫停中，條件成立也不會送單', body: [st.pausedAll.reason ? reasonText(st.pausedAll.reason) : '', st.pausedAll.at ? `從 ${whenText(st.pausedAll.at, now)} 開始` : ''].filter(Boolean).join('；') || undefined });
    if (st.entryStopped.on) out.push({ key: 'entryStopped', tone: 'warn', title: '連續被拒絕，已停止進場；停損停利仍會送出', body: '確認原因後按「恢復全部」才會再進場。' });
    if (st.env !== null && st.env !== FIRST_BATCH_SCOPE.env) out.push({ key: 'env', tone: 'danger', title: API_ERRORS.PRODUCTION_DISABLED.text });
    const gaps = st.feed?.filter(f => f.gap && f.gap.to === null) ?? [];
    if (gaps.length > 0) {
        const codes = [...new Set(gaps.map(f => f.contract.code))].join('、');
        out.push({ key: 'feed', tone: 'warn', title: '行情中斷，暫停判斷', body: `${codes}，從 ${whenText(Math.min(...gaps.map(f => f.gap!.from)), now)} 開始。` });
    }
    if (st.clockSkewMs !== null && Math.abs(st.clockSkewMs) > CLOCK_SKEW_MS) out.push({ key: 'clock', tone: 'warn', title: reasonText('clockBad'), body: '指定時間的條件先停住。' });
    if (!st.exposure.writable) out.push({ key: 'exposure', tone: 'danger', title: API_ERRORS.EXPOSURE_BLOCKED.text });
    else if (st.exposure.serverNames) out.push({ key: 'shared', tone: 'info', title: '連得到這個網站的裝置都能操作條件單', body: '請確認私人網路裡只有你信任的裝置，或替網站設定密碼。' });
    return out;
}

/** 安全模式或停止送單時可能沒有保護的部位 */
export const unprotectedText = (p: PositionKey): string => `${p.code} ${p.exitSide === 'Sell' ? '持股' : '空單'}`;

/** 可以用條件單的帳戶：永豐、證券、模擬 */
export const usableAccounts = (st: EngineStatus | null): AccountView[] =>
    (st?.accounts ?? []).filter(a => a.usable && a.env === FIRST_BATCH_SCOPE.env && a.account.broker === FIRST_BATCH_SCOPE.broker && a.account.kind === 'S');

const digits = (mask: string) => mask.replace(/\D/g, '').slice(-3);
export const accountText = (a: Pick<AccountView, 'account'>): string => `永豐模擬 ···${digits(a.account.mask)}`;

/** 回報了同一部位停損停利的瀏覽器（衝突時讓使用者確認是哪一個） */
export function conflictBrowsers(st: EngineStatus | null, p: Plan): BrowserDigest[] {
    return (st?.browsers ?? []).filter(b => b.exits?.some(e => e.env === p.env && e.accountKey === p.account.key
        && (e.code === null || e.code === p.contract.code || e.code === p.contract.targetCode) && (e.side === null || e.side === p.action.side)
        && (e.cond === null || e.cond === p.action.cond)));
}

/** 現在不能建立的原因；可以時回 null */
export function createProblem(s: CondSnapshot, editing = false): string | null {
    if (failed(s) && s.failure) return condFailureText(s.failure);
    if (isUnknown(s)) return '正在讀取條件單伺服器的狀態，請稍候';
    const st = s.status!;
    if (st.safeMode) return API_ERRORS.SAFE_MODE.text;
    if (!st.exposure.writable) return API_ERRORS.EXPOSURE_BLOCKED.text;
    if (st.env === null) return '還讀不到目前是模擬還是正式環境，請稍候再試';
    if (st.env !== FIRST_BATCH_SCOPE.env) return '目前是正式環境。條件單第一批只能在永豐模擬環境使用';
    if (usableAccounts(st).length === 0) return '找不到可以使用的永豐模擬證券帳戶。條件單第一批只支援永豐模擬帳戶，玉山和正式帳戶還沒開放';
    if (!editing && st.usage && st.limits && st.usage.activePlans >= st.limits.activePlans) return `啟用中的條件已到上限（${fmtInt(st.limits.activePlans)} 個），請先取消不需要的`;
    return null;
}

/** 這個商品不能設條件單的原因；可以時回 null */
export function productProblem(c: Pick<ContractInfo, 'security_type' | 'exchange' | 'region' | 'combo'>): string | null {
    if (c.region === 'US' || c.combo || c.security_type !== FIRST_BATCH_SCOPE.securityType) return '條件單第一批只支援上市、上櫃股票與 ETF 的整張買賣，這個商品還沒開放';
    if (c.exchange !== 'TSE' && c.exchange !== 'OTC') return '條件單第一批只支援上市、上櫃股票，這個商品還沒開放';
    return null;
}

export const warningText = (code: string): string =>
    (WARNINGS as Record<string, string | undefined>)[code] ?? `這個頁面還不認得的提醒（${code}），請重新整理頁面再確認`;

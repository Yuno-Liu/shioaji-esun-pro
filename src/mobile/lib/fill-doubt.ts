// src/mobile/lib/fill-doubt.ts — 選定的證券帳戶可不可能漏掉成交（交割款不足提醒用）
//
// 交易狀態的待對帳原因是全部帳戶共用的，一個券商出問題不能蓋掉另一個券商確定的「交割款不足」：
// - 確定屬於別的帳戶才排除：玉山開頭的訊息（src/lib/esun/dispatch.ts）、期貨帳戶的讀取失敗、positionIssues 有寫帳戶的、
//   以及這個帳戶自己的持倉已經讀到（positionStatusByAccount）時的持倉讀取失敗。
// - 其他一律算「可能漏掉」。例如「S 委託查詢失敗」兩個券商寫的一樣，分不出是誰。
// - 分不出時，按「更新交割款」只重讀這個帳戶的委託（完整讀取，不寫回交易狀態）。讀到了，開始讀之前就有的原因
//   對這個帳戶都已解決（同 lib 完整讀取委託的規則）；之後原因有任何變動或重新連線過就作廢，回到「無法判斷」。
// - 說明一定寫出要按哪裡。只讀不寫，沒有任何送單、改單或刪單。

import { isEsunAccount } from '../../lib/esun';
import { accountMatches } from '../../lib/flash-account';
import { fetchTrades } from '../../lib/shioaji';
import { streamConnectionEpoch } from '../../lib/stream';
import { getTradingState, type TradingState } from '../../lib/trading-state';
import type { Account } from '../../lib/types/portfolio';
import { accountKeyOf } from './account-format';

type Doubted = Pick<TradingState, 'queries' | 'positionIssues' | 'positionStatusByAccount'>;

/** 玉山的訊息：開頭一段，後面可能再接一段說明。沒列到的說明當成分不出 */
const ESUN_HEAD = /^(玉山|bridge 已依)/;
const ESUN_TAIL = /^(重新連線後請確認|請(稍後)?按更新確認(委託|持倉)?|請手動對帳|持倉稍後自動重新查詢，未解除時請按更新|持倉可能不完整，請按更新確認|以 bridge 委託快取重建中，必要時請手動對帳)$/;
const READ_FAILED = /^([SF]) .*，保留上次資料$/;

/** 這個範圍有沒有可能牽涉選定帳戶的待對帳原因（成本估算和有沒有成交無關） */
function involves(trading: Doubted, scope: 'orders' | 'positions', account: Account): boolean {
    const q = trading.queries?.[scope];
    if (!q?.reasons?.some(r => r !== 'cost-estimate')) return false;
    let text = q.error ?? '';
    if (!text) return true;
    if (scope === 'positions') {
        const issues = trading.positionIssues ?? [];
        if (issues.some(i => i.reason !== 'cost-estimate' && (!i.account || accountMatches(i.account, account)))) return true;
        for (const i of issues) text = text.split(`${i.code}：${i.message}`).join('');
    }
    let esun = false;
    for (const part of text.split('；').filter(Boolean)) {
        if (!isEsunAccount(account) && (ESUN_HEAD.test(part) || (esun && ESUN_TAIL.test(part)))) { esun = true; continue; }
        esun = false;
        const type = READ_FAILED.exec(part)?.[1];
        if (type === 'F') continue;
        if (type === 'S' && scope === 'positions' && trading.positionStatusByAccount?.[accountKeyOf(account)] === 'ready') continue;
        return true;
    }
    return false;
}

// ---- 只重讀這個帳戶的委託 ----

export interface OwnOrdersRead {
    key: string;
    /** 開始讀的時間（ms） */
    at: number;
    epoch: number;
    /** 開始讀的時候的狀態物件：之後有任何原因增減就會換成新的物件 */
    orders: unknown;
    positions: unknown;
    state: 'loading' | 'ok' | 'error';
}
let own: OwnOrdersRead | null = null;
const listeners = new Set<() => void>();
function setOwn(next: OwnOrdersRead | null) {
    own = next;
    listeners.forEach(l => l());
}
export const getOwnOrdersRead = () => own;
export function subscribeOwnOrdersRead(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
export const resetOwnOrdersReadForTest = () => setOwn(null);

/** 只在使用者按「更新交割款」、而且 fillDoubt 說需要時呼叫 */
export function rereadOwnOrders(account: Account): void {
    const { queries } = getTradingState();
    const record: OwnOrdersRead = { key: accountKeyOf(account), at: Date.now(), epoch: streamConnectionEpoch(), orders: queries?.orders, positions: queries?.positions, state: 'loading' };
    setOwn(record);
    const done = (state: 'ok' | 'error') => { if (own === record) setOwn({ ...record, state }); };
    fetchTrades('S', account, { refresh: true }).then(rows => done(Array.isArray(rows) ? 'ok' : 'error'), () => done('error'));
}

export interface FillDoubt {
    /** 可能漏掉成交的原因與要按哪裡；沒有疑慮為 null */
    text: string | null;
    /** 按「更新交割款」時要一併重讀這個帳戶的委託 */
    reread: boolean;
    /** 疑慮是靠重讀這個帳戶的委託解除的：開始讀的時間，交割款要在這之後查才算數 */
    since: number | null;
}

/** live：這個帳戶的回報串流是否連線中（永豐與玉山各有一條） */
export function fillDoubt(trading: Doubted, account: Account | null, read: OwnOrdersRead | null, live: boolean): FillDoubt {
    const q = trading.queries?.orders;
    const ordersRead = typeof q?.updatedAt === 'number';
    if (!account || (ordersRead && !involves(trading, 'orders', account) && !involves(trading, 'positions', account))) return { text: null, reread: false, since: null };
    const say = (text: string, reread = false): FillDoubt => ({ text, reread, since: null });
    const what = ordersRead ? '可能有還沒讀到的成交' : '委託還沒讀到';
    const reasons = q?.reasons ?? [];
    const esun = isEsunAccount(account);
    // 永豐沒訂閱到回報：之後的成交收不到，重讀委託也不夠；委託頁的「更新」會重新訂閱。玉山的回報走自己的串流，不受影響。
    // 委託頁的更新只解除委託的原因；只剩持倉有時要到持倉頁更新（同樣會重新訂閱）。單獨更新持倉也可能訂閱失敗，
    // 所以不能當成已經訂閱到了而改走重讀
    if (!esun && reasons.includes('not-subscribed')) return say(`${what}，因為回報沒有訂閱成功，請到委託頁按「更新」`);
    if (!esun && trading.queries?.positions?.reasons?.includes('not-subscribed')) return say(`${what}，因為回報沒有訂閱成功，請到持倉頁按右上角的更新鈕`);
    // 第一次讀取還沒做完（做完但沒讀好會留下這幾種原因）
    if (!ordersRead && !reasons.some(r => r === 'query-failed' || r === 'snapshot-boundary' || r === 'not-subscribed')) return say(`${what}，請到委託頁按「更新」`);
    if (!live) {
        return say(esun
            ? `${what}，因為玉山回報沒有連線。請到本頁「連線」按「重新檢查玉山」，連上後再按「更新交割款」`
            : `${what}，因為永豐的連線中斷。會自動重新連線，連上後請按「更新交割款」`);
    }
    const mine = read && read.key === accountKeyOf(account) && read.orders === q && read.positions === trading.queries?.positions
        && read.epoch === streamConnectionEpoch() ? read : null;
    if (mine?.state === 'ok') return { text: null, reread: false, since: mine.at };
    if (mine?.state === 'loading') return say(`${what}，正在重讀這個帳戶的委託`);
    if (mine) {
        return say(`${what}，剛才重讀這個帳戶的委託失敗，請稍後再按「更新交割款」${esun ? '；玉山登入過期時請先到本頁「連線」按「重新連線玉山」' : ''}`, true);
    }
    return say(`${what}，請按「更新交割款」重讀這個帳戶的委託`, true);
}

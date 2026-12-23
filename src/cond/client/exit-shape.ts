// src/cond/client/exit-shape.ts — fork：把瀏覽器的觸價單、括號單換成「會平掉哪個部位」（BrowserExit）。
//
// exit-guard（建立前擋下）與 exit-digest（上報摘要）共用同一套判斷，兩邊才不會一邊漏掉。只匯入型別。

import type { BracketPlan } from '../../lib/bracket-core';
import type { NewTrigger, TriggerOrder } from '../../lib/trigger-engine';
import type { BrowserExit, CreditCond, Env, PositionKey } from '../core/model';
import { condAccountKey, condBrokerOf, type CondAccount } from './account-key';

/**
 * 執行券商的環境。觸價單的 env 是「API 位址|永豐伺服器的模式」；玉山帳戶的環境看 broker_id 的 -SIM 後綴。
 * 未知回 null。
 */
export function exitEnvOf(env: string | undefined, account: CondAccount): Env | null {
    if (condBrokerOf(account.broker_id) === 'esun') return /-SIM$/i.test(account.broker_id.trim()) ? 'simulation' : 'production';
    if (env?.endsWith('|simulation')) return 'simulation';
    if (env?.endsWith('|production')) return 'production';
    return null;
}

const creditOf = (cond: string | undefined): CreditCond | null => {
    const c = cond ?? 'Cash';
    return c === 'Cash' || c === 'MarginTrading' || c === 'ShortSelling' ? c : null;
};

/**
 * 進場的觸價單（role: 'entry'）通常不是平倉，但下列情況送出的單會減少既有部位，仍算：
 * - 股票賣出現股或融資（不是當沖先賣、不是融券賣出）：賣的就是庫存。
 * - 期貨選擇權：倉別不是「新倉」時由券商自動沖銷，無法判斷。
 */
function mayReduce(t: NewTrigger | TriggerOrder): boolean {
    if (t.role !== 'entry') return true;
    if (t.account?.account_type === 'F') return t.octype !== 'New';
    return t.action === 'Sell' && !t.daytradeShort && t.orderCond !== 'ShortSelling';
}

/** 不會平倉（到價警示、新倉）或缺少帳戶資訊（不會執行）時回 null */
export function triggerExit(t: NewTrigger | TriggerOrder, id = 'id' in t ? t.id : ''): BrowserExit | null {
    if (t.kind === 'alert' || !t.account) return null;
    const env = exitEnvOf(t.env, t.account);
    if (!env) return null;
    const accountKey = condAccountKey(t.account);
    const code = t.orderCode || t.code;
    if (t.time?.kind === 'flatten') {
        return { id, source: 'flatten', env, accountKey, code: t.time.scope === 'account' ? null : code, side: null, lot: null, cond: null };
    }
    if (!mayReduce(t)) return null;
    const futures = t.account.account_type === 'F';
    return {
        id, source: t.pending ? 'pending' : t.bracketId ? 'bracket' : 'trigger', env, accountKey, code, side: t.action,
        lot: futures ? 'Contract' : t.orderLot === 'IntradayOdd' ? 'IntradayOdd' : 'Common',
        cond: futures ? null : creditOf(t.orderCond),
    };
}

/** 括號單的出場：方向與進場相反，股票固定現股 */
export function bracketExit(p: BracketPlan): BrowserExit | null {
    const env = exitEnvOf(p.env, p.account);
    if (!env) return null;
    const futures = p.market === 'futures';
    return {
        id: p.id, source: 'bracket', env, accountKey: condAccountKey(p.account), code: p.orderCode,
        side: p.action === 'Buy' ? 'Sell' : 'Buy',
        lot: futures ? 'Contract' : p.orderLot === 'IntradayOdd' ? 'IntradayOdd' : 'Common',
        cond: futures ? null : 'Cash',
    };
}

/**
 * 確定是同一部位：環境、帳戶、商品、方向、信用別都相同（期權沒有信用別）。無法確定時回 false，由引擎依摘要處理。
 * 收盤前平倉（此商品）會平掉這個商品的全部部位，所以不比方向與信用別；整個帳戶的（code 為 null）不算單一部位。
 */
export function samePosition(e: BrowserExit, p: PositionKey): boolean {
    if (e.env !== p.env || e.accountKey !== p.accountKey || e.code !== p.code) return false;
    if (e.source === 'flatten') return true;
    return e.side === p.exitSide && (e.lot === 'Contract' || e.cond === p.cond);
}

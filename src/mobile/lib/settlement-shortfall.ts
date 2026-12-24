// src/mobile/lib/settlement-shortfall.ts — 交割款不足提醒（純函式）
//
// 逐日累計：餘額 + T+1 淨額、再 + T+2 淨額，任一天小於 0 就是不夠。只看合計會漏掉「T+1 應付、T+2 才應收」。
// - 日期比照 lib/position-value 的 pendingSettlementAmount：交割日晚於餘額那天的列才算未入扣帳。
// - 交割日就是餘額那天的列（多半是 T+0）查不出來扣款了沒有，所以「已入扣」「還沒入扣」兩種都算：
//   兩種都不夠＝不足；只有一種不夠＝可能不足；兩種都夠才說足夠。
// - 資料缺、過期、跨日、有成交後還沒更新：不下結論，只說原因（不可誤報足夠，也不可誤報不足）。
// - 交割款可信而且沒有應付款時，餘額是多少都不影響，直接回 none。

import type { Settlement } from '../../lib/shioaji';
import { taipeiToday } from '../../lib/option-expiry';

export interface ShortfallInput {
    rows: readonly Settlement[] | null;
    /** 交割款的資料時間（玉山可能是快取：用最早的可能時間） */
    settledAt: number | null;
    /** 交割戶餘額；未取得、查詢失敗、模擬環境為 null */
    cash: number | null;
    /** 餘額的資料時間 */
    balanceAt: number | null;
    /** 餘額不能採信的原因；沒有為 null */
    balanceDoubt: string | null;
    /** 交割款不能採信的原因（例如取得之後又有成交）；沒有為 null */
    settleDoubt: string | null;
    now: number;
}

export type ShortfallResult =
    | { status: 'unknown'; reasons: string[] }
    /** 沒有未付的交割款 */
    | { status: 'none' }
    | { status: 'ok'; date: string }
    /** date：第一個不夠的交割日；amount：到最後一個交割日為止最多差多少（正數） */
    | { status: 'short' | 'maybe'; date: string; amount: number };

const dayOf = (raw: unknown): string | null => /^\d{4}-\d{2}-\d{2}/.exec(String(raw ?? ''))?.[0] ?? null;

/** 逐日累計，回傳第一個小於 0 的日期與最大缺口；都夠回 null */
function lowest(start: number, rows: readonly { date: string; amount: number }[]): { date: string; amount: number } | null {
    let balance = start;
    let first: string | null = null;
    let worst = 0;
    for (const r of rows) {
        balance += r.amount;
        if (balance >= 0) continue;
        first ??= r.date;
        worst = Math.min(worst, balance);
    }
    return first === null ? null : { date: first, amount: -worst };
}

export function settlementShortfall(input: ShortfallInput): ShortfallResult {
    const { rows, settledAt, cash, balanceAt, balanceDoubt, settleDoubt, now } = input;
    const today = taipeiToday(now);
    const reasons: string[] = [];
    if (rows === null || settledAt === null) reasons.push('交割款尚未取得');
    else if (taipeiToday(settledAt) !== today) reasons.push('交割款不是今天的資料');
    else if (![1, 2].every(t => rows.some(r => r.T === t))) reasons.push('T+1 或 T+2 的交割款沒有資料');
    else if (rows.some(r => dayOf(r.date) === null || !Number.isFinite(r.amount))) reasons.push('交割款資料無法辨識');
    else if (settleDoubt) reasons.push(settleDoubt);
    if (reasons.length === 0 && !rows!.some(r => r.amount < 0 && dayOf(r.date)! >= today)) return { status: 'none' };
    if (balanceDoubt) reasons.unshift(balanceDoubt);
    else if (cash === null || !Number.isFinite(cash) || balanceAt === null) reasons.unshift('交割戶餘額尚未取得');
    else if (taipeiToday(balanceAt) !== today) reasons.unshift('交割戶餘額不是今天的資料');
    if (reasons.length > 0) return { status: 'unknown', reasons };

    const dated = rows!.map(r => ({ date: dayOf(r.date)!, amount: r.amount })).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const later = dated.filter(r => r.date > today);
    const open = dated.filter(r => r.date >= today);
    const deducted = lowest(cash!, later);
    const notYet = lowest(cash!, open);
    if (deducted && notYet) return { status: 'short', ...deducted };
    const one = deducted ?? notYet;
    if (one) return { status: 'maybe', ...one };
    return { status: 'ok', date: dated[dated.length - 1]!.date };
}

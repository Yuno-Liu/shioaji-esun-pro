// src/mobile/lib/ticket-futures.ts — 下單面板的期權資訊：到期日與剩餘天數、下單帳戶的可用保證金
//
// 每口所需的原始保證金沒有可靠的資料來源（合約與券商帳務都沒有逐商品的數字），不顯示也不估算。

import { useEffect } from 'react';
import { ensureContract, useContract } from '../../lib/contracts-cache';
import { accountMatches } from '../../lib/flash-account';
import { daysBetween, daysLeftLabel, taipeiToday } from '../../lib/option-expiry';
import type { TradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { Account } from '../../lib/types/portfolio';
import { formatTaipeiDateTime, formatTwd } from './account-format';
import { marginLooksBlank } from './account-funds';

/** 「2027/01/20・剩 27 天」；沒有日期，或近月代碼對到已過期的月份（換月還沒更新）回 null */
export function expiryText(contract: Pick<ContractInfo, 'code' | 'target_code' | 'last_trading_date' | 'delivery_date'>, now = Date.now()): string | null {
    const day = [contract.last_trading_date, contract.delivery_date].map(d => d?.replaceAll('/', '-')).find(d => d && /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!day) return null;
    const left = daysBetween(taipeiToday(now), day);
    if (left < 0 && contract.target_code && contract.target_code !== contract.code) return null;
    return `${day.replaceAll('-', '/')}・${left < 0 ? '已到期' : daysLeftLabel(left)}`;
}

/** 近月、次月這類代碼看實際月份的日期（與 lib/futures-title 相同；多半已在快取） */
export function useExpiryText(contract: ContractInfo, enabled: boolean): string | null {
    const target = enabled && contract.target_code && contract.target_code !== contract.code ? contract.target_code : null;
    const actual = useContract(target);
    useEffect(() => {
        if (target && !actual) ensureContract(target).catch(() => undefined);
    }, [target, actual]);
    if (!enabled) return null;
    return expiryText(target ? { ...contract, ...(actual ? { last_trading_date: actual.last_trading_date, delivery_date: actual.delivery_date } : {}) } : contract);
}

export interface AvailableMargin {
    /** 已格式化的金額；沒有可用的數字時 null */
    value: string | null;
    note: string;
}

/** 下單帳戶的可用保證金（沿用帳戶頁已讀到的，不另外查詢）與它的時間 */
export function availableMargin(state: Pick<TradingState, 'funds' | 'queries'>, account: Account | undefined, simulation: boolean | undefined): AvailableMargin {
    const funds = account && state.funds?.find(f => accountMatches(f.account, account));
    const margin = funds?.margin;
    if (simulation === true && marginLooksBlank(margin)) return { value: null, note: '模擬環境沒有保證金資料' };
    if (!margin || !funds?.updatedAt || !Number.isFinite(margin.available_margin)) return { value: null, note: '還沒取得保證金' };
    const at = `${formatTaipeiDateTime(new Date(funds.updatedAt).toISOString()).slice(5, 16).replace('-', '/')} 的資料`;
    const doubtful = !!funds.error || !!state.queries.account?.needsReconcile;
    return { value: formatTwd(margin.available_margin), note: doubtful ? `${at}，之後沒有更新成功` : at };
}

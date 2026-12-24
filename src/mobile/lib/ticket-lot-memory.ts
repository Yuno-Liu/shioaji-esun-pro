// src/mobile/lib/ticket-lot-memory.ts — 記住每檔股票上次委託用的是整股還是零股（只存本機）
//
// 只記「上次用零股」的代碼，最新在前、最多 LOT_MEMORY_MAX 檔；沒有記錄就是整股。不存數量、價格與帳戶。
// 不用桌面的 src/lib/order-lot-preference：它在切換單位時就寫入、沒有上限，而且同一個瀏覽器會和桌面版互相影響。

import type { ContractInfo } from '../../lib/types/contract';
import type { TicketRequest } from './mobile-store';

export const LOT_MEMORY_KEY = 'sj-mobile-odd-lot-codes';
export const LOT_MEMORY_MAX = 50;

function load(): string[] {
    try {
        const list: unknown = JSON.parse(localStorage.getItem(LOT_MEMORY_KEY) ?? '[]');
        return Array.isArray(list) ? list.filter((c): c is string => typeof c === 'string').slice(0, LOT_MEMORY_MAX) : [];
    } catch {
        return [];
    }
}

/** 委託送出後記下這檔用的單位 */
export function rememberTicketLot(contract: Pick<ContractInfo, 'code' | 'security_type'>, odd: boolean): void {
    if (contract.security_type !== 'STK') return;
    const list = load();
    const rest = list.filter(c => c !== contract.code);
    if (!odd && rest.length === list.length) return;
    try {
        localStorage.setItem(LOT_MEMORY_KEY, JSON.stringify((odd ? [contract.code, ...rest] : rest).slice(0, LOT_MEMORY_MAX)));
    } catch {
        // 存不進去：下次照舊從整股開始
    }
}

/**
 * 開面板時要不要帶入零股。只用在「沒有指定內容」的開啟：帶了單位、信用、當沖、價格或數量的（五檔、圖表、加碼、再下一筆）、
 * 賣出，都照原本的內容開。帶價格的不用，是因為整股的價格不能帶進零股限價（#204）。
 */
export function opensInOddLot(ticket: TicketRequest, contract: Pick<ContractInfo, 'code' | 'security_type'>): boolean {
    if (contract.security_type !== 'STK' || ticket.action === 'Sell' || ticket.source === 'position') return false;
    if (ticket.lot || ticket.cond || ticket.daytradeShort || ticket.price !== null) return false;
    // 再下一筆的整股不帶單位也不帶價格，只帶數量：換成零股會把 5 張變成 5 股
    if (ticket.quantity !== undefined || ticket.previous) return false;
    return load().includes(contract.code);
}

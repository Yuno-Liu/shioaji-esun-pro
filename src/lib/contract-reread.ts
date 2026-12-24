// src/lib/contract-reread.ts — 正在進行的整批商品重讀（fork）
//
// 重新連線、換檔時，商品快取（contracts-cache）與自選清單（use-watchlist）會各自重讀同一批商品。
// 快取先登記這次要讀的每一檔（還在排隊的也算），自選清單讀同一檔時共用結果，不另外送。

import type { ContractInfo, SecurityType } from './types/contract';

const running = new Map<string, Promise<ContractInfo>>();
const keyOf = (code: string, type: SecurityType) => `${type}:${code}`;

export function shareReread(code: string, type: SecurityType, read: Promise<ContractInfo>): void {
    const key = keyOf(code, type);
    running.set(key, read);
    const done = () => { if (running.get(key) === read) running.delete(key); };
    read.then(done, done);
}

/** 這一檔正在整批重讀中時的結果；沒有就 undefined（呼叫端自己讀） */
export function runningReread(code: string, type: SecurityType): Promise<ContractInfo> | undefined {
    return running.get(keyOf(code, type));
}

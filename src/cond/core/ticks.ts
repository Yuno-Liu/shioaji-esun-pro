// src/cond/core/ticks.ts — fork：股票、ETF、權證的升降單位（純函式）。
//
// lib/utils/ticksize 的完整閉包約 79 個模組（含期權級距快取與 React），所以在這裡放第一批需要的三張表；
// time-ticks.test.ts 逐檔對照上游 tickSizeFor／stepPrice／roundToTick，規則改變時測試會失敗。

import { isWarrantContract } from '../../lib/contract-market';

const EPS = 1e-6;
export const samePrice = (a: number, b: number): boolean => Math.abs(a - b) < EPS;
export const gte = (a: number, b: number): boolean => a > b - EPS;
export const lte = (a: number, b: number): boolean => a < b + EPS;

export function stockTickSize(code: string, price: number): number {
    if (isWarrantContract({ security_type: 'STK', code })) {
        return price < 5 ? 0.01 : price < 10 ? 0.05 : price < 50 ? 0.1 : price < 100 ? 0.5 : price < 500 ? 1 : 5;
    }
    if (code.startsWith('00')) return price < 50 ? 0.01 : 0.05;
    return price < 10 ? 0.01 : price < 50 ? 0.05 : price < 100 ? 0.1 : price < 500 ? 0.5 : price < 1000 ? 1 : 5;
}

const clean = (v: number): number => Number(v.toFixed(2));

/** 不高於 price 的最近一檔（買進用：不會比要求的更差） */
export function floorTick(code: string, price: number): number {
    const t = stockTickSize(code, price);
    return clean(Math.floor(price / t + EPS) * t);
}

/** 不低於 price 的最近一檔（賣出用） */
export function ceilTick(code: string, price: number): number {
    const t = stockTickSize(code, price);
    return clean(Math.ceil(price / t - EPS) * t);
}

export const onTick = (code: string, price: number): boolean => price > 0 && samePrice(floorTick(code, price), price);

export function stepTicks(code: string, price: number, steps: number): number {
    let p = price;
    for (let i = 0; i < Math.abs(steps); i++) {
        const t = stockTickSize(code, steps > 0 ? p : p - 0.0001);
        p = clean(p + (steps > 0 ? t : -t));
    }
    return p;
}

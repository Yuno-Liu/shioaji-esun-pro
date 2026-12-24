// src/mobile/lib/chart-fill-view.ts — 交易圖表「我的成交」的手機端純邏輯（標記本身沿用桌面 lib/chart-fills.ts、chart-fill-marks.ts）
//
// - BarStore：圖表 effect 內的 K 棒陣列（原地加新棒）交給葉節點元件；只有換陣列或開新棒才通知，逐筆更新不通知。
// - fillsNear：點選（或長按追蹤）的那一根附近有沒有成交。走勢一分鐘常只有 1px 寬，手指點不準，所以容許 HIT_PX 的誤差。
// - fillDetail：那一根的成交依方向、價格合計（「買 3張 1,085」）。

import { fillPriceText, resolvedCode, type ChartFill } from '../../lib/chart-fills';
import { esunTimedDeals } from '../../lib/esun/order-mapping';
import { maskMoney } from '../../lib/privacy';
import type { ContractInfo } from '../../lib/types/contract';
import type { Candle } from '../../lib/types/market';
import type { AccountedTrade } from '../../lib/types/order';
import { tickDecimals, tickSizeFor } from '../../lib/utils/ticksize';

export interface BarSnapshot {
    bars: readonly Candle[];
    version: number;
}

export interface BarStore {
    get: () => BarSnapshot;
    /** 換陣列或根數改變才通知 */
    publish: (bars: readonly Candle[]) => void;
    subscribe: (fn: () => void) => () => void;
}

export function createBarStore(): BarStore {
    let snapshot: BarSnapshot = { bars: [], version: 0 };
    let count = 0;
    const subs = new Set<() => void>();
    return {
        get: () => snapshot,
        publish: bars => {
            if (bars === snapshot.bars && bars.length === count) return;
            count = bars.length;
            snapshot = { bars, version: snapshot.version + 1 };
            for (const fn of [...subs]) fn();
        },
        subscribe: fn => {
            subs.add(fn);
            return () => { subs.delete(fn); };
        },
    };
}

/** 能畫成交的商品：台股股票、期貨、選擇權。指數、組合、權證（同桌面）與美股沒有 */
export function chartFillMarket(contract: Pick<ContractInfo, 'security_type' | 'region' | 'combo'>): 'S' | 'F' | null {
    if (contract.region === 'US' || contract.combo) return null;
    if (contract.security_type === 'STK') return 'S';
    return contract.security_type === 'FUT' || contract.security_type === 'OPT' ? 'F' : null;
}

/** 這個商品今天的成交：有沒有、其中幾筆券商沒有給成交時間（玉山）而不能標在圖上 */
export function tradedToday(contract: ContractInfo, trades: readonly AccountedTrade[]): { any: boolean; untimed: number } {
    const code = resolvedCode(contract);
    let any = false;
    let untimed = 0;
    for (const t of trades) {
        if (code === null || resolvedCode(t.contract) !== code) continue;
        if (!(t.status.deal_quantity > 0)) continue;
        any = true;
        untimed += (t.status.deals?.length ?? 0) - esunTimedDeals(t).length;
    }
    return { any, untimed };
}

/** 點選位置容許的水平誤差（px） */
export const FILL_HIT_PX = 12;

/** 離 at 最近、且在容許誤差內的那一根的成交；x 換不出座標時只認同一根 */
export function fillsNear(fills: readonly ChartFill[], at: number, x: (time: number) => number | null): ChartFill[] {
    const origin = x(at);
    let best: number | null = null;
    let bestD = Infinity;
    for (const f of fills) {
        if (f.time === best) continue;
        const px = origin === null ? null : x(f.time);
        const d = f.time === at ? 0 : px === null || origin === null ? Infinity : Math.abs(px - origin);
        if (d <= FILL_HIT_PX && d < bestD) {
            best = f.time;
            bestD = d;
        }
    }
    return best === null ? [] : fills.filter(f => f.time === best);
}

export interface FillDetailRow {
    key: string;
    action: ChartFill['action'];
    text: string;
}

// 價格照實際成交價顯示，不吸附跳動價位
/** 明細最多列幾個（方向＋價格）；其餘以「等 N 筆」表示 */
export const FILL_DETAIL_MAX = 4;

export function fillDetail(contract: ContractInfo, fills: readonly ChartFill[], mask = false): { rows: FillDetailRow[]; more: number } {
    const groups = new Map<string, { action: ChartFill['action']; unit: ChartFill['unit']; price: number; quantity: number; count: number }>();
    for (const f of fills) {
        const key = `${f.action}|${f.price}|${f.unit}`;
        const g = groups.get(key);
        if (g) {
            g.quantity += f.quantity;
            g.count += 1;
        } else groups.set(key, { action: f.action, unit: f.unit, price: f.price, quantity: f.quantity, count: 1 });
    }
    const all = [...groups];
    return {
        rows: all.slice(0, FILL_DETAIL_MAX).map(([key, g]) => ({
            key, action: g.action, text: `${g.action === 'Buy' ? '買' : '賣'} ${maskMoney(g.quantity.toLocaleString('en-US'), mask)}${g.unit} ${fillPriceText(g.price, tickDecimals(tickSizeFor(contract, g.price)))}`,
        })),
        more: all.slice(FILL_DETAIL_MAX).reduce((s, [, g]) => s + g.count, 0),
    };
}

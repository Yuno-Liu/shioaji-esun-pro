// src/mobile/lib/order-gap.ts — 委託價離現價幾檔（委託列用；純函式）
//
// 跨級距時一檔一檔數（stepPrice），和改價的步進鍵同一套規則。級距還沒讀到、價格不在檔位上、差太遠都回 null：不顯示，不估。
import { bandTickFor } from '../../lib/tick-bands';
import type { ContractInfo } from '../../lib/types/contract';
import type { Action } from '../../lib/types/order';
import { fixedTickOf, stepPrice } from '../../lib/utils/ticksize';
import { fmtInt } from './num-format';

/** 數到這麼多檔還沒到就不顯示 */
const MAX_TICKS = 1_000;
const EPS = 1e-6;

/** from 到 to 差幾檔（往上為正） */
export function ticksBetween(contract: ContractInfo, from: number, to: number): number | null {
    if (!(from > 0) || !(to > 0)) return null;
    const fixed = fixedTickOf(contract);
    if (fixed !== null) {
        const n = (to - from) / fixed;
        return Math.abs(n - Math.round(n)) < 1e-4 ? Math.round(n) : null;
    }
    // 期權的級距表還沒讀到：tickSizeFor 會用參考價的跳動點代替，跨級距時不準
    const derivative = contract.security_type === 'FUT' || contract.security_type === 'OPT';
    if (derivative && (!contract.tick_rule || bandTickFor(contract.tick_rule, from) === undefined)) return null;
    const dir = to > from ? 1 : -1;
    let p = from;
    for (let n = 0; n <= MAX_TICKS; n++) {
        if (Math.abs(p - to) < EPS) return n * dir || 0;
        if ((to - p) * dir < 0) return null;
        p = stepPrice(contract, p, dir);
    }
    return null;
}

/** 「差 4 檔」「已到委託價」「已超過 2 檔」；數不出來回 null */
export function orderGapText(contract: ContractInfo, action: Action, orderPrice: number, last: number): string | null {
    const up = ticksBetween(contract, orderPrice, last);
    if (up === null) return null;
    // 買單等價格跌下來、賣單等價格漲上去
    const away = action === 'Buy' ? up : -up;
    return away > 0 ? `差 ${fmtInt(away)} 檔` : away === 0 ? '已到委託價' : `已超過 ${fmtInt(-away)} 檔`;
}

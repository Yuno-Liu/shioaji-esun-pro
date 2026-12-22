// src/mobile/lib/us-row-view.ts — 美股自選列的顯示資料（純函式；首屏）
//
// 規則（與桌面 src/components/watchlist.tsx 一致，資料由上游 usSessionViewFor 推算）：
// - 主價一律取一般盤主行 main.price（tick.close 是這一筆成交價、含盤前盤後，不可當主價）。
// - main.prevClose（盤前、夜盤：前一交易日收盤、當天漲跌沒有意義）：漲跌欄標「昨收」，不顯示 0.00 0.00%。
// - 沒有成交也沒有快照、只有合約參考價：價格欄顯示參考價，漲跌欄標「參考價」；什麼都沒有：「—」。
// - 延長時段（盤前／盤後／夜盤）放第二行晶片；盤後結束轉灰（closed）。
// - 價格位數：1 美元以上 2 位、未滿 1 美元 4 位（fmtUsChange 依主價決定位數，漲跌與價格同位數）。
// - 總量取 tick.total_volume，其次快照 totalVolume（股）；日內區間取一般盤高低（昨收時不顯示）。
// - 美股沒有漲跌停（limit 固定 null）、沒有試撮。
// - 美股指數（US:IND:COMP）另見 usIndexRowView：即時報價在 quote.index（quote_idx），沒有延長時段與成交量。

import { usSessionViewFor } from '../../hooks/use-us-snapshot';
import type { ContractInfo } from '../../lib/types/contract';
import type { SseIndexQuote, SseTick } from '../../lib/types/market';
import { fmtUsChange, usPriceDecimals } from '../../lib/us/decimal';
import { nyDateTime } from '../../lib/us/us-quotes';
import { fmtPrice } from '../../lib/utils/format';
import type { UsSnapshot } from '../../lib/us/us-history';
import type { UsClock, UsExtLine } from '../../lib/us/us-session-view';
import type { RowQuoteView } from '../components/quote-row';

export const US_PREV_CLOSE_LABEL = '昨收';
export const US_REFERENCE_LABEL = '參考價';

export interface UsRowView extends RowQuoteView {
    ext: UsExtLine | null;
    prevClose: boolean;
    digits: 2 | 4;
    source: 'tick' | 'snapshot' | 'reference' | 'none';
}

const pos = (v: number | string | null | undefined): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
};
const fin = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : undefined);

export function usRowView(
    contract: Pick<ContractInfo, 'us_reference' | 'reference_date'>,
    tick: SseTick | undefined,
    snap: UsSnapshot | undefined,
    clock: UsClock,
): UsRowView {
    const { main, ext } = usSessionViewFor(contract, tick, snap ?? null, clock);
    const reference = main ? undefined : pos(contract.us_reference);
    const close = main ? pos(main.price) : reference;
    const prevClose = main?.prevClose === true;
    const chg = main && !prevClose ? fin(main.chg) : undefined;
    const pct = main && !prevClose ? fin(main.pct) : undefined;
    const digits: 2 | 4 = usPriceDecimals(close) === 4 ? 4 : 2;
    const source: UsRowView['source'] = main ? (tick ? 'tick' : 'snapshot') : reference !== undefined ? 'reference' : 'none';
    const volRaw = tick ? Number(tick.total_volume) : snap?.totalVolume;
    const vol = volRaw !== undefined && Number.isFinite(volRaw) && volRaw >= 0 && (tick || volRaw > 0) ? volRaw : undefined;
    // 一般盤高低：tick 有開盤價（一般盤已開始）時用 tick，否則用快照（快照當天有開盤價才算）；昨收時不顯示
    const tickDay = tick && pos(tick.open) !== undefined;
    const high = prevClose || !main ? undefined : tickDay ? pos(tick!.high) : snap && snap.open > 0 ? pos(snap.high) : undefined;
    const low = prevClose || !main ? undefined : tickDay ? pos(tick!.low) : snap && snap.open > 0 ? pos(snap.low) : undefined;
    const dir: RowQuoteView['dir'] = chg === undefined || chg === 0 ? 'flat' : chg > 0 ? 'up' : 'down';
    const price = close;
    // 迷你走勢的基準：價格屬於已開盤的那一天才有（盤前、夜盤的漲跌是對新交易日的參考價，不是走勢那一天的前收）
    const ref = close !== undefined && chg !== undefined && (tick ? tickDay : snap && snap.open > 0) ? pos(close - chg) : undefined;
    return {
        close,
        chg,
        pct,
        dir,
        simtrade: false,
        vol,
        high,
        low,
        limit: null,
        ...(ref !== undefined ? { ref } : {}),
        fmt: (v: number) => fmtUsChange(v, price ?? v),
        ...(prevClose ? { changeNote: US_PREV_CLOSE_LABEL } : source === 'reference' ? { changeNote: US_REFERENCE_LABEL } : {}),
        ext,
        prevClose,
        digits,
        source,
    };
}

/**
 * 快照比最後一筆 quote_idx 新（先比美東交易日，同一天再比時間到秒）：斷線、鎖屏或離開頁面後，舊報價留在 store，不可蓋過重抓到的收盤。
 * 快照還沒有價格（開盤前收盤 0）或缺日期、時間時不判定，照用即時報價。quote_idx 的日期是 2026/12/09，快照是 2026-12-09。
 */
function usIndexSnapNewer(index: SseIndexQuote, snap: UsSnapshot | undefined): boolean {
    if (!snap || pos(snap.close) === undefined || !snap.tradeDate || !index.date) return false;
    const quoteDate = index.date.replaceAll('/', '-');
    if (snap.tradeDate !== quoteDate) return snap.tradeDate > quoteDate;
    return !!snap.ts && !!index.time && nyDateTime(snap.ts * 1000).time > index.time.slice(0, 8);
}

/**
 * 美股指數列（與桌面 watchlist-quotes 相同規則）：現價取即時 index，沒有或快照較新時取快照收盤（還沒開盤的快照收盤是 0，當成沒有價格）；
 * 漲跌基準跟著報價走（index.reference、快照 收盤 − 漲跌），沒有才用 contract.reference。固定兩位小數；都沒有時列顯示「—」。
 */
export function usIndexRowView(
    contract: Partial<Pick<ContractInfo, 'reference'>>,
    live: SseIndexQuote | undefined,
    snap: UsSnapshot | undefined,
): UsRowView {
    const index = live && !usIndexSnapNewer(live, snap) ? live : undefined;
    const quote = index ?? snap;
    const close = pos(quote?.close);
    const ref = close === undefined ? undefined
        : pos(index ? index.reference : snap!.close - snap!.changePrice) ?? pos(contract.reference);
    const chg = close !== undefined && ref !== undefined ? close - ref : undefined;
    return {
        close,
        chg,
        pct: chg !== undefined ? (chg / ref!) * 100 : undefined,
        dir: !chg ? 'flat' : chg > 0 ? 'up' : 'down',
        simtrade: false,
        high: pos(quote?.high),
        low: pos(quote?.low),
        limit: null,
        ref,
        fmt: v => fmtPrice(v, 2),
        ext: null,
        prevClose: false,
        digits: 2,
        source: close === undefined ? 'none' : index ? 'tick' : 'snapshot',
    };
}

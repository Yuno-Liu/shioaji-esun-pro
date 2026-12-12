// src/mobile/lib/chart-market.ts — 手機交易圖表的市場轉接層（台股／美股；美股唯讀看盤第 2 期）
//
// trade-chart.tsx 所有「依市場不同」的地方都經過這裡，台股照原本的函式（行為不變），美股改用上游的美股模組：
// | 項目           | 台股（原本）                                   | 美股                                                         |
// |----------------|------------------------------------------------|--------------------------------------------------------------|
// | 時段框架種類   | security_type                                  | 'US'（一般盤 09:30–16:00）／'US_ALL'（全時段：前一天 21:00–20:00） |
// | 現在（牆鐘）   | nowWallClockUtc()（台北）                      | 紐約牆鐘（sessionNow）                                        |
// | 查詢區間       | chartQueryRange（台灣日期）                    | US_CHART_DAYS（紐約日期，1 分 K 天數；fetchUsKbars 自動 30 天分段） |
// | K 棒標籤       | liveBarTime（[m, m+60) → m+60）                | candleBarTime：09:30:00 歸 09:31、收盤競價歸 16:00             |
// | 走勢分桶       | tickBucket                                     | 同 K 棒標籤（1 分），夾在時段內                                |
// | 即時成交       | onAnyTick（行情 store 的 tick）                | subscribeUsSessionTicks＋usChartTrade（逐筆；零股只加量）      |
// | 可下單         | 非指數、非組合                                 | 否（手機規格 S1：沒有選價列、沒有全螢幕買賣鍵）               |
// 美股時間全部是紐約牆鐘當 UTC 編碼（與歷史 usCandlesToKbars 相同），與台股的台北牆鐘同一套圖表時間軸。

import { candleBarTime, usChartTrade } from '../../lib/chart-trade';
import { sessionKindOf, sessionNow, tickBucket, type SessionKind, type SessionWindow } from '../../lib/intraday-session';
import { onAnyTick } from '../../lib/stream';
import type { ContractInfo } from '../../lib/types/contract';
import type { Candle, KBars } from '../../lib/types/market';
import { contractReferenceApplies, getUsExtendedBars, getUsTickMeta, isUsRegularLabel, knownUsReference, nyDateTime, subscribeUsSessionTicks } from '../../lib/us/us-quotes';
import { kbarsToCandles, wallClockToUtc } from '../../lib/utils/kbars';
import { liveBarTime } from './chart-model';
import { chartQueryRange, type ChartPeriod } from './chart-ranges';

/**
 * 美股各週期查詢的 1 分 K 天數（含今天，紐約日期）；60 分＝30 天（1 個請求），日 K＝90 天（3 段依序，由 1 分 K 聚合）。
 * 走勢與 1 分 K 從今天−4 起（與台股走勢、桌面美股 1 分 K 相同）：週末接連假的下一個交易日開盤前，也看得到上一個交易日。
 */
export const US_CHART_DAYS: Readonly<Record<ChartPeriod, number>> = { line: 5, '1m': 5, '5m': 7, '15m': 14, '60m': 30, '1D': 90 };

/** 一筆要畫進圖的成交（牆鐘編碼秒數） */
export interface ChartTradeEvent {
    price: number;
    time: number;
    volume: number;
    /** 累計量（漏量判斷）；不知道為 null */
    total: number | null;
    /** 試撮揭示（不入圖） */
    sim: boolean;
    /** 交易所均價（走勢均價線） */
    avg?: number;
    /** 只加量、不動開高低收（美股零股、特殊條件成交） */
    volumeOnly?: boolean;
}

export interface ChartMarket {
    us: boolean;
    /** 美股全時段（夜盤＋盤前＋一般盤＋盤後） */
    usExtended: boolean;
    kind: SessionKind;
    /** 現在（牆鐘編碼秒數） */
    now(): number;
    /** 歷史查詢起訖日 */
    queryRange(period: ChartPeriod): { start: string; end: string };
    /** K 線：成交所屬的 K 棒標籤 */
    barTime(t: number, minutes: number): number;
    /** 走勢：成交所屬的分鐘（夾在時段內） */
    lineBucket(win: SessionWindow, t: number): number;
    /** 這根 1 分 K 標籤只屬於延長時段（延長時段成交稀疏，斷層不補抓） */
    extendedOnly(label: number): boolean;
    /** 即時成交（只取 key 這一檔）；回傳取消訂閱 */
    subscribeTrades(key: string, cb: (trade: ChartTradeEvent) => void): () => void;
    /** 圖上可不可以選價下單、全螢幕有沒有買賣鍵 */
    tradable: boolean;
}

/** 紐約日期往前 daysAgo 天（YYYY-MM-DD） */
export function nyDateOffset(daysAgo: number, nowMs = Date.now()): string {
    const today = nyDateTime(nowMs * 1000).date;
    const t = Date.parse(`${today}T00:00:00Z`) - daysAgo * 86_400_000;
    return new Date(t).toISOString().slice(0, 10);
}

/** 美股查詢區間：含今天共 US_CHART_DAYS 天（紐約日期） */
export function usChartQueryRange(period: ChartPeriod, nowMs = Date.now()): { start: string; end: string } {
    return { start: nyDateOffset(US_CHART_DAYS[period] - 1, nowMs), end: nyDateOffset(0, nowMs) };
}

/** 美股時段切換的實際值：日 K 固定一般盤 */
export function usExtendedFor(period: ChartPeriod, wantExtended: boolean): boolean {
    return wantExtended && period !== '1D';
}

type MarketContract = Pick<ContractInfo, 'security_type' | 'region' | 'combo'>;

export function chartMarketFor(contract: MarketContract, opts: { usExtended?: boolean } = {}): ChartMarket {
    const secType = contract.security_type;
    if (contract.region !== 'US') {
        // 台股：原本 trade-chart 內的函式，行為不變
        return {
            us: false,
            usExtended: false,
            kind: sessionKindOf(contract),
            now: () => sessionNow(secType),
            queryRange: period => chartQueryRange(period, secType),
            barTime: (t, minutes) => liveBarTime(minutes, t),
            lineBucket: tickBucket,
            extendedOnly: () => false,
            subscribeTrades: (key, cb) => onAnyTick(tk => {
                if (tk.code !== key || tk.intraday_odd) return;
                const total = Number(tk.total_volume);
                const avg = tk.avg_price === undefined ? undefined : Number(tk.avg_price);
                cb({ price: Number(tk.close), time: wallClockToUtc(`${tk.date}T${tk.time}`), volume: tk.volume, total: Number.isFinite(total) ? total : null, sim: tk.simtrade === true, avg });
            }),
            tradable: secType !== 'IND' && !contract.combo,
        };
    }
    const extended = opts.usExtended === true;
    const kind: SessionKind = extended ? 'US_ALL' : 'US';
    return {
        us: true,
        usExtended: extended,
        kind,
        now: () => sessionNow(kind),
        queryRange: period => usChartQueryRange(period),
        barTime: (t, minutes) => candleBarTime(kind, t, minutes),
        lineBucket: (win, t) => Math.min(Math.max(candleBarTime(kind, t, 1), win.start + 60), win.end),
        extendedOnly: label => extended && !isUsRegularLabel(label),
        // 美股不走行情 store（相近的多筆會合併成最後一筆、量會漏）：逐筆通知帶 session 與單筆量
        subscribeTrades: (key, cb) => subscribeUsSessionTicks(key, () => {
            const meta = getUsTickMeta(key);
            const trade = meta ? usChartTrade(meta, extended ? 'all' : 'regular') : null;
            if (!trade) return;
            const total = meta!.totalVolume;
            cb({
                price: trade.price,
                time: trade.time,
                volume: trade.volume,
                total: total !== undefined && Number.isFinite(total) ? total : null,
                sim: false,
                ...(trade.volumeOnly ? { volumeOnly: true } : {}),
            });
        }),
        tradable: false,
    };
}

/** 美股全時段的歷史只有一般盤時（舊 sidecar）的說明 */
export const US_EXT_LIVE_ONLY_NOTE = '這個伺服器版本沒有延長時段歷史，只畫 App 開著時收到的成交';
/** 美股歷史端點不支援（UsHistoryUnavailable） */
export const US_HISTORY_UNAVAILABLE_TEXT = '這個伺服器版本沒有美股歷史行情';

/**
 * 歷史回應 → 1 分 K。美股要了含盤前盤後、伺服器卻沒給（usExtendedHistory === false）時，
 * 併入記憶體裡 App 開著時收到的盤前盤後 K 棒（分鐘標籤不與一般盤重疊；同一時間以記憶體為準），extLiveOnly＝true。
 */
export function historyCandles(market: Pick<ChartMarket, 'us' | 'usExtended'>, key: string, k: KBars & { usExtendedHistory?: boolean }): { candles: Candle[]; extLiveOnly: boolean } {
    const candles = kbarsToCandles(k);
    if (!market.us || !market.usExtended || k.usExtendedHistory !== false) return { candles, extLiveOnly: false };
    const ext = getUsExtendedBars(key);
    if (ext.length === 0) return { candles, extLiveOnly: true };
    const byTime = new Map<number, Candle>();
    for (const c of candles) byTime.set(c.time, c);
    for (const c of ext) byTime.set(c.time, c);
    return { candles: [...byTime.values()].sort((a, b) => a.time - b.time), extLiveOnly: true };
}

/**
 * 美股走勢的基準線（參考價）：該時段交易日已知的參考價（快照記下的 knownUsReference），
 * 其次是確定適用那天的合約檔參考價；都沒有回 null（不畫基準、不算漲跌）。
 */
export function usLineReference(key: string, contract: Pick<ContractInfo, 'us_reference' | 'reference_date'>, tradeDate: string): number | null {
    const known = Number(knownUsReference(key, tradeDate));
    if (Number.isFinite(known) && known > 0) return known;
    const own = Number(contract.us_reference);
    if (contract.us_reference && Number.isFinite(own) && own > 0 && contractReferenceApplies(contract.reference_date, tradeDate)) return own;
    return null;
}

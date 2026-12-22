// src/mobile/lib/chart-market.ts — 手機交易圖表的市場轉接層（台股／美股；美股唯讀看盤第 2 期）
//
// trade-chart.tsx 所有「依市場不同」的地方都經過這裡，台股照原本的函式（行為不變），美股改用上游的美股模組：
// | 項目           | 台股（原本）                                   | 美股                                                         |
// |----------------|------------------------------------------------|--------------------------------------------------------------|
// | 時段框架種類   | security_type                                  | 'US'（一般盤 09:30–16:00）／'US_ALL'（全時段：前一天 21:00–20:00） |
// | 現在（牆鐘）   | nowWallClockUtc()（台北）                      | 紐約牆鐘（sessionNow）                                        |
// | 查詢區間       | chartQueryRange（台灣日期）                    | US_CHART_DAYS（紐約日期，1 分 K 天數；fetchUsKbars 自動 30 天分段） |
// | 1 分 K 標籤    | [m, m+60) → m+60                               | 09:30:00 歸 09:31、收盤競價歸 16:00                            |
// | 走勢分桶       | tickBucket                                     | 同 K 棒標籤（1 分），夾在時段內                                |
// | 即時成交       | onAnyTick（行情 store 的 tick）                | subscribeUsSessionTicks＋usChartTrade（逐筆；零股只加量）；指數兩邊都用 quote_idx |
// | 成交量         | liveTradeVolume（累計量前後兩筆的差，#555）    | 同左；差只在同一個盤別內算                                    |
// | 可下單         | 非指數、非組合                                 | 否（手機規格 S1：沒有選價列、沒有全螢幕買賣鍵）               |
// N 分 K 分桶只有一個函式 labelTime（1 分 K 標籤 → N 分 K 標籤）：歷史聚合、即時成交（barTime 先換成 1 分 K 標籤）、
// 補抓後的歷史都用它，起算點（整點對齊／從開盤起算，上游 lib/chart-bucket-anchor）也在裡面，即時與重抓的 K 棒不會落在不同根。
// 美股時間全部是紐約牆鐘當 UTC 編碼（與歷史 usCandlesToKbars 相同），與台股的台北牆鐘同一套圖表時間軸。

import { anchoredBarTime, bucketAnchorKind, type ChartBucketAnchor } from '../../lib/chart-bucket-anchor';
import { emptyCumulativeVolume, liveTradeVolume, type CumulativeVolume } from '../../lib/chart-live-bars';
import { candleMinuteLabel, usChartTrade } from '../../lib/chart-trade';
import { sessionKindOf, sessionNow, tickBucket, type SessionContractLike, type SessionKind, type SessionWindow } from '../../lib/intraday-session';
import { onAnyTick, onUsTickStreamReset, streamConnectionEpoch } from '../../lib/stream';
import type { ContractInfo } from '../../lib/types/contract';
import { contractReferenceApplies, getUsTickMeta, isUsRegularLabel, isUsRegularTrade, knownUsReference, nyDateTime, nyWallClockSec, subscribeUsSessionTicks, US_TRADING_DAY_SHIFT_SEC } from '../../lib/us/us-quotes';
import { wallClockToUtc } from '../../lib/utils/kbars';
import { chartQueryRange, periodDef, tierDays, type ChartPeriod, type RangeTiers } from './chart-ranges';

/**
 * 美股各週期查詢的 1 分 K 天數（含今天，紐約日期；自訂 N 分取不小於 N 的那一級）；60 分＝30 天（1 個請求），
 * 超過 60 分＝60 天（2 段），日 K＝90 天（3 段依序，由 1 分 K 聚合）。
 * 走勢與 1 分 K 從今天−4 起（與台股走勢、桌面美股 1 分 K 相同）：週末接連假的下一個交易日開盤前，也看得到上一個交易日。
 */
export const US_CHART_DAYS: RangeTiers = [[1, 5], [5, 7], [15, 14], [30, 21], [60, 30], [240, 60], [1440, 90]];

/** 一筆要畫進圖的成交（牆鐘編碼秒數） */
export interface ChartTradeEvent {
    price: number;
    time: number;
    /** 要算進 K 棒的量：累計量與上一筆的差，補回中間漏收的成交（liveTradeVolume）；重複送的是 0 */
    volume: number;
    /** 這一筆自己的量（漏量判斷用；volume 比它多的部分是補回的） */
    own: number;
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
    /** N 分 K 從開盤起算時的時段種類；null＝整點對齊（預設、日盤較長的期貨） */
    anchorKind: SessionKind | null;
    /** K 線：1 分 K 標籤 → N 分 K／日 K 標籤（歷史聚合用；barTime 也經過它） */
    labelTime(label: number, minutes: number): number;
    /** K 線：成交所屬的 K 棒標籤 */
    barTime(t: number, minutes: number): number;
    /** 走勢：成交所屬的分鐘（夾在時段內） */
    lineBucket(win: SessionWindow, t: number): number;
    /** 這根 1 分 K 標籤只屬於延長時段（延長時段成交稀疏，斷層不補抓） */
    extendedOnly(label: number): boolean;
    /**
     * 即時成交（只取 key 這一檔）；亂序晚到的（量已含在之前的差裡）不送。回傳取消訂閱。
     * cum：累計量基準，由呼叫端持有，載入歷史後以 resetCumulativeVolume 重新記；換日、換實際合約、重新連線、美股換盤別這裡自己處理
     */
    subscribeTrades(key: string, cb: (trade: ChartTradeEvent) => void, cum?: CumulativeVolume): () => void;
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
    return { start: nyDateOffset(tierDays(US_CHART_DAYS, periodDef(period).minutes) - 1, nowMs), end: nyDateOffset(0, nowMs) };
}

/** 美股時段切換的實際值：日 K 固定一般盤 */
export function usExtendedFor(period: ChartPeriod, wantExtended: boolean): boolean {
    return wantExtended && period !== '1D';
}

type MarketContract = Pick<ContractInfo, 'security_type' | 'region' | 'combo'> & SessionContractLike;

/** 累計量重新記基準：下一筆只算自己的量，不把累計整包算進一根 */
export function resetCumulativeVolume(cum: CumulativeVolume): void {
    Object.assign(cum, emptyCumulativeVolume());
}

function bucketing(kind: SessionKind, contract: MarketContract, anchor: ChartBucketAnchor, dayShiftSec: number): Pick<ChartMarket, 'anchorKind' | 'labelTime' | 'barTime'> {
    const anchorKind = bucketAnchorKind(anchor, kind, contract);
    const labelTime = (label: number, minutes: number) => anchoredBarTime(anchorKind, label, minutes, dayShiftSec);
    return { anchorKind, labelTime, barTime: (t, minutes) => labelTime(candleMinuteLabel(kind, t), minutes) };
}

/** targetCode：連續月目前的實際合約（換約時累計量不能接著相減）；anchor：N 分 K 起算點（預設整點對齊） */
export function chartMarketFor(contract: MarketContract, opts: { usExtended?: boolean; targetCode?: () => string | null | undefined; anchor?: ChartBucketAnchor } = {}): ChartMarket {
    const anchor = opts.anchor ?? 'clock';
    const secType = contract.security_type;
    if (contract.region !== 'US') {
        // 台股：原本 trade-chart 內的函式，行為不變
        const kind = sessionKindOf(contract);
        return {
            us: false,
            usExtended: false,
            kind,
            now: () => sessionNow(secType),
            queryRange: period => chartQueryRange(period, secType),
            ...bucketing(kind, contract, anchor, 0),
            lineBucket: tickBucket,
            extendedOnly: () => false,
            subscribeTrades: (key, cb, cum = emptyCumulativeVolume()) => onAnyTick(tk => {
                if (tk.code !== key || tk.intraday_odd) return;
                const total = Number(tk.total_volume);
                const avg = tk.avg_price === undefined ? undefined : Number(tk.avg_price);
                const price = Number(tk.close);
                const time = wallClockToUtc(`${tk.date}T${tk.time}`);
                if (!Number.isFinite(price) || !Number.isFinite(time)) return;
                const sim = tk.simtrade === true;
                // 試撮的量不是成交，不動基準
                const volume = sim ? tk.volume : liveTradeVolume(cum, total, tk.volume, time, `${streamConnectionEpoch()}|${tk.date}|${opts.targetCode?.() ?? ''}`);
                if (volume === null) return;
                cb({ price, time, volume, own: tk.volume, total: Number.isFinite(total) ? total : null, sim, avg });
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
        ...bucketing(kind, contract, anchor, US_TRADING_DAY_SHIFT_SEC),
        lineBucket: (win, t) => Math.min(Math.max(candleMinuteLabel(kind, t), win.start + 60), win.end),
        extendedOnly: label => extended && !isUsRegularLabel(label),
        // 美股不走行情 store（相近的多筆會合併成最後一筆、量會漏）：逐筆通知帶 session 與單筆量
        subscribeTrades: (key, cb, cum = emptyCumulativeVolume()) => {
            // 美股成交串流斷線重連：中間的量不知道屬於哪一根，重新記基準
            const offReset = onUsTickStreamReset(() => resetCumulativeVolume(cum));
            const offTicks = subscribeUsSessionTicks(key, () => {
                const meta = getUsTickMeta(key);
                if (!meta) return;
                // 每一筆都記累計（不論畫不畫），差只在同一個盤別內算；收盤競價（session 是盤後）算一般盤
                const auction = meta.session === 'AfterHours' && isUsRegularTrade(meta.session, nyWallClockSec(meta.tsUs !== undefined ? meta.tsUs / 1000 : meta.ts));
                const total = meta.totalVolume;
                const volume = liveTradeVolume(cum, total, meta.volume, meta.tsUs !== undefined ? meta.tsUs / 1e6 : meta.ts / 1000, auction ? 'Regular' : meta.session);
                const trade = usChartTrade(meta, extended ? 'all' : 'regular');
                // 只加量的成交沒有量可加（重複送的）就不用動 K 棒
                if (!trade || volume === null || (trade.volumeOnly && !(volume > 0))) return;
                cb({
                    price: trade.price,
                    time: trade.time,
                    volume,
                    own: trade.volume,
                    total: total !== undefined && Number.isFinite(total) ? total : null,
                    sim: false,
                    ...(trade.volumeOnly ? { volumeOnly: true } : {}),
                });
            });
            return () => {
                offReset();
                offTicks();
            };
        },
        tradable: false,
    };
}

/** 美股歷史端點不支援（UsHistoryUnavailable） */
export const US_HISTORY_UNAVAILABLE_TEXT = '這個伺服器版本沒有美股歷史行情';

/**
 * 美股走勢的基準線（參考價）：該時段交易日已知的參考價（快照記下的 knownUsReference），
 * 其次是確定適用那天的合約檔參考價；都沒有回 null（不畫基準、不算漲跌）。
 */
export function usLineReference(key: string, contract: Pick<ContractInfo, 'us_reference' | 'reference_date'>, tradeDate: string): number | null {
    const known = Number(knownUsReference(key, tradeDate));
    if (Number.isFinite(known) && known > 0) return known;
    // 指數的合約沒有 us_reference（參考價在 reference）：呼叫端另以報價的參考價補
    const own = Number(contract.us_reference);
    if (contract.us_reference && Number.isFinite(own) && own > 0 && contractReferenceApplies(contract.reference_date, tradeDate)) return own;
    return null;
}

// src/mobile/components/us/us-chart.tsx — 美股交易頁的 K 線（唯讀；美股交易頁 chunk）
//
// 沿用台股的 TradeChart（指標、全螢幕、輕點讀值都一樣），市場差異由 lib/chart-market.ts 轉接：
// - 週期列：chart-period-row.tsx（與台股交易頁共用同一個本機紀錄、同一份常用週期）。
// - 指數（US:IND:COMP）只有一般盤：沒有時段切換。
// - 時段切換「一般盤｜全時段」（全時段＝夜盤＋盤前＋一般盤＋盤後，同桌面；本機紀錄 US_SESSION_KEY）；日 K 固定一般盤（切換鍵停用並註明）。
// - 沒有任何下單入口（手機規格 S1）：lines＝[]（沒有漲跌停、持倉、委託線）、TradeChart 對美股不出選價列與全螢幕買賣鍵。

import { useCallback, useState } from 'react';
import type { ContractInfo } from '../../../lib/types/contract';
import { US_ALL_SESSIONS_LABEL } from '../../../lib/us/us-chart-session';
import { usExtendedFor } from '../../lib/chart-market';
import type { PriceLineSpec } from '../../lib/chart-model';
import { DEFAULT_CHART_PERIOD, isChartPeriod, type ChartPeriod } from '../../lib/chart-ranges';
import * as styles from '../../styles/trade.css';
import { Segmented } from '../../ui/segmented';
import { ChartPeriodRow } from '../chart-period-row';
import { TradeChart } from '../trade-chart';

/** 圖表週期的本機紀錄（與台股交易頁 routes/trade-page.tsx 的 PERIOD_KEY 相同：兩邊共用使用者選的週期） */
export const US_PERIOD_KEY = 'sj-mobile-chart-period';
/** 美股時段切換的本機紀錄：'regular'｜'ext' */
export const US_SESSION_KEY = 'sj-mobile-us-chart-session';
/** 日 K 時段切換停用的說明 */
export const US_DAILY_REGULAR_NOTE = '日 K 只有一般盤';

type SessionValue = 'regular' | 'ext';
const SESSION_ITEMS: { value: SessionValue; label: string; testId: string }[] = [
    { value: 'regular', label: '一般盤', testId: 'us-chart-session-regular' },
    { value: 'ext', label: US_ALL_SESSIONS_LABEL, testId: 'us-chart-session-ext' },
];
/** 美股圖上沒有任何水平線（漲跌停、成本、委託都是台股下單功能） */
const NO_LINES: readonly PriceLineSpec[] = [];

function readKey(key: string): string | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
    } catch {
        return null;
    }
}
function writeKey(key: string, value: string) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // 只在本次有效
    }
}
const loadPeriod = (): ChartPeriod => {
    const v = readKey(US_PERIOD_KEY);
    return isChartPeriod(v) ? v : DEFAULT_CHART_PERIOD;
};
const loadExtended = (): boolean => readKey(US_SESSION_KEY) === 'ext';

export function UsChart({ code, contract }: { code: string; contract: ContractInfo }) {
    const [period, setPeriodState] = useState<ChartPeriod>(loadPeriod);
    const [wantExt, setWantExt] = useState<boolean>(loadExtended);
    const setPeriod = useCallback((p: ChartPeriod) => { setPeriodState(p); writeKey(US_PERIOD_KEY, p); }, []);
    const setSession = useCallback((v: SessionValue) => { setWantExt(v === 'ext'); writeKey(US_SESSION_KEY, v); }, []);
    const daily = period === '1D';
    const index = contract.security_type === 'IND';
    const extended = !index && usExtendedFor(period, wantExt);
    return (
        <div data-testid='us-chart'>
            <div className={styles.controlRow}>
                <div className={styles.controlGrow}>
                    <ChartPeriodRow period={period} onChange={setPeriod} />
                </div>
            </div>
            {!index && (
                <div className={styles.controlRow}>
                    <div className={styles.controlGrow}>
                        <Segmented<SessionValue>
                            items={SESSION_ITEMS}
                            value={extended ? 'ext' : 'regular'}
                            onChange={setSession}
                            semantics='toggle'
                            ariaLabel='美股時段'
                            size='compact'
                            disabled={daily}
                            note={daily ? US_DAILY_REGULAR_NOTE : undefined}
                            testId='us-chart-session'
                        />
                    </div>
                </div>
            )}
            <TradeChart code={code} contract={contract} period={period} lines={NO_LINES} onPeriodChange={setPeriod} usExtended={extended} />
        </div>
    );
}

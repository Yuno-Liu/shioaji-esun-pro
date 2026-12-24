// src/mobile/components/account/risk-loss-now.tsx — 風控卡裡「現在計入當日虧損上限的損益」與還剩多少（只讀）
//
// 數字與上限的判斷都是 lib/risk 的（dailyLossLimitReached 用同一個 getDailyPnl）；這裡不另外計算損益。
// 獨立成葉節點：損益隨行情變動時只重繪這一塊，不重繪上面的輸入欄。

import { useSyncExternalStore } from 'react';
import { useAccounts } from '../../../lib/account-store';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { dailyLossLimitReached, getDailyPnl, getDailyPnlKnown, subscribeRiskSettings, useRiskSettings } from '../../../lib/risk';
import { fmtSigned } from '../../../lib/utils/format';
import { useTradingValue } from '../../hooks/use-trading-value';
import { fmtInt } from '../../lib/num-format';
import * as styles from '../../styles/account.css';

export const RISK_LOSS_TEXT = {
    unread: '尚未讀取',
    partial: (positions: boolean, futures: boolean) =>
        `${[positions ? '' : '持倉', futures ? '' : '期貨帳務'].filter(Boolean).join('和')}還沒讀到，這個數字可能不完整。`,
    off: '沒有啟用上限',
    reached: '已達上限，新倉封鎖中（平倉照常）',
    counted: '計入：全部持倉從買進到現在的未實現損益（券商數字，不只今天的漲跌），加目前選取期貨帳戶的「期貨平倉損益」。',
    notCounted: '沒有計入：今天已實現的股票損益，以及其他期貨帳戶的平倉損益。賣掉賠錢的股票後，這裡的虧損會變少。',
} as const;

export function RiskLossNow() {
    const risk = useRiskSettings();
    const pnl = useSyncExternalStore(subscribeRiskSettings, () => Math.round(getDailyPnl()));
    const reported = useSyncExternalStore(subscribeRiskSettings, getDailyPnlKnown);
    // lib 要持倉和期貨保證金都讀到才算完整；沒有可用的期貨帳戶就沒有保證金可讀，讀到持倉就是完整的
    const { selectedFutures, loaded, loadError } = useAccounts();
    const positionsRead = useTradingValue(s => s.queries.positions.updatedAt !== null);
    const marginRead = useTradingValue(s => s.margin !== undefined);
    const noFutures = loaded && !loadError && !selectedFutures;
    const known = reported || (positionsRead && noFutures);
    const reached = useSyncExternalStore(subscribeRiskSettings, dailyLossLimitReached);
    const priv = usePrivacyMoney();
    // 還沒讀完時的 0 不是損益；不是 0 就是已經讀到的部分，上限也用它判斷，所以照實顯示並註明
    const unread = !known && pnl === 0;
    const left = !risk.enabled || !(risk.maxDailyLoss > 0) ? RISK_LOSS_TEXT.off
        : reached ? RISK_LOSS_TEXT.reached
        : unread ? RISK_LOSS_TEXT.unread
        : `還剩 ${maskMoney(fmtInt(Math.max(0, risk.maxDailyLoss + pnl)), priv)} 元`;
    return (
        <>
            <div className={styles.settingRow}>
                <span className={styles.settingLabel}>
                    <span>現在計入上限的損益</span>
                    <span className={styles.settingHint} data-testid='risk-loss-left'>{left}</span>
                </span>
                <span data-testid='risk-loss-now'>{unread ? RISK_LOSS_TEXT.unread : maskMoney(fmtSigned(pnl, 0), priv)}</span>
            </div>
            <p className={styles.note} data-testid='risk-loss-scope'>
                {!known && !unread ? RISK_LOSS_TEXT.partial(positionsRead, noFutures || marginRead) : ''}{RISK_LOSS_TEXT.counted}{RISK_LOSS_TEXT.notCounted}
            </p>
        </>
    );
}

// src/mobile/components/account/account-query-notice.tsx — 永豐帳務查詢的暫時性／未開放失敗改以中性說明呈現
//
// 比照桌面 components/account-query-failure.tsx：深夜、維護時券商帳務查詢（交割、預收、已實現損益…）會回
// 503、TKAP01 6044（裸 500）、AS400 未連線等，lib/trading-limits-error 的 classifyAccountQueryError 能分類的，
// 不是查詢真的壞了 → 中性說明（styles.note）＋原始訊息（title 與括號內，方便回報）；重新整理入口由各卡片既有按鈕提供。
// - 玉山帳戶不分類：錯誤來自 bridge（503 是登入失效／設定不完整，需要使用者處理），語意不同。
// - 模擬環境不分類（不走券商後台）；模式未知時照常分類（同桌面 `sim ? null : classify`）。
// - 'window'（明寫服務時段）對交易額度以外的查詢也只是暫時查不到（同 lib/trading-state 的持倉／保證金）。
// - 未分類的錯誤維持原本的警示樣式（styles.warning、role=alert）。

import { isEsunAccount } from '../../../lib/esun/order-mapping';
import { useServerInfo } from '../../../lib/server-info-store';
import { classifyAccountQueryError } from '../../../lib/trading-limits-error';
import type { Account } from '../../../lib/types/portfolio';
import * as styles from '../../styles/account.css';

export type AccountQueryHintKind = 'temporary' | 'unavailable';

export function accountQueryHintKind(
    error: string | null | undefined,
    opts: { esun: boolean; simulation: boolean | undefined },
): AccountQueryHintKind | null {
    if (!error || opts.esun || opts.simulation === true) return null;
    const kind = classifyAccountQueryError(error);
    return !kind ? null : kind === 'unavailable' ? 'unavailable' : 'temporary';
}

/** 中性說明文字（與 lib/trading-state 持倉／保證金的說明同一句型） */
export function accountQueryHintText(what: string, kind: AccountQueryHintKind): string {
    return kind === 'unavailable' ? `券商${what}服務目前未開放` : `券商${what}暫時查不到資料，稍後再試`;
}

/** 原始訊息的附註（括號內） */
export function rawReplyText(raw: string): string {
    return `（券商回應：${raw}）`;
}

export interface AccountQueryErrorProps {
    /** 說明用的查詢名稱：交割、預收、損益… */
    what: string;
    error: string;
    /** 未分類（真正錯誤）時加在原始訊息前的文字 */
    prefix?: string;
    account: Pick<Account, 'broker_id'> | null | undefined;
    testId?: string;
}

/** 帳務查詢錯誤：可分類的暫時性／未開放失敗為中性說明，其他維持警示 */
export function AccountQueryError({ what, error, prefix = '', account, testId }: AccountQueryErrorProps) {
    const info = useServerInfo();
    const simulation = typeof info?.simulation === 'boolean' ? info.simulation : undefined;
    const kind = accountQueryHintKind(error, { esun: isEsunAccount(account), simulation });
    if (kind) {
        return (
            <p className={styles.note} role='status' data-testid={testId} data-hint={kind} title={error}>
                {accountQueryHintText(what, kind)}{rawReplyText(error)}
            </p>
        );
    }
    return <p className={styles.warning} role='alert' data-testid={testId}>{prefix}{error}</p>;
}

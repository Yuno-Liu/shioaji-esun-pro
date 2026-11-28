// src/mobile/components/us-row-meta.tsx — 美股自選列的整列顯示（QuoteRow 的 resolveView；首屏）
//
// usRowView（lib/us-row-view.ts）推算價格與漲跌，這裡補上第二行的附加內容（RowQuoteView.meta，放在既有徽章位置，不加第三行）：
// - 延長時段晶片（watch-us-ext）：「盤前／盤後／夜盤 價 漲跌幅」，顏色跟著延長時段漲跌；盤後結束轉灰、無障礙名稱加「（已收盤）」。
// - 暫停交易（contract.trading_suspended）：徽章「暫停交易」。
// - 行情新鮮度（getUsTickMeta().freshness）：Delayed／Stale → 徽章「延遲」／「過時」。
// 晶片與徽章都在列按鈕內，aria-hidden；文字版放 ariaNote（併入列按鈕的無障礙名稱）。

import type { PriceQuoteState } from '../../hooks/use-stream';
import type { ContractInfo } from '../../lib/types/contract';
import { fmtUsPrice } from '../../lib/us/decimal';
import type { UsSnapshot } from '../../lib/us/us-history';
import type { UsFreshnessStatus } from '../../lib/us/us-quotes';
import type { UsClock, UsExtLine } from '../../lib/us/us-session-view';
import { fmtPct } from '../../lib/utils/format';
import { usRowView, type UsRowView } from '../lib/us-row-view';
import * as styles from '../styles/watchlist.css';

export const US_SUSPENDED_LABEL = '暫停交易';
export const US_FRESHNESS_LABEL: Readonly<Partial<Record<UsFreshnessStatus, string>>> = { Delayed: '延遲', Stale: '過時' };

/** 延長時段晶片的文字（「盤前 191.20 +0.52%」；沒有漲跌幅時只到價格） */
export function usExtText(ext: UsExtLine): string {
    return [ext.label, fmtUsPrice(ext.price), ext.pct !== undefined && Number.isFinite(ext.pct) ? fmtPct(ext.pct) : ''].filter(Boolean).join(' ');
}

function UsExtChip({ ext, testId }: { ext: UsExtLine; testId: string }) {
    const dir = ext.chg === undefined || ext.chg === 0 ? 'flat' : ext.chg > 0 ? 'up' : 'down';
    return (
        <span
            className={`${styles.usExt} ${ext.closed ? styles.usExtClosed : styles.tone[dir]}`}
            aria-hidden='true'
            data-testid={testId}
            data-us-ext={ext.closed ? 'closed' : ext.session}
        >
            {usExtText(ext)}
        </span>
    );
}

/** 美股列的整列顯示：usRowView＋延長時段晶片、暫停交易與新鮮度徽章 */
export function usWatchRowView(
    contract: Pick<ContractInfo, 'us_reference' | 'reference_date' | 'trading_suspended'>,
    quote: PriceQuoteState | undefined,
    snap: UsSnapshot | undefined,
    clock: UsClock,
    freshness: UsFreshnessStatus | null | undefined,
    testPrefix = 'watch',
): UsRowView {
    const view = usRowView(contract, quote?.tick, snap, clock);
    const fresh = freshness ? US_FRESHNESS_LABEL[freshness] : undefined;
    const suspended = contract.trading_suspended === true;
    const notes = [
        view.ext ? `${usExtText(view.ext)}${view.ext.closed ? '（已收盤）' : ''}` : '',
        suspended ? US_SUSPENDED_LABEL : '',
        fresh ? `行情${fresh}` : '',
    ].filter(Boolean);
    const meta = view.ext || suspended || fresh ? (
        <>
            {view.ext && <UsExtChip ext={view.ext} testId={`${testPrefix}-us-ext`} />}
            {suspended && <span className={styles.punishBadge} aria-hidden='true' data-testid={`${testPrefix}-us-suspended`}>{US_SUSPENDED_LABEL}</span>}
            {fresh && <span className={styles.simBadge} aria-hidden='true' data-testid={`${testPrefix}-us-fresh`}>{fresh}</span>}
        </>
    ) : undefined;
    return { ...view, meta, ...(notes.length ? { ariaNote: notes.join('，') } : {}) };
}

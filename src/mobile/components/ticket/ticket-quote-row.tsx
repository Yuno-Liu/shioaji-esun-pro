// src/mobile/components/ticket/ticket-quote-row.tsx — 下單面板的精簡報價（中性島；設計規格 §7.4-2）
//
//   ▲1,085   ▲+15 +1.40%   快照                 單:46　總:36,368 張
//
// - 商品名稱與代碼已在面板標題，這裡不再重複。
// - 價格來源與漲跌計算沿用 lib/quote-display.ts 的 headerQuote（排除試撮、成交早於快照時用快照、最後才用參考價）。
// - 上一個時段的成交與快照不當現價（lib/session-market）：這個時段已開盤但還沒成交時顯示「等待成交」；
//   選擇權夜盤沒有參考價（lib/limit-state），不拿日盤的來顯示或算漲跌。
// - 訂閱中斷過的成交（tradeOld）不當現價，改用面板重讀的快照。
// - 成交價相對參考價著色（vars.color.up／down）並加 ▲▼ 符號（不只靠顏色）；漲跌色小字只放在中性島內（§4.8 規則 7）。
// - 「單」＝最近一筆真實成交的單量；「總」＝累計成交量。股票整股以張、期權以口。文字格式不變。
// - 漲跌差額不吸附到現價級距（參考 997 → 成交 1000 是 +3，不是 +5；lib/chart-readout changeAbsText）。
// - 數字格式走手機快取版 lib/num-format（與 src/lib 版本逐字相同，見 num-format.test.ts）。

import { useRef } from 'react';
import { sessionReference } from '../../../lib/limit-state';
import type { ContractInfo } from '../../../lib/types/contract';
import type { Snapshot } from '../../../lib/types/market';
import { usePacedQuote } from '../../hooks/use-paced-quote';
import { changeAbsText } from '../../lib/chart-readout';
import { formatNumber, formatToTick } from '../../lib/num-format';
import { headerQuote, type HeaderTick } from '../../lib/quote-display';
import { sessionMarket } from '../../lib/session-market';
import * as styles from '../../styles/order-ticket.css';

const fmtInt = (v: number) => formatNumber(Math.round(v), 'en-US');

/** 帶正負號的漲跌差額（+3／-0.6／0）：不吸附跳動價位；推不出參考價時退回現價級距 */
export function ticketChangeText(contract: ContractInfo, price: number | null, change: number): string {
    const abs = price !== null ? changeAbsText(contract, price, change) : null;
    if (abs === null) return formatToTick(contract, change, { at: price ?? undefined });
    return `${change > 0 ? '+' : change < 0 ? '-' : ''}${abs}`;
}

export function TicketQuoteRow({ contract, snapshot, opened, pending = false }: {
    contract: ContractInfo;
    snapshot: Snapshot | null | undefined;
    /** 這個商品最近一次開盤（useLastOpen；由面板傳入，跨過開盤時刻時面板會重繪） */
    opened: number;
    /** 只有上一時段的價、還在等本時段的行情：先不顯示舊價 */
    pending?: boolean;
}) {
    const quote = usePacedQuote(contract.code);
    const tick = quote?.tick as (HeaderTick & { volume?: number }) | undefined;
    const lastReal = useRef<(HeaderTick & { volume?: number }) | undefined>(undefined);
    if (tick && tick.simtrade !== true && Number(tick.close) > 0) lastReal.current = tick;
    const reference = sessionReference(contract) ?? undefined;
    const market = sessionMarket(quote, quote?.tradeOld ? undefined : lastReal.current, snapshot, opened);
    const q = headerQuote({ reference, ...(pending ? {} : { lastRealTick: market.trade, snapshot: market.snapshot }) });
    const sign = q.dir === 'up' ? '▲' : q.dir === 'down' ? '▼' : '';
    const plus = (v: number) => (v > 0 ? '+' : '');
    const single = q.source === 'tick' ? Number(market.trade?.volume) : NaN;
    const unit = contract.security_type === 'STK' || contract.security_type === 'WRT' ? '張' : '口';

    return (
        <div className={styles.quoteRow} data-testid='ticket-quote'>
            <span className={styles.quoteMain}>
                <span className={styles.quotePrice[q.dir]} data-testid='ticket-quote-price'>
                    {q.price === null ? '—' : `${sign}${formatToTick(contract, q.price)}`}
                </span>
                {q.change !== null && (
                    <span className={styles.quoteChange[q.dir]} data-testid='ticket-quote-change'>
                        {sign}{ticketChangeText(contract, q.price, q.change)}
                        {q.pct !== null && ` ${plus(q.pct)}${q.pct.toFixed(2)}%`}
                    </span>
                )}
                {q.source === 'reference' && <span className={styles.muted}>參考價</span>}
                {market.waiting && <span className={styles.muted} data-testid='ticket-quote-waiting'>等待成交</span>}
                {q.source === 'snapshot' && <span className={styles.muted}>快照</span>}
            </span>
            <span className={styles.quoteVolume} data-testid='ticket-quote-volume'>
                單:{Number.isFinite(single) && single > 0 ? fmtInt(single) : '—'}　總:{q.totalVolume !== null ? fmtInt(q.totalVolume) : '—'} {unit}
            </span>
        </div>
    );
}

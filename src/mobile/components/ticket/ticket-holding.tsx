// src/mobile/components/ticket/ticket-holding.tsx — 數量下方：這檔持有多少、可賣（可回補、可平）多少，了結方向有「全部／一半」鍵
//
// - 數字來自 lib/ticket-holding（已扣掛單）；連線、同步、對帳有任何不確定時顯示待確認並停用兩顆鍵。
// - 按下時以當下的交易狀態重算，不用畫面上可能晚一步的數字；只改數量欄，不送單。
// - 遮蔽金額時這裡的數量全部遮住（包含停用原因與無障礙名稱）；帶入數量欄的數字照實顯示。

import { useSyncExternalStore } from 'react';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { getTradingState, type TradingState } from '../../../lib/trading-state';
import type { ContractInfo } from '../../../lib/types/contract';
import type { Account } from '../../../lib/types/portfolio';
import { fmtStockLots } from '../../../lib/utils/format';
import type { MobileTicket } from '../../hooks/use-mobile-ticket';
import { getResumeGate } from '../../lib/resume-gate-runtime';
import { exitQuantity, isExitSide, MIXED_TEXT, ticketHolding, type ExitPart } from '../../lib/ticket-holding';
import { anyUnsettled, subscribeUnsettled } from '../../lib/unsettled';
import * as styles from '../../styles/order-ticket.css';
import { Chip } from '../../ui/chip';

export const HOLDING_TEXT = {
    unknown: '持有與可賣數量待確認（連線、持倉或委託還沒對好）',
    none: '這個帳戶沒有持有',
    /** 遮蔽金額時代替停用原因：原因看得出持有的大小 */
    masked: '目前不能帶入',
    dayTrade: '含今天買進的整股，帳戶要能當沖才賣得掉',
} as const;

const PARTS: readonly { part: ExitPart; label: string }[] = [{ part: 'half', label: '一半' }, { part: 'all', label: '全部' }];

export interface TicketHoldingRowProps {
    t: Pick<MobileTicket, 'fields' | 'isFutures' | 'busy' | 'accountDataReady' | 'setQuantity'>;
    contract: ContractInfo;
    account: Account;
    trading: TradingState;
    /** 數量欄的上限 */
    max: number;
}

export function TicketHoldingRow({ t, contract, account, trading, max }: TicketHoldingRowProps) {
    const privMoney = usePrivacyMoney();
    const unsettled = useSyncExternalStore(subscribeUnsettled, anyUnsettled);
    const { fields, isFutures } = t;
    const holding = t.accountDataReady && !unsettled ? ticketHolding(contract, account, fields, trading) : null;
    const known = holding !== null && holding.status !== 'unknown';
    // 待確認、多空並存時不知道該不該有鍵：可能是了結的方向就留著（停用）
    const mayExit = isFutures ? fields.action !== null && (fields.octype === 'Auto' || fields.octype === 'Cover')
        : fields.action === (fields.orderCond === 'ShortSelling' ? 'Buy' : 'Sell') && !fields.daytradeShort;
    const showKeys = known && holding.status !== 'mixed' ? isExitSide(holding, fields, isFutures) : mayExit;
    const amount = (n: number) => maskMoney(isFutures ? `${n.toLocaleString('en-US')} 口` : fmtStockLots(n), privMoney);
    const verb = isFutures ? '可平' : holding?.exit === 'Buy' ? '可回補' : '可賣';
    const opened = `今天${fields.orderCond === 'MarginTrading' ? '融資買進' : fields.orderCond === 'ShortSelling' ? '融券賣出' : '買進'}`;

    const fill = (part: ExitPart) => {
        if (!t.accountDataReady || getResumeGate().state !== 'ready' || anyUnsettled()) return;
        const now = ticketHolding(contract, account, fields, getTradingState());
        const quantity = isExitSide(now, fields, isFutures) ? exitQuantity(now, part, isFutures, fields.orderLot, max) : null;
        if (typeof quantity === 'number') t.setQuantity(quantity);
    };
    const keys = PARTS.map(p => {
        const quantity = known ? exitQuantity(holding, p.part, isFutures, fields.orderLot, max) : '持倉待確認';
        return { ...p, reason: typeof quantity !== 'string' ? null : privMoney && holding?.status === 'held' ? HOLDING_TEXT.masked : quantity };
    });
    const reason = known && showKeys ? [...new Set(keys.flatMap(k => (k.reason ? [k.reason] : [])))].join('；') : '';

    return (
        <div className={styles.holdingRow} data-testid='ticket-holding'>
            <div className={styles.holdingText}>
                {!known ? <span className={styles.muted}>{HOLDING_TEXT.unknown}</span>
                    : holding.status === 'none' ? <span className={styles.muted}>{`${HOLDING_TEXT.none}${isFutures ? '這個商品的部位' : holding.label}`}</span>
                        : holding.sides ? (
                            <>
                                <span className={styles.holdingMain}>{`多單 ${amount(holding.sides.long)}・空單 ${amount(holding.sides.short)}`}</span>
                                <span className={styles.muted}>{MIXED_TEXT}</span>
                            </>
                        ) : (
                            <>
                                <span className={styles.holdingMain}>{`${holding.label} ${amount(holding.held)}・${verb} ${amount(holding.room)}`}</span>
                                {holding.working > 0 && <span className={styles.muted}>{`委託中 ${amount(holding.working)}`}</span>}
                                {holding.locked > 0 && <span className={styles.muted}>{`未計${opened}的 ${amount(holding.locked)}（${holding.lockedWhy}）`}</span>}
                                {holding.unsure > 0 && <span className={styles.muted}>{`另有 ${amount(holding.unsure)} 可能是${opened}的，無法確認能不能${verb.slice(1)}，沒有算進去`}</span>}
                                {holding.dayTrade && holding.room > 0 && <span className={styles.muted}>{HOLDING_TEXT.dayTrade}</span>}
                                {holding.nextDay > 0 && <span className={styles.muted}>{`含${opened}的 ${amount(holding.nextDay)}，下一個交易日才能${verb.slice(1)}`}</span>}
                                {holding.nextDayUnsure > 0 && <span className={styles.muted}>{`含 ${amount(holding.nextDayUnsure)} 可能是${opened}的，無法確認；是的話下一個交易日才能${verb.slice(1)}`}</span>}
                                {reason && <span className={styles.muted} data-testid='ticket-exit-reason'>{reason}</span>}
                            </>
                        )}
            </div>
            {showKeys && (
                <div className={styles.holdingKeys} role='group' aria-label='依持有帶入數量'>
                    {keys.map(k => (
                        <Chip
                            key={k.part}
                            label={k.label}
                            disabled={t.busy || k.reason !== null}
                            disabledReason={k.reason ?? undefined}
                            testId={`ticket-exit-${k.part}`}
                            onClick={() => fill(k.part)}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

// src/mobile/components/ticket/ticket-odd-amount.tsx — 盤中零股「用金額算股數」
//
// 只用在買進：賣出的實收要扣手續費與稅，算法不同，面板選賣出時不顯示。
// 輸入金額 → 以限價與估計手續費算出股數；按「帶入股數」才寫進數量欄，之後改價、改金額都不會自動改數量。
// 遮蔽金額時遮住算出的結果；使用者正在輸入的金額與數量欄照實顯示。

import { useState } from 'react';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { ODD_LOT_MAX_SHARES } from '../../../lib/odd-lot';
import type { Account } from '../../../lib/types/portfolio';
import { parsePrice, type MobileTicket } from '../../hooks/use-mobile-ticket';
import { brokerOfAccount, useBrokerCostSettings } from '../../lib/broker-cost-settings';
import { formatNumber } from '../../lib/num-format';
import { sharesForAmount } from '../../lib/odd-amount';
import * as styles from '../../styles/order-ticket.css';
import { Chip } from '../../ui/chip';

export const ODD_AMOUNT_TEXT = {
    needPrice: '先填限價，才能用金額算股數',
    tooSmall: '金額不夠買 1 股（含估計手續費）',
    hint: '以限價計算，含估計手續費，向下取整',
} as const;

/** 金額最多 9 位數（零股 999 股用不到更多） */
const AMOUNT_DIGITS = 9;

export function TicketOddAmount({ t, account }: { t: Pick<MobileTicket, 'fields' | 'busy' | 'setQuantity'>; account: Account | undefined }) {
    const privMoney = usePrivacyMoney();
    const settings = useBrokerCostSettings()[brokerOfAccount(account)];
    const [amount, setAmount] = useState('');
    const price = parsePrice(t.fields.priceText);
    const result = amount ? sharesForAmount(Number(amount), price, settings) : null;
    const money = (v: number) => maskMoney(formatNumber(v, 'en-US', { maximumFractionDigits: 2 }), privMoney);
    const note = !(price > 0) ? ODD_AMOUNT_TEXT.needPrice
        : !result ? ODD_AMOUNT_TEXT.hint
            : result.shares === 0 ? ODD_AMOUNT_TEXT.tooSmall
                : `約 ${money(result.shares)} 股：${money(result.cost)} 元＋手續費約 ${money(result.fee)} 元${result.capped ? `（零股上限 ${ODD_LOT_MAX_SHARES} 股）` : ''}`;
    return (
        <div className={styles.holdingRow} data-testid='ticket-odd-amount'>
            <label className={styles.amountLabel}>
                <span className={styles.islandLabel}>用金額算股數（元）</span>
                <input
                    className={styles.amountInput}
                    inputMode='numeric'
                    autoComplete='off'
                    placeholder='例如 10000'
                    value={amount}
                    disabled={t.busy}
                    data-testid='ticket-amount'
                    onChange={e => setAmount(e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, AMOUNT_DIGITS))}
                />
            </label>
            <Chip
                className={styles.amountKey}
                label='帶入股數'
                disabled={t.busy || !result || result.shares === 0}
                testId='ticket-amount-apply'
                onClick={() => { if (result && result.shares > 0) t.setQuantity(result.shares); }}
            />
            <p className={styles.amountNote} data-testid='ticket-amount-note'>{note}</p>
        </div>
    );
}

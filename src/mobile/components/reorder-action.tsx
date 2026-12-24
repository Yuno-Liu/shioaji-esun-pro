// src/mobile/components/reorder-action.tsx — 委託明細的「再下一筆」（委託、成交、已取消的委託都從明細開啟）
//
// 只開啟一般的下單面板並帶入欄位（lib/reorder.ts），不送出；預覽、滑動確認與所有閘門都在下單面板。
// 下單面板以「目前選取的帳戶」下單：和原委託不同時先說明，由使用者決定要不要切換，不自動切換。
// 還有委託的結果沒確認、或待對帳點名這一筆時停用：那一筆可能已經成立，重下會變兩筆。
import { useState, useSyncExternalStore } from 'react';
import { getAccountState, selectAccount, useAccounts } from '../../lib/account-store';
import { canTrade } from '../../lib/account-tradable';
import { isEsunAccount } from '../../lib/esun';
import { accountMatches } from '../../lib/flash-account';
import { usePrivacyMode } from '../../lib/privacy';
import { orderRowId } from '../../lib/shared-order';
import { useStockOrderConditionsVersion } from '../../lib/stock-order-conditions';
import type { Trade } from '../../lib/types/order';
import type { Account } from '../../lib/types/portfolio';
import { openTicket } from '../lib/mobile-store';
import { isNamedInReconcile, reorderMarket, reorderRequest, type ReorderRequest } from '../lib/reorder';
import { isUnsettled, subscribeUnsettled } from '../lib/unsettled';
import * as styles from '../styles/orders.css';
import { InlineNote } from '../ui/inline-note';
import { mobileAccountLabel, useAccountSwitchLocked } from './account-switch-sheet';
import { tradeAccountOf, type TradeAccount } from './order-action-sheet';

export const REORDER_TEXT = {
    unsettled: '還有委託的結果沒確認，請先在委託頁按「更新」核對，再下一筆',
    locked: '下單面板開啟或確認進行中，暫時不能切換帳戶',
    switchFailed: '帳戶沒有切換成功，請到「帳戶」頁切換後再試',
    noAccount: '目前沒有可以下單的帳戶，請到「帳戶」頁確認',
    confirmNote: '下單面板內仍需預覽並滑動確認才會送出。',
} as const;

/** ordersError：委託頁目前的待對帳訊息 */
export function ReorderAction({ trade, ordersError, onClose }: { trade: Trade; ordersError?: string | null; onClose: () => void }) {
    useStockOrderConditionsVersion(); // 送單的回應比回報晚到時，條件記下後再算一次
    const request = reorderRequest(trade);
    return request && <ReorderButton key={orderRowId(trade)} trade={trade} request={request} pending={isNamedInReconcile(trade, ordersError)} onClose={onClose} />;
}

function ReorderButton({ trade, request, pending, onClose }: { trade: Trade; request: ReorderRequest; pending: boolean; onClose: () => void }) {
    const accounts = useAccounts();
    const priv = usePrivacyMode();
    const locked = useAccountSwitchLocked();
    const id = orderRowId(trade);
    const readUnsettled = () => isUnsettled('outcome', '') || isUnsettled('amend', id) || isUnsettled('cancel', id) || isUnsettled('qtyConfirm', id);
    const unsettled = useSyncExternalStore(subscribeUnsettled, readUnsettled, readUnsettled);
    const [asking, setAsking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const market = reorderMarket(trade);
    const account = tradeAccountOf(trade);
    const original = account && { ...account, account_type: account.account_type ?? market } as Account;
    const selectedIn = (s: ReturnType<typeof getAccountState>) => (market === 'F' ? s.selectedFutures : s.selectedStock);
    const current = selectedIn(accounts);
    const tradable = original ? accounts.accounts.find(a => accountMatches(a, original) && canTrade(a)) : undefined;
    const label = (a: TradeAccount) => `${isEsunAccount(a) ? '玉山' : '永豐'} ${mobileAccountLabel(a, priv)}`;

    const open = () => {
        if (readUnsettled()) return;
        onClose();
        openTicket(request);
    };
    const press = () => {
        if (accountMatches(current, original) && canTrade(current)) open();
        else setAsking(true);
    };
    const switchAndOpen = () => {
        if (!tradable || readUnsettled()) return;
        selectAccount(tradable);
        if (accountMatches(selectedIn(getAccountState()), tradable)) open();
        else setError(REORDER_TEXT.switchFailed);
    };

    if (unsettled || pending) {
        return (
            <>
                <button type='button' className={styles.detailAction.neutral} disabled data-testid='detail-reorder-button'>再下一筆</button>
                <p className={styles.sheetNote} data-testid='detail-reorder-reason'>{REORDER_TEXT.unsettled}</p>
            </>
        );
    }
    if (!asking) {
        return <button type='button' className={styles.detailAction.neutral} data-testid='detail-reorder-button' onClick={press}>再下一筆</button>;
    }
    const usable = canTrade(current);
    return (
        <>
            <InlineNote tone='warn' role='status' testId='detail-reorder-account'>
                {tradable
                    ? `這筆是用 ${label(tradable)} 下的，目前選取的是 ${current ? label(current) : '（未選擇）'}。要切換帳戶並開啟下單面板嗎？${REORDER_TEXT.confirmNote}`
                    : `${account ? `原本的帳戶 ${label(account)} 現在不能下單` : '不知道這筆是用哪個帳戶下的'}。${current && usable ? `可以改用目前選取的 ${label(current)}。${REORDER_TEXT.confirmNote}` : REORDER_TEXT.noAccount}`}
            </InlineNote>
            {tradable && locked && <p className={styles.sheetNote}>{REORDER_TEXT.locked}</p>}
            {error && <InlineNote tone='danger' role='alert'>{error}</InlineNote>}
            <div className={styles.detailActions} role='group' aria-label='再下一筆'>
                <button type='button' className={styles.detailAction.neutral} onClick={() => { setAsking(false); setError(null); }}>取消</button>
                {tradable
                    ? <button type='button' className={styles.detailAction.neutral} disabled={locked} data-testid='detail-reorder-switch' onClick={switchAndOpen}>切換並開啟</button>
                    : usable && <button type='button' className={styles.detailAction.neutral} data-testid='detail-reorder-current' onClick={open}>用目前的帳戶開啟</button>}
            </div>
        </>
    );
}

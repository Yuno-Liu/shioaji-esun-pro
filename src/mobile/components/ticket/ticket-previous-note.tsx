// src/mobile/components/ticket/ticket-previous-note.tsx — 「再下一筆」開啟時的說明：前一筆的價格只供參考、數量怎麼帶、帳戶不同
import { accountMatches } from '../../../lib/flash-account';
import { maskMoney } from '../../../lib/privacy';
import type { Account } from '../../../lib/types/portfolio';
import { fmtInt } from '../../../lib/utils/format';
import type { TicketRequest } from '../../lib/mobile-store';
import { InlineNote } from '../../ui/inline-note';

export function TicketPreviousNote({ previous, account, privMoney }: {
    previous: NonNullable<TicketRequest['previous']>;
    account: Account | undefined;
    privMoney: boolean;
}) {
    const { price, quantity, filled, unit } = previous;
    const qty = (n: number) => `${maskMoney(fmtInt(n), privMoney)} ${unit}`;
    const same = !!account && !!previous.account && accountMatches(account, { ...previous.account, account_type: previous.account.account_type ?? account.account_type } as Account);
    return (
        <>
            <InlineNote tone='info' testId='ticket-previous'>
                前一筆{price}（只供參考，價格欄不沿用）
                {filled > 0 && filled < quantity && `。前一筆委託 ${qty(quantity)}、已成交 ${qty(filled)}，數量帶入原委託量`}
            </InlineNote>
            {account && !same && <InlineNote tone='warn' testId='ticket-previous-account'>和前一筆委託不是同一個帳戶，請確認上方的帳戶</InlineNote>}
        </>
    );
}

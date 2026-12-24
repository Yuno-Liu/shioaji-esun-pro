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
    const { price, quantity, original, filled, cancelled, unit } = previous;
    const qty = (n: number) => `${maskMoney(fmtInt(n), privMoney)} ${unit}`;
    const reduced = quantity < original;
    const parts = [
        `前一筆原委託 ${qty(original)}`,
        reduced && `已減量為 ${qty(quantity)}`,
        filled > 0 && `已成交 ${qty(filled)}`,
        !reduced && cancelled > 0 && `已取消 ${qty(cancelled)}（減量或刪單）`,
    ].filter(Boolean).join('、');
    const same = !!account && !!previous.account && accountMatches(account, { ...previous.account, account_type: previous.account.account_type ?? account.account_type } as Account);
    return (
        <>
            <InlineNote tone='info' testId='ticket-previous'>
                前一筆{price}（只供參考，價格欄不沿用）
                {(cancelled > 0 || (filled > 0 && filled < original)) && `。${parts}，數量帶入${reduced ? '減量後的委託量' : '原委託量'}`}
            </InlineNote>
            {account && !same && <InlineNote tone='warn' testId='ticket-previous-account'>和前一筆委託不是同一個帳戶，請確認上方的帳戶</InlineNote>}
        </>
    );
}

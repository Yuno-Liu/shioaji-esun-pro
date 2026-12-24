// src/mobile/components/cond/cond-entry.tsx — 交易頁與持倉頁的條件單入口（隨那兩頁載入，不進首屏）
//
// 沒有部署條件單伺服器時（useCondVisible 為 false）全部不顯示，兩頁的畫面不變。
// 這裡只開建立面板，不會送出任何東西。

import { condAccountKey } from '../../../cond/client/account-key';
import { isEsunAccount } from '../../../lib/esun';
import type { ContractInfo } from '../../../lib/types/contract';
import type { AccountedPosition } from '../../../lib/types/portfolio';
import { GroupedSection, ListRow } from '../../ui/grouped';
import { InlineNote } from '../../ui/inline-note';
import { contractRefOf, openCondWizard, useCondLink, useCondVisible, type CondCount } from './cond-link';
import { productProblem } from './engine-view';

/** 「1 個條件單監看中，另有 2 個沒有在監看」；沒有條件時回 null */
function countText(c: CondCount | undefined): string | null {
    if (!c || c.watching + c.other === 0) return null;
    if (c.watching === 0) return `${c.other} 個條件單沒有在監看`;
    return `${c.watching} 個條件單監看中${c.other > 0 ? `，另有 ${c.other} 個沒有在監看` : ''}`;
}

/** 交易頁：設條件單 */
export function CondTradeEntry({ contract }: { contract: ContractInfo | undefined }) {
    const visible = useCondVisible();
    const link = useCondLink();
    if (!visible || !contract || contract.security_type === 'IND') return null;
    const count = link.unknown ? null : countText(link.counts[contract.code]);
    return (
        <GroupedSection testId='trade-cond'>
            <ListRow
                title='設條件單'
                subtitle={link.unknown ? '目前狀態未知，請到「委託」的「條件單」確認' : count ? `這檔有 ${count}` : '到價買進、停損停利，由家裡的電腦監看'}
                chevron
                onClick={() => openCondWizard({ contract: contractRefOf(contract), problem: productProblem(contract) })}
                testId='trade-cond-open'
            />
        </GroupedSection>
    );
}

/** 這筆持倉不能設停損停利的原因；帳戶是不是模擬由伺服器的帳戶清單決定（建立面板內判斷） */
export function positionProblem(p: AccountedPosition, contract: ContractInfo | undefined): string | null {
    if (!p.account) return '不知道這筆持股屬於哪個帳戶，請先更新持倉';
    if (isEsunAccount(p.account)) return '這是玉山帳戶的持股。條件單第一批只支援永豐模擬帳戶，玉山還沒開放';
    if (p.account.account_type !== 'S') return '條件單第一批只支援股票，期貨與選擇權還沒開放';
    if (p.direction !== 'Buy' || !('cond' in p) || p.cond !== 'Cash') return '條件單第一批只支援現股，融資、融券還沒開放';
    if (!contract) return '這檔股票的資料還在讀取，請稍候再試';
    return productProblem(contract);
}

/** 持倉列：設停損／停利 */
export function CondPositionButton({ p, contract, className }: { p: AccountedPosition; contract: ContractInfo | undefined; className: string }) {
    if (!useCondVisible()) return null;
    return (
        <button
            type='button'
            className={className}
            aria-label={`設定 ${p.code} 停損或停利`}
            aria-haspopup='dialog'
            onClick={() => openCondWizard({
                contract: contract ? contractRefOf(contract) : null,
                purpose: 'exit',
                accountKey: p.account ? condAccountKey(p.account) : undefined,
                problem: positionProblem(p, contract),
            })}
            data-testid='position-cond'
        >
            停損停利
        </button>
    );
}

/** 平倉說明：還有伺服器條件單在監看同一檔 */
export function CondCloseNote({ code }: { code: string | undefined }) {
    const visible = useCondVisible();
    const link = useCondLink();
    const count = countText(code ? link.counts[code] : undefined);
    if (!visible || (count === null && !link.unknown)) return null;
    return (
        <InlineNote tone={link.unknown ? 'warn' : 'info'} role='status' testId='position-close-cond'>
            {link.unknown
                ? '目前連不到條件單伺服器，不知道這檔有沒有條件單在監看。平倉後請到「委託」的「條件單」核對。'
                : `這檔有 ${count}。平倉後它們不會自動取消，不需要的請到「委託」的「條件單」取消。`}
        </InlineNote>
    );
}

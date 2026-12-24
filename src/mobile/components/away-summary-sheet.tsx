// src/mobile/components/away-summary-sheet.tsx — 離開期間成交或被拒的委託（延遲載入）
//
// 多筆：列出清單，點一筆疊上委託明細（關掉回到清單）；只有一筆：直接開明細。
// 明細是委託頁同一個 OrderDetailSheet：改價、減量、刪單仍走委託操作面板的滑動確認，這裡不呼叫任何交易函式。

import { useRef, useState } from 'react';
import { maskMoney, usePrivacyMoney } from '../../lib/privacy';
import { awayItemResult, type AwayView } from '../lib/away-notice';
import { GroupedSection, ListRow } from '../ui/grouped';
import { BottomSheet } from './bottom-sheet';
import { OrderDetailSheet } from './order-detail-sheet';

export function AwaySummarySheet({ view, onClose }: { view: AwayView | null; onClose: () => void }) {
    const privMoney = usePrivacyMoney();
    const [picked, setPicked] = useState<{ view: AwayView; tradeId: string } | null>(null);
    // 關閉動畫期間保留最後的內容
    const last = useRef<AwayView | null>(null);
    if (view) last.current = view;
    const items = last.current?.items ?? [];
    const single = view !== null && view.items.length === 1;
    const detail = single ? view.items[0]!.tradeId : picked && picked.view === view ? picked.tradeId : null;
    return (
        <>
            <BottomSheet open={view !== null && !single} onClose={onClose} title='離開期間的委託' testId='away-sheet'>
                <GroupedSection footer='點一筆看委託明細。'>
                    {items.map(i => (
                        <ListRow
                            key={i.tradeId}
                            title={i.name || i.code}
                            subtitle={`${i.name ? `${i.code} · ` : ''}${awayItemResult(i, maskMoney(i.quantity.toLocaleString('en-US'), privMoney))}`}
                            chevron
                            onClick={() => { if (view) setPicked({ view, tradeId: i.tradeId }); }}
                            testId='away-item'
                        />
                    ))}
                </GroupedSection>
            </BottomSheet>
            <OrderDetailSheet tradeId={detail} onClose={single ? onClose : () => setPicked(null)} />
        </>
    );
}

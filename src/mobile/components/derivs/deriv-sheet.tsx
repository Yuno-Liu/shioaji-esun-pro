// src/mobile/components/derivs/deriv-sheet.tsx — 交易頁的「股期・權證」面板（延遲載入；設計規格 §7.3）
//
// 兩部分只掛一個，切到權證才讀權證清單。行情由一個 snapshot-feed 管：一次一個請求，面板關著或 App 在背景時不查，不訂閱。
// 點一列只開那一檔的交易頁，沒有下單入口。

import { useEffect, useState } from 'react';
import type { ContractInfo } from '../../../lib/types/contract';
import { createSnapshotFeed, type SnapshotFeed } from '../../lib/snapshot-feed';
import { peekStockFutures } from '../../lib/stock-derivs';
import { Segmented } from '../../ui/segmented';
import { BottomSheet } from '../bottom-sheet';
import { useDocumentVisible } from '../trade-info/use-document-visible';
import { FuturesPart } from './futures-part';
import { WarrantsPart } from './warrants-part';

type Part = 'futures' | 'warrants';
const PARTS = [
    { value: 'futures', label: '股期', testId: 'deriv-tab-futures' },
    { value: 'warrants', label: '權證', testId: 'deriv-tab-warrants' },
] as const;

export function DerivSheet({ open, onClose, contract }: { open: boolean; onClose: () => void; contract: ContractInfo }) {
    // 已經知道沒有股期時直接開權證
    const [part, setPart] = useState<Part>(() => (peekStockFutures(contract.code)?.length === 0 ? 'warrants' : 'futures'));
    const active = useDocumentVisible() && open;
    const [feed, setFeed] = useState<SnapshotFeed | null>(null);
    useEffect(() => {
        const created = createSnapshotFeed();
        setFeed(created);
        return () => created.stop();
    }, []);
    useEffect(() => { feed?.setActive(active); }, [feed, active]);
    const Content = part === 'futures' ? FuturesPart : WarrantsPart;
    return (
        <BottomSheet
            open={open}
            onClose={onClose}
            title={`${contract.code} ${contract.name} 股期・權證`}
            detent='large'
            testId='deriv-sheet'
            pinned={<Segmented<Part> items={PARTS} value={part} onChange={setPart} semantics='tabs' ariaLabel='股期或權證' />}
        >
            {feed && <Content key={part} contract={contract} feed={feed} />}
        </BottomSheet>
    );
}

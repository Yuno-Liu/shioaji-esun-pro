// src/mobile/components/ticks-panel.tsx — 交易頁「明細」分頁：［明細｜分價］切換（設計規格 §7.3「分價」）
//
// - 分價只有股票與 ETF（lineFlowSupported）；其他商品只有逐筆明細，沒有切換鍵。
// - 選擇放在模組層：本次使用期間換檔、換分頁都沿用，重新開啟 App 回到明細。
// - 分價第一次打開才 import、才下載；兩邊都是切走只隱藏，隱藏時不重繪。

import { memo, Suspense, useState } from 'react';
import type { ContractInfo } from '../../lib/types/contract';
import { lineFlowSupported } from '../lib/line-flow';
import * as styles from '../styles/trade.css';
import { Segmented } from '../ui/segmented';
import { Skeleton } from '../ui/skeleton';
import { loadVolumeProfile } from './load-volume-profile';
import { ModuleErrorBoundary, ModuleLoadError, retryableLazy } from './route-error-boundary';
import { TickList } from './tick-list';

type TicksView = 'list' | 'profile';
const VIEW_ITEMS = [
    { value: 'list', label: '明細', testId: 'ticks-view-list' },
    { value: 'profile', label: '分價', testId: 'ticks-view-profile' },
] as const;

let lastView: TicksView = 'list';

const VolumeProfile = retryableLazy(() => loadVolumeProfile().then(m => m.VolumeProfile), 'VolumeProfile');
const resetVolumeProfile = () => { VolumeProfile.reset(); };

export const TicksPanel = memo(function TicksPanel({ code, contract, active }: { code: string; contract: ContractInfo; active: boolean }) {
    const [chosen, setChosen] = useState<TicksView>(lastView);
    const supported = lineFlowSupported(contract);
    const profile = supported && chosen === 'profile';
    const [profileSeen, setProfileSeen] = useState(false);
    if (active && profile && !profileSeen) setProfileSeen(true);
    return (
        <>
            {active && supported && (
                <div className={styles.controlRow}>
                    <div className={styles.controlGrow}>
                        <Segmented<TicksView>
                            items={VIEW_ITEMS}
                            value={chosen}
                            onChange={v => { lastView = v; setChosen(v); }}
                            semantics='toggle'
                            ariaLabel='逐筆明細或分價量表'
                            size='compact'
                        />
                    </div>
                </div>
            )}
            <TickList code={code} contract={contract} active={active && !profile} />
            {profileSeen && (
                <div hidden={!active || !profile}>
                    <ModuleErrorBoundary onRetry={resetVolumeProfile} fallback={props => <ModuleLoadError {...props} testId='volume-profile-load-error' />}>
                        <Suspense fallback={<Skeleton label='分價載入中…' rows={5} testId='volume-profile-module-loading' />}>
                            <VolumeProfile code={code} contract={contract} active={active && profile} />
                        </Suspense>
                    </ModuleErrorBoundary>
                </div>
            )}
        </>
    );
});

/** 測試用：回到預設（明細） */
export function resetTicksViewForTest() {
    lastView = 'list';
}

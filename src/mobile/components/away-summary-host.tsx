// src/mobile/components/away-summary-host.tsx — 離開期間的整理：開始監看，並在點了通知後掛載清單面板
//
// 監看與整理在 lib/away-summary.ts；面板（away-summary-sheet.tsx，含委託明細）第一次點開才載入。

import { Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { closeAwayView, getAwayView, subscribeAwayView } from '../lib/away-notice';
import { startAwaySummary } from '../lib/away-summary';
import { loadAwaySheet } from '../lib/deferred-modules';
import { ModuleErrorBoundary, retryableLazy, SheetLoadError } from './route-error-boundary';

const AwaySummarySheet = retryableLazy(() => loadAwaySheet().then(m => m.AwaySummarySheet), 'AwaySummarySheet');
const reset = () => { AwaySummarySheet.reset(); };

export function AwaySummaryHost() {
    useEffect(() => startAwaySummary(), []);
    const view = useSyncExternalStore(subscribeAwayView, getAwayView);
    const [mounted, setMounted] = useState(false);
    useEffect(() => { if (view) setMounted(true); }, [view]);
    if (!mounted && !view) return null;
    return (
        <ModuleErrorBoundary
            onRetry={reset}
            fallback={props => <SheetLoadError {...props} open={view !== null} onClose={closeAwayView} testId='away-load-error' />}
        >
            <Suspense fallback={null}>
                <AwaySummarySheet view={view} onClose={closeAwayView} />
            </Suspense>
        </ModuleErrorBoundary>
    );
}

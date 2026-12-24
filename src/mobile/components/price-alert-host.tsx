// src/mobile/components/price-alert-host.tsx — 到價提醒的殼層掛載點（首屏，只有載入判斷）
//
// 有還沒通知的提醒才載入監看模組（首屏完成後）；沒有提醒時不載入、不訂閱、不發請求。
// 面板第一次打開才載入。監看模組載入失敗時說明提醒沒有作用，回到前景再試。

import { Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { notify } from '../../lib/trade';
import { loadPriceAlertSheet, loadPriceAlertWatch } from '../lib/deferred-modules';
import { closePriceAlerts, getAlertSheetView, subscribeAlertSheetView, useAlertsWanted } from '../lib/price-alert-link';
import { ModuleErrorBoundary, retryableLazy, SheetLoadError } from './route-error-boundary';

const PriceAlertSheet = retryableLazy(() => loadPriceAlertSheet().then(m => m.PriceAlertSheet), 'PriceAlertSheet');
const reset = () => { PriceAlertSheet.reset(); };
const START_DELAY_MS = 1_500;

function useAlertWatch() {
    const wanted = useAlertsWanted();
    // 載入後一直開著：提醒都通知完了，監看模組自己會放掉訂閱
    const [started, setStarted] = useState(false);
    if (wanted && !started) setStarted(true);
    useEffect(() => {
        if (!started) return undefined;
        let stop: (() => void) | undefined;
        let over = false;
        let failed = false;
        const load = () => {
            const again = failed;
            failed = false;
            loadPriceAlertWatch().then(m => { if (!over) stop = m.startPriceAlertWatch(); }).catch(() => {
                failed = true;
                if (!again && !over) notify({ kind: 'err', title: '到價提醒沒有啟動', body: '程式載入失敗，目前不會通知。請重新整理頁面，或切換到別的 App 再回來重試。' });
            });
        };
        const onVisibility = () => { if (failed && document.visibilityState === 'visible') load(); };
        const timer = setTimeout(load, START_DELAY_MS);
        if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility);
        return () => {
            over = true;
            clearTimeout(timer);
            stop?.();
            if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility);
        };
    }, [started]);
}

export function PriceAlertHost() {
    useAlertWatch();
    const view = useSyncExternalStore(subscribeAlertSheetView, getAlertSheetView);
    const [mounted, setMounted] = useState(false);
    useEffect(() => { if (view) setMounted(true); }, [view]);
    if (!mounted && !view) return null;
    return (
        <ModuleErrorBoundary
            onRetry={reset}
            fallback={props => <SheetLoadError {...props} open={view !== null} onClose={closePriceAlerts} testId='price-alert-load-error' />}
        >
            <Suspense fallback={null}>
                <PriceAlertSheet view={view} onClose={closePriceAlerts} />
            </Suspense>
        </ModuleErrorBoundary>
    );
}

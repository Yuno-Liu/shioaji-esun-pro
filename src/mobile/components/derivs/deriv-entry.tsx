// src/mobile/components/derivs/deriv-entry.tsx — 交易頁標頭資訊列右側的小鍵：股票 →［股期・權證］，股期、權證、指數期貨 →［標的 2330 台積電］
//
// - 放在漲跌停價（期貨是交易時段）那一列的右邊：原本就有空位，不多佔一列；放不下時換行。
// - 股票沒有股期也沒有權證時不顯示。查一次就記一天（lib/stock-derivs），頁面開了 CHECK_DELAY_MS 之後才查，不和圖表、五檔搶；
//   連按上一檔／下一檔時不會每一檔都查。查不到時照樣顯示，由面板說明。
// - 只開面板或換到標的的交易頁，沒有下單入口。

import { memo, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isWarrantContract } from '../../../lib/contract-market';
import { ensureContract, useContract } from '../../../lib/contracts-cache';
import { isStockFuture } from '../../../lib/flash-link';
import type { ContractInfo } from '../../../lib/types/contract';
import { closeDerivSheet, getDerivSheet, openDerivSheet, subscribeDerivSheet } from '../../lib/deriv-link';
import { navigate } from '../../lib/hash-router';
import { loadHasDerivs, peekHasDerivs } from '../../lib/stock-derivs';
import { dropSourceSymbolList } from '../../lib/symbol-list';
import * as styles from '../../styles/deriv-entry.css';
import { focusRing, pressable } from '../../styles/primitives.css';
import { ModuleErrorBoundary, retryableLazy, SheetLoadError } from '../route-error-boundary';
import { useDocumentVisible } from '../trade-info/use-document-visible';
import { WATCH_INDICES } from '../watch-index-strip';
import { loadDerivSheet } from './load-deriv-sheet';

export const CHECK_DELAY_MS = 800;

/** 台股上市、上櫃的股票與 ETF */
const isStock = (c: ContractInfo) => c.security_type === 'STK' && c.region !== 'US' && !c.combo && !isWarrantContract(c) && (c.exchange === 'TSE' || c.exchange === 'OTC');

export interface Underlying { code: string; type: 'STK' | 'IND' }

/** 股票期貨、權證的標的股票；指數期貨、指數權證的指數。其他商品（國外指數、匯率、商品期貨）沒有對應的交易頁，回 null */
export function underlyingOf(c: ContractInfo): Underlying | null {
    const code = c.underlying_code ?? '';
    if (c.combo || c.region === 'US' || (c.security_type !== 'FUT' && !isWarrantContract(c))) return null;
    if (/^IX\d{4}$/.test(code)) return { code, type: 'IND' };
    return /^\d{4,6}[A-Z]?$/.test(code) && (c.security_type !== 'FUT' || isStockFuture(c)) ? { code, type: 'STK' } : null;
}

const pill = `${styles.pill} ${pressable} ${focusRing}`;

function StockEntry({ code }: { code: string }) {
    const [has, setHas] = useState(() => peekHasDerivs(code) === true);
    const visible = useDocumentVisible();
    useEffect(() => {
        if (has || !visible || peekHasDerivs(code) === false) return undefined;
        let alive = true;
        const timer = setTimeout(() => {
            void loadHasDerivs(code).then(found => { if (alive) setHas(found); });
        }, CHECK_DELAY_MS);
        return () => {
            alive = false;
            clearTimeout(timer);
        };
    }, [code, has, visible]);
    const open = useSyncExternalStore(subscribeDerivSheet, getDerivSheet) === code;
    if (!has) return null;
    return (
        <button type='button' className={pill} onClick={() => openDerivSheet(code)} aria-haspopup='dialog' aria-expanded={open} data-testid='trade-derivs'>
            股期・權證 ›
        </button>
    );
}

function UnderlyingChip({ code, type }: Underlying) {
    const contract = useContract(code);
    const index = WATCH_INDICES.find(i => i.contract.code === code)?.label;
    // 只為了名稱；按下去之後交易頁直接用這一份
    useEffect(() => {
        if (!contract && !index) ensureContract(code, type).catch(() => undefined);
    }, [contract, index, code, type]);
    const name = index ?? contract?.name;
    // 其他指數要確定查得到才顯示
    if (type === 'IND' && !name) return null;
    return (
        <button
            type='button'
            className={pill}
            aria-label={`開啟標的 ${code} ${name ?? ''}`.trim()}
            onClick={() => {
                dropSourceSymbolList(code);
                navigate({ name: 'trade', code });
            }}
            data-testid='trade-underlying'
        >
            <span className={styles.pillText}>標的 {type === 'IND' ? name : `${code}${name ? ` ${name}` : ''}`} ›</span>
        </button>
    );
}

/** 標頭資訊列右側的小鍵；不適用的商品是 null */
export const DerivEntry = memo(function DerivEntry({ contract }: { contract: ContractInfo }) {
    if (isStock(contract)) return <StockEntry key={contract.code} code={contract.code} />;
    const under = underlyingOf(contract);
    return under && <UnderlyingChip key={under.code} {...under} />;
});

const DerivSheet = retryableLazy(() => loadDerivSheet().then(m => m.DerivSheet), 'DerivSheet');
const resetSheet = () => { DerivSheet.reset(); };

/** 面板的掛載點：掛在依商品重建的交易頁裡，換商品就整個卸載；開關狀態在 lib/deriv-link */
export function DerivSheetHost({ contract }: { contract: ContractInfo }) {
    const open = useSyncExternalStore(subscribeDerivSheet, getDerivSheet) === contract.code;
    const [mounted, setMounted] = useState(open);
    if (open && !mounted) setMounted(true);
    const close = useCallback(() => closeDerivSheet(), []);
    if (!mounted) return null;
    return (
        <ModuleErrorBoundary onRetry={resetSheet} fallback={props => <SheetLoadError {...props} open={open} onClose={close} testId='deriv-load-error' />}>
            <Suspense fallback={null}>
                <DerivSheet open={open} onClose={close} contract={contract} />
            </Suspense>
        </ModuleErrorBoundary>
    );
}

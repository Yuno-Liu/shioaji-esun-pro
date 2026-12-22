// src/mobile/components/deals-csv-export.tsx — 委託頁「成交」分頁的「匯出 CSV」（延遲載入；規則見 lib/deals-csv.ts）

import type { Trade } from '../../lib/types/order';
import { buildDealsFile, dealsCsvProblem, type OrdersReadState } from '../lib/deals-csv';
import * as styles from '../styles/orders.css';
import { CsvExportButton } from './csv-export-button';

/** trades＝畫面目前範圍（帳戶篩選後）的委託 */
export function DealsCsvExport({ trades, orders }: { trades: readonly Trade[]; orders: OrdersReadState }) {
    return (
        <CsvExportButton
            what='成交明細'
            testId='deals-export'
            className={styles.textButton}
            problem={dealsCsvProblem(trades, orders)}
            build={at => buildDealsFile(trades, at)}
        />
    );
}

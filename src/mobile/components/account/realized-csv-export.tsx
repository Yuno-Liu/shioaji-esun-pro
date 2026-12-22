// src/mobile/components/account/realized-csv-export.tsx — 已實現損益卡片的「匯出 CSV」（延遲載入；規則見 lib/realized-csv.ts）

import type { Account } from '../../../lib/types/portfolio';
import type { RealizedPnlResult } from '../../lib/account-pnl';
import { buildRealizedFile, realizedCsvProblem } from '../../lib/realized-csv';
import * as styles from '../../styles/account.css';
import { CsvExportButton } from '../csv-export-button';

export function RealizedCsvExport({ result, accounts, knownNames, loading, error }: {
    result: RealizedPnlResult;
    /** 這次查詢的帳戶 */
    accounts: readonly Account[];
    /** 與 result.rows 對應：畫面已知的商品名稱（玉山成交明細） */
    knownNames: readonly (string | null | undefined)[];
    loading: boolean;
    error: string | null;
}) {
    return (
        <CsvExportButton
            what='已實現損益'
            testId='pnl-export'
            className={styles.smallButton}
            problem={realizedCsvProblem(result, { loading, error })}
            build={at => buildRealizedFile(result, accounts, knownNames, at)}
        />
    );
}

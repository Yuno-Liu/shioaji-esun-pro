// src/mobile/components/csv-export-button.tsx — 「匯出 CSV」按鈕（成交明細、已實現損益共用；只由延遲載入的匯出元件使用）
//
// 按下時同步組檔並立刻交給 deliverCsv：iOS 的分享必須在手勢內呼叫，前面不可有任何 await。
// 所以商品名稱只取畫面已經有的（資料本身或合約快取），不為匯出另外查詢；沒有的留空。
// 資料不完整（problem）時按下只說明原因，不產生檔案。

import { notify } from '../../lib/trade';
import { deliverCsv } from '../lib/csv-share';
import { fmtInt } from '../lib/num-format';

export interface CsvFile {
    csv: string;
    fileName: string;
    /** 資料筆數 */
    count: number;
    /** 檔案可能不完整的說明（檔名由呼叫端標示） */
    warning?: string;
}

export function CsvExportButton({ what, testId, className, problem, build }: {
    /** 「成交明細」「已實現損益」 */
    what: string;
    testId: string;
    className: string;
    /** 不能匯出的原因（資料不完整、查詢失敗）；null＝可以匯出 */
    problem: string | null;
    build: (at: Date) => CsvFile;
}) {
    const run = () => {
        if (problem) {
            notify({ kind: 'warn', title: `${what}不完整，未匯出`, body: problem });
            return;
        }
        const failed = (error: unknown) => notify({ kind: 'err', title: `${what}匯出失敗`, body: error instanceof Error ? error.message : String(error) });
        try {
            const { csv, fileName, count, warning } = build(new Date());
            if (count === 0) {
                notify({ kind: 'info', title: `沒有${what}可匯出`, body: '目前範圍沒有資料' });
                return;
            }
            void deliverCsv(csv, fileName, `匯出${what}`).then(result => {
                if (result === 'cancelled') return;
                const done = result === 'shared' ? '已匯出' : '已交給瀏覽器下載';
                notify({ kind: warning ? 'warn' : 'ok', title: `${what} ${fmtInt(count)} 筆${done}`, body: warning ? `${fileName}：${warning}` : fileName });
            }).catch(failed);
        } catch (error) {
            failed(error);
        }
    };
    return (
        <button type='button' className={className} data-testid={testId} aria-label={`匯出 CSV：${what}`} onClick={run}>
            匯出 CSV
        </button>
    );
}

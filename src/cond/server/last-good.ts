// src/cond/server/last-good.ts — fork：最近一次行情完整的時間（docs/fork/conditional-orders.md §7.4）。
//
// 重啟時的缺口要從這裡算起，不能用日誌的時間：引擎沒有事件時不寫日誌，啟動本身又會寫一筆。
// 只影響「先問還是直接送」的判斷，寫不進去不必進入安全模式。

import fs from 'node:fs';
import path from 'node:path';

export class LastGood {
    private readonly file: string;

    constructor(stateDir: string) {
        this.file = path.join(stateDir, 'last-good');
    }

    /** 沒有或看不懂時回 null */
    read(now: number): number | null {
        try {
            const at = Number(fs.readFileSync(this.file, 'utf8'));
            return Number.isFinite(at) && at > 0 && at <= now ? at : null;
        } catch {
            return null;
        }
    }

    write(at: number): void {
        const temp = `${this.file}.tmp`;
        try {
            fs.writeFileSync(temp, String(at), { mode: 0o600 });
            fs.renameSync(temp, this.file);
        } catch { /* 保留較舊的時間：重啟後的缺口只會算得更長 */ }
    }
}

// src/cond/server/epoch.ts — fork：單一實例的世代鎖（docs/fork/conditional-orders.md §8.4）。
//
// 鎖放在 volume：兩個實例可能在不同的網路命名空間，只靠埠號擋不住。
// 以 O_EXCL 建立 epoch/<N+1>，成功者取得世代；出現更大的編號時舊實例必須停止寫入與送單。

import fs from 'node:fs';
import path from 'node:path';

const KEEP = 10;

export class EpochLock {
    private constructor(private readonly dir: string, readonly epoch: number) {}

    static acquire(stateDir: string): EpochLock {
        const dir = path.join(stateDir, 'epoch');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (;;) {
            const epoch = highest(dir) + 1;
            try {
                fs.closeSync(fs.openSync(path.join(dir, String(epoch)), 'wx', 0o600));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
                throw error;
            }
            for (const old of numbers(dir)) if (old <= epoch - KEEP) fs.rmSync(path.join(dir, String(old)), { force: true });
            return new EpochLock(dir, epoch);
        }
    }

    /** 目前 volume 上最大的編號；讀不到時回 null，呼叫端必須停止 */
    current(): number | null {
        try {
            return highest(this.dir);
        } catch {
            return null;
        }
    }

    held(): boolean {
        return this.current() === this.epoch;
    }
}

const numbers = (dir: string): number[] => fs.readdirSync(dir).filter(name => /^\d+$/.test(name)).map(Number);
const highest = (dir: string): number => numbers(dir).reduce((a, b) => Math.max(a, b), 0);

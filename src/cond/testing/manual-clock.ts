// src/cond/testing/manual-clock.ts — fork：測試用假時鐘。計時器只在 advance() 時執行，網路仍是真的。

import type { Clock } from '../server/clock';

interface Timer { at: number; every: number | null; fn: () => void }

export class ManualClock implements Clock {
    private readonly timers = new Set<Timer>();
    private elapsed = 0;
    /** 每執行一個計時器後等網路靜止 */
    settle: () => Promise<void> = async () => undefined;

    constructor(private wall: number) {}

    now(): number { return this.wall; }
    mono(): number { return this.elapsed; }
    get active(): number { return this.timers.size; }

    after(ms: number, fn: () => void): () => void { return this.add(ms, null, fn); }
    every(ms: number, fn: () => void): () => void { return this.add(ms, ms, fn); }

    private add(ms: number, every: number | null, fn: () => void): () => void {
        const timer: Timer = { at: this.elapsed + Math.max(0, ms), every, fn };
        this.timers.add(timer);
        return () => { this.timers.delete(timer); };
    }

    async advance(ms: number): Promise<void> {
        const target = this.elapsed + ms;
        await this.settle();
        for (;;) {
            const next = [...this.timers].filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            this.move(Math.max(0, next.at - this.elapsed));
            if (next.every === null) this.timers.delete(next); else next.at += next.every;
            next.fn();
            await this.settle();
        }
        this.move(target - this.elapsed);
        await this.settle();
    }

    /** 電腦睡眠：時間跳過，計時器沒有執行；醒來後到期的才一起執行 */
    async sleep(ms: number): Promise<void> {
        this.move(ms);
        for (const t of this.timers) if (t.every !== null && t.at < this.elapsed) t.at = this.elapsed;
        await this.advance(0);
    }

    private move(ms: number): void {
        this.elapsed += ms;
        this.wall += ms;
    }
}

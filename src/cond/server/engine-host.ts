// src/cond/server/engine-host.ts — fork：持有核心狀態，保證「先落盤、再採用、再執行」。
//
// 核心每次回傳新狀態與 effects。journal effects 同步寫入並 fsync 成功後才採用新狀態，
// 其餘 effects 才交給伺服器執行；寫入失敗或世代已被取代時進入安全模式，不再寫入與送單。

import type { Core, CoreResult, CoreState } from '../core/contract';
import type { CoreEffect, CoreInput, EngineState, HistoryItem, JournalBody, JournalRecord } from '../core/model';
import { taipei, type Clock } from './clock';
import type { EpochLock } from './epoch';
import { ROTATE_BYTES, type Journal } from './journal';
import type { Logger } from './logger';

const HISTORY_LIMIT = 2_000;
/** 結束超過這麼久的條件不再寫進 snapshot；封存的日誌仍保留 30 天 */
const PRUNE_AFTER_MS = 30 * 86_400_000;

export type SafeReason = 'corrupt' | 'writeFailed' | 'superseded';
export type NonJournalEffect = Exclude<CoreEffect, { type: 'journal' }>;

export interface HostDeps {
    core: Core;
    journal: Journal;
    lock: EpochLock;
    clock: Clock;
    log: Logger;
}

export class EngineHost {
    state: CoreState;
    safeReason: SafeReason | null = null;
    history: HistoryItem[] = [];
    /** 上次寫入的時間，作為重啟缺口的起點 */
    lastRecordAt: number | null = null;
    onEffects: (effects: NonJournalEffect[]) => void = () => undefined;
    private rotatedOn: string | null = null;

    constructor(private readonly deps: HostDeps) {
        this.state = deps.core.initial();
    }

    get engine(): EngineState { return this.state.engine; }
    get rev(): number { return this.deps.journal.seq; }
    get writable(): boolean { return this.safeReason === null; }

    /** 載入並重播；回傳 false 表示進入安全模式（狀態只供查看） */
    boot(bootId: string): boolean {
        const { core, journal, clock, log, lock } = this.deps;
        const loaded = journal.load();
        let corrupt: string | null = loaded.corrupt;
        try {
            if (loaded.snapshot) {
                this.state = core.restore(loaded.snapshot.engine);
                this.history = loaded.snapshot.history;
                this.lastRecordAt = loaded.snapshot.at;
            }
            for (const record of loaded.records) this.replay(record);
        } catch {
            // 檔案完整，但核心認不得內容（版本或順序不對）：同樣不可帶著猜測的狀態繼續
            corrupt ??= 'replay';
        }
        if (corrupt) {
            log.warn('journalCorrupt', { reason: corrupt, seq: journal.seq });
            this.safeReason = 'corrupt';
            return false;
        }
        if (loaded.discardedTail) log.warn('journalTailDiscarded', { seq: journal.seq });
        if (!this.record([{ t: 'epoch', epoch: lock.epoch, bootId }])) return false;
        const now = clock.now();
        return this.apply(core.recover(this.state, now), now);
    }

    private replay(record: JournalRecord): void {
        const next = this.deps.core.applyJournal(this.state, record);
        this.state = { ...next, engine: { ...next.engine, seq: record.seq } };
        this.remember(record);
        this.lastRecordAt = record.at;
    }

    private remember(record: JournalRecord): void {
        const item = this.deps.core.history(record, this.state.engine);
        if (!item) return;
        this.history.push(item);
        if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT);
    }

    private persist(bodies: JournalBody[], at: number): JournalRecord[] | null {
        const { journal, lock } = this.deps;
        if (!this.writable) return null;
        if (!lock.held()) { this.enterSafeMode('superseded'); return null; }
        try {
            const records = journal.append(lock.epoch, at, bodies);
            this.lastRecordAt = at;
            return records;
        } catch {
            this.enterSafeMode('writeFailed');
            return null;
        }
    }

    enterSafeMode(reason: SafeReason): void {
        if (this.safeReason) return;
        this.safeReason = reason;
        this.deps.log.warn('safeMode', { reason });
    }

    step(input: CoreInput): boolean {
        if (!this.writable) return false;
        return this.apply(this.deps.core.step(this.state, input), input.now);
    }

    /** 採用一次核心結果；沒有落盤成功就維持原狀態並回 false。at 必須等於那次呼叫的 now，重播才會得到相同狀態 */
    apply(result: CoreResult, at: number): boolean {
        if (!this.writable) return false;
        const bodies = result.effects.flatMap(e => (e.type === 'journal' ? e.events : []));
        if (bodies.length) {
            const records = this.persist(bodies, at);
            if (!records) return false;
            this.state = { ...result.state, engine: { ...result.state.engine, seq: this.deps.journal.seq } };
            for (const record of records) this.remember(record);
        } else {
            this.state = result.state;
        }
        const effects = result.effects.filter((e): e is NonJournalEffect => e.type !== 'journal');
        if (effects.length) this.onEffects(effects);
        return true;
    }

    /** 伺服器自己產生的紀錄（世代、刪單）：落盤後以 applyJournal 套用到目前狀態 */
    record(bodies: JournalBody[]): boolean {
        const records = this.persist(bodies, this.deps.clock.now());
        if (!records) return false;
        for (const record of records) this.replay(record);
        return true;
    }

    /** 超過大小，或每日收盤後一次 */
    maybeRotate(): void {
        const { journal, clock } = this.deps;
        if (!this.writable || journal.size === 0) return;
        const now = clock.now();
        const { date, minutes } = taipei(now);
        const daily = minutes >= 14 * 60 && this.rotatedOn !== date;
        if (!daily && journal.size <= ROTATE_BYTES) return;
        if (!this.deps.lock.held()) { this.enterSafeMode('superseded'); return; }
        try {
            journal.rotate(prune(this.engine, now), this.history, now);
            if (daily) this.rotatedOn = date;
            this.deps.log.info('journalRotated', { seq: journal.seq });
        } catch {
            this.enterSafeMode('writeFailed');
        }
    }
}

/** 只影響 snapshot：執行中的狀態不變，下次啟動才會少掉這些已結束的條件 */
export function prune(engine: EngineState, now: number): EngineState {
    const intents = Object.values(engine.intents);
    const old = new Set(Object.values(engine.plans)
        .filter(p => ['done', 'expired', 'cancelled'].includes(p.status) && now - p.updatedAt > PRUNE_AFTER_MS)
        .filter(p => !intents.some(i => i.planId === p.id && (i.dispatch === 'unknown' || i.dispatch === 'dispatchStarted'
            || (i.dispatch === 'accepted' && !i.progress.terminal) || (engine.reservations[i.key] && !engine.reservations[i.key]!.released))))
        .map(p => p.id));
    if (!old.size) return engine;
    const keep = <T>(items: Record<string, T>, gone: (key: string, item: T) => boolean): Record<string, T> =>
        Object.fromEntries(Object.entries(items).filter(([key, item]) => !gone(key, item)));
    const goneIntents = new Set(intents.filter(i => old.has(i.planId)).map(i => i.key));
    return {
        ...engine,
        plans: keep(engine.plans, id => old.has(id)),
        intents: keep(engine.intents, key => goneIntents.has(key)),
        reservations: keep(engine.reservations, key => goneIntents.has(key)),
        cancels: keep(engine.cancels, (_key, c) => goneIntents.has(c.intentKey)),
        groups: keep(engine.groups, (_key, g) => g.planIds.every(id => old.has(id))),
    };
}

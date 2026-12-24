// src/mobile/lib/snapshot-feed.ts — 一個面板的快照更新：不訂閱行情，畫面上的商品合成一個請求定時查（股期・權證面板用）
//
// 快照會用掉每日查詢流量，也算在券商每 5 秒 50 次的上限裡，所以：
// - 一次只有一個請求；兩個請求至少隔 GAP_MS；每一檔至少隔 every 才再查。
// - 面板關著、App 在背景時不查。收盤後再查到一次收盤後的結果就停。
// - 失敗就停下來，不自動重試；按［重試］或回到前景才再試一次。回空的先確認流量（confirmEmpty），流量用完由畫面等恢復。
// - 停了很久（STALE_MS）再繼續時，盤中的舊價先拿掉，不當成現在的。

import { matchesSnapshot } from '../../lib/display-book';
import { confirmEmpty, isQuotaUsedText, noRows, quotaMessage } from '../../lib/quote-quota';
import { fetchSnapshots } from '../../lib/shioaji';
import type { ContractInfo } from '../../lib/types/contract';
import type { Answer } from './deriv-prices';
import { inSession } from './price-alert-rules';

export const GAP_MS = 1_000;
const MERGE_MS = 2_000;
export const STALE_MS = 60_000;
/** 收盤後這麼久以內查的，可能還沒有收盤那一筆 */
const CLOSE_GRACE_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 10_000;
/** 一個請求最多幾檔 */
export const BATCH_MAX = 500;

export interface FeedState {
    answers: ReadonlyMap<string, Answer>;
    /** 失敗後停止更新的原因 */
    error: string | null;
    /** 最近一次查到的時間（送出的時刻） */
    askedAt: number | null;
}

interface Bulk { list: ContractInfo[]; done: (ok: boolean) => void }

export type SnapshotFeed = ReturnType<typeof createSnapshotFeed>;

export function createSnapshotFeed() {
    let state: FeedState = { answers: new Map(), error: null, askedAt: null };
    let wanted: readonly ContractInfo[] = [];
    let every = 10_000;
    let active = false;
    let stopped = false;
    let busy = false;
    let lastSent = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let bulk: Bulk | null = null;
    const listeners = new Set<() => void>();
    const set = (next: Partial<FeedState>) => {
        state = { ...state, ...next };
        listeners.forEach(l => l());
    };

    /** 還會有新的成交：盤中，或上次查的時候還沒過收盤 */
    const moving = (c: ContractInfo, asked: number, now: number) => inSession(c, now) || inSession(c, asked - CLOSE_GRACE_MS);
    const dueAt = (c: ContractInfo, now: number): number => {
        const answer = state.answers.get(c.code);
        return !answer ? 0 : moving(c, answer.asked, now) ? answer.asked + every : Infinity;
    };
    const dropStale = (list: readonly ContractInfo[]) => {
        const now = Date.now();
        const old = list.filter(c => {
            const answer = state.answers.get(c.code);
            return answer && now - answer.asked > STALE_MS && moving(c, answer.asked, now);
        });
        if (old.length === 0) return;
        const answers = new Map(state.answers);
        old.forEach(c => answers.delete(c.code));
        set({ answers });
    };
    const endBulk = (ok: boolean) => {
        const done = bulk?.done;
        bulk = null;
        done?.(ok);
    };

    function tick(): void {
        clearTimeout(timer);
        if (stopped || !active || busy || state.error) return;
        const now = Date.now();
        // 還沒有價格的先查，再來是整批的，最後才是更新
        const missing = wanted.filter(c => !state.answers.has(c.code));
        // 差不多時間到期的等到一起查，不拆成好幾個請求
        const first = Math.min(...wanted.map(c => dueAt(c, now)));
        const dueTogether = Math.max(first, ...wanted.map(c => dueAt(c, now)).filter(t => t <= first + MERGE_MS));
        const list = missing.length > 0 ? missing : bulk ? bulk.list : dueTogether <= now ? wanted.filter(c => dueAt(c, now) <= now) : [];
        const wait = lastSent + GAP_MS - now;
        if (list.length > 0 && wait <= 0) {
            void send(list.slice(0, BATCH_MAX), missing.length > 0 ? null : bulk);
            return;
        }
        // 沒有要查的也定時再看：可能剛開盤
        const next = list.length > 0 ? wait : Math.min(every, dueTogether - now);
        timer = setTimeout(tick, Math.max(next, 50));
    }

    async function send(list: readonly ContractInfo[], job: Bulk | null): Promise<void> {
        const asked = Date.now();
        busy = true;
        lastSent = asked;
        let limit: ReturnType<typeof setTimeout> | undefined;
        try {
            const rows = await Promise.race([
                confirmEmpty(fetchSnapshots([...list]), noRows),
                new Promise<never>((_, reject) => { limit = setTimeout(() => reject(new Error('行情查詢太久沒有回應')), REQUEST_TIMEOUT_MS); }),
            ]);
            if (stopped) return;
            const answers = new Map(state.answers);
            for (const c of list) answers.set(c.code, { asked, snapshot: rows.find(s => matchesSnapshot(s, c.code, c.target_code)) ?? null });
            set({ answers, askedAt: asked });
            if (job && job === bulk) endBulk(true);
        } catch (e) {
            if (stopped) return;
            set({ error: quotaMessage(e) ?? '行情沒有查到，已停止更新' });
            endBulk(false);
        } finally {
            clearTimeout(limit);
            busy = false;
            tick();
        }
    }

    return {
        getState: (): FeedState => state,
        subscribe(listener: () => void): () => void {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        /** 畫面上需要的商品，與每一檔多久更新一次 */
        want(list: readonly ContractInfo[], everyMs: number): void {
            wanted = list;
            every = everyMs;
            dropStale(list);
            tick();
        },
        /** 面板開著而且 App 在前景 */
        setActive(next: boolean): void {
            if (next === active) return;
            active = next;
            if (!next) {
                clearTimeout(timer);
                return;
            }
            dropStale(wanted);
            // 回到前景：一般的失敗再試一次；流量用完的等恢復
            if (state.error && !isQuotaUsedText(state.error)) set({ error: null });
            tick();
        },
        retry(): void {
            if (state.error) set({ error: null });
            tick();
        },
        /** 整批查一次（依成交量排序用），最多 BATCH_MAX 檔。沒查到或被新的取代時回 false */
        loadAll(list: readonly ContractInfo[]): Promise<boolean> {
            endBulk(false);
            if (list.length === 0) return Promise.resolve(true);
            if (stopped || state.error || list.length > BATCH_MAX) return Promise.resolve(false);
            return new Promise(resolve => {
                bulk = { list: [...list], done: resolve };
                tick();
            });
        },
        stop(): void {
            stopped = true;
            clearTimeout(timer);
            endBulk(false);
            listeners.clear();
        },
    };
}

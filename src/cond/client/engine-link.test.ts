// 入口顯示期限：連上過 7 天內，或上次讀到的條件還在有效期限內；確定沒有部署時一起清掉
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { engineSeen, hasKnownOpenPlans, noteEngineAbsent, noteEngineContact, noteOpenPlans, resetEngineLinkForTest } from './engine-link';

const DAY = 24 * 3600_000;
const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);
let store: Map<string, string>;
beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
    resetEngineLinkForTest();
});
afterEach(() => { vi.unstubAllGlobals(); resetEngineLinkForTest(); });

it('重新整理後：沒有未結束的條件時 7 天後不顯示；有的話顯示到條件的有效期限', () => {
    noteEngineContact(NOW);
    resetEngineLinkForTest();
    expect(engineSeen(NOW + 6 * DAY)).toBe(true);
    expect(engineSeen(NOW + 8 * DAY)).toBe(false);
    noteOpenPlans(NOW + 30 * DAY);
    resetEngineLinkForTest();
    expect(engineSeen(NOW + 8 * DAY)).toBe(true);
    expect(hasKnownOpenPlans(NOW + 8 * DAY)).toBe(true);
    expect(engineSeen(NOW + 31 * DAY)).toBe(false);
    noteOpenPlans(null);
    resetEngineLinkForTest();
    expect(engineSeen(NOW + 8 * DAY)).toBe(false);
});

it('網站確定沒有條件單伺服器：兩個標記都清掉', () => {
    noteEngineContact(NOW);
    noteOpenPlans(NOW + 30 * DAY);
    resetEngineLinkForTest();
    noteEngineAbsent();
    expect(engineSeen(NOW)).toBe(false);
    expect(store.size).toBe(0);
});

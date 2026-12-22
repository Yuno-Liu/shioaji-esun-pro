// 自選頁裝置偏好：三個開關預設開啟、壞值與不可用的儲存空間退回預設；列大小每個清單各自記住
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getWatchDensity, getWatchLimitRow, getWatchLogo, getWatchSparklineEnabled, resetWatchPrefsForTest,
    setWatchDensity, setWatchLimitRow, setWatchLogo, setWatchSparklineEnabled,
    WATCH_DENSITY_KEY, WATCH_LIMIT_ROW_KEY, WATCH_LOGO_KEY, WATCH_SPARK_KEY,
} from './watch-prefs';

const data = new Map<string, string>();
beforeEach(() => {
    data.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
    resetWatchPrefsForTest();
});
afterEach(() => {
    vi.unstubAllGlobals();
    resetWatchPrefsForTest();
});

describe('開關（迷你走勢、整列填滿、公司標誌）', () => {
    const flags = [
        [WATCH_SPARK_KEY, getWatchSparklineEnabled, setWatchSparklineEnabled],
        [WATCH_LIMIT_ROW_KEY, getWatchLimitRow, setWatchLimitRow],
        [WATCH_LOGO_KEY, getWatchLogo, setWatchLogo],
    ] as const;

    it.each(flags)('%s：預設開；關閉後重新載入仍是關；壞值當作開；各自獨立', (key, get, set) => {
        expect(get()).toBe(true);
        set(false);
        expect(data.get(key)).toBe('0');
        expect(data.size).toBe(1);
        resetWatchPrefsForTest();
        expect(get()).toBe(false);
        data.set(key, '{bad');
        resetWatchPrefsForTest();
        expect(get()).toBe(true);
    });

    it('儲存空間不可用：讀到預設，修改只在本次有效', () => {
        const denied = () => { throw new Error('denied'); };
        vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
        expect(getWatchLogo()).toBe(true);
        setWatchLogo(false);
        setWatchDensity('a', 'compact');
        expect(getWatchLogo()).toBe(false);
        expect(getWatchDensity('a')).toBe('compact');
    });
});

describe('列大小', () => {
    it('每個清單各自記住；沒設定的是標準；改回標準就移除', () => {
        setWatchDensity('a', 'compact');
        setWatchDensity('b', 'large');
        resetWatchPrefsForTest();
        expect(['a', 'b', 'c'].map(getWatchDensity)).toEqual(['compact', 'large', 'standard']);
        setWatchDensity('a', 'standard');
        expect(JSON.parse(data.get(WATCH_DENSITY_KEY)!)).toEqual({ b: 'large' });
    });

    it.each(['not json', '[]', 'null', '"compact"', '{"a":"huge"}', '{"a":1}'])('壞值 %s 當作標準，仍可重新設定', raw => {
        data.set(WATCH_DENSITY_KEY, raw);
        expect(getWatchDensity('a')).toBe('standard');
        setWatchDensity('a', 'large');
        expect(getWatchDensity('a')).toBe('large');
    });

    it('物件原型上的名稱不會被當成設定；沒有清單 id 時不寫入', () => {
        expect(getWatchDensity('constructor')).toBe('standard');
        setWatchDensity('', 'compact');
        expect(data.size).toBe(0);
    });
});

// 匯出 CSV 的交付：支援檔案分享時走 navigator.share（同一個手勢內、不先 await），否則下載；取消不是錯誤
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ saveCsv: vi.fn() }));
vi.mock('../../lib/deals-export', () => ({ saveCsv: m.saveCsv }));
import { deliverCsv, SHARE_ERROR_TEXT } from './csv-share';

const share = vi.fn();
const canShare = vi.fn();
beforeEach(() => {
    vi.clearAllMocks();
    m.saveCsv.mockResolvedValue('a.csv');
    share.mockReset().mockResolvedValue(undefined);
    canShare.mockReset().mockReturnValue(true);
    vi.stubGlobal('navigator', { share, canShare });
});
afterEach(() => { vi.unstubAllGlobals(); });
const send = () => deliverCsv('\uFEFF代碼\r\n', 'a.csv', '匯出');

it('可分享檔案：呼叫當下（同步）就開分享面板，內容保留 BOM，不另外下載', async () => {
    const result = send();
    expect(share).toHaveBeenCalledTimes(1); // 尚未 await：仍在使用者手勢內
    expect(await result).toBe('shared');
    const { files } = share.mock.calls[0]![0] as { files: File[] };
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: 'a.csv', type: 'text/csv' });
    expect([...new Uint8Array(await files[0]!.arrayBuffer())].slice(0, 3)).toEqual([0xef, 0xbb, 0xbf]);
    expect(m.saveCsv).not.toHaveBeenCalled();
});
it.each([
    ['canShare 回 false', () => canShare.mockReturnValue(false)],
    ['canShare 丟錯', () => canShare.mockImplementation(() => { throw new TypeError('x'); })],
    ['沒有 share', () => vi.stubGlobal('navigator', {})],
])('%s：改用下載', async (_n, setup) => {
    setup();
    expect(await send()).toBe('saved');
    expect(m.saveCsv).toHaveBeenCalledExactlyOnceWith('\uFEFF代碼\r\n', 'a.csv', '匯出');
    expect(share).not.toHaveBeenCalled();
});
it('使用者取消分享或存檔：cancelled，不改走下載', async () => {
    share.mockRejectedValue(Object.assign(new Error('Share canceled'), { name: 'AbortError' }));
    expect(await send()).toBe('cancelled');
    expect(m.saveCsv).not.toHaveBeenCalled();
    canShare.mockReturnValue(false);
    m.saveCsv.mockResolvedValue(null);
    expect(await send()).toBe('cancelled');
});
it('分享失敗：照實丟出，不改走下載', async () => {
    share.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    await expect(send()).rejects.toThrow(SHARE_ERROR_TEXT.gesture);
    share.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'InvalidStateError' }));
    await expect(send()).rejects.toThrow(SHARE_ERROR_TEXT.pending);
    share.mockRejectedValueOnce(new Error('壞了'));
    await expect(send()).rejects.toThrow('壞了');
    expect(m.saveCsv).not.toHaveBeenCalled();
});

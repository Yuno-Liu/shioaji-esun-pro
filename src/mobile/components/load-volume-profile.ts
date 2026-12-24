// src/mobile/components/load-volume-profile.ts — 「分價」的延遲載入入口：第一次切到分價才 import。
// 獨立成檔：測試以 vi.mock 這個模組控制載入成功、失敗與重試。
export const loadVolumeProfile = () => import('./volume-profile');

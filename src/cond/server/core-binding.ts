// src/cond/server/core-binding.ts — fork：伺服器唯一匯入核心實作的地方。
//
// 【整合時替換】核心（src/cond/core/index.ts）尚未合併，這裡暫時使用測試用的假核心。
// 合併後把下面兩行換成：
//     export { core } from '../core/index';
//     export const CORE_IS_PLACEHOLDER = false;
// CORE_IS_PLACEHOLDER 為 true 時 main.ts 拒絕以 simulation 模式啟動。

export { fakeCore as core } from '../testing/fake-core';
export const CORE_IS_PLACEHOLDER: boolean = true;

// src/cond/server/core-binding.ts — fork：伺服器唯一匯入核心實作的地方；其他檔案只依賴 contract.ts 的介面。
// （輸入驗證 core/schema.ts 是與瀏覽器共用的純函式，http-api.ts 直接使用。）

export { core } from '../core/index';

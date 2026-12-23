// src/cond/server/bundle-rules.ts — fork：引擎打包內容的檢查，由 vite.engine.config.ts 與測試共用。

/** 產物出現不該有的內容就讓建置失敗，不要等到容器啟動才發現 */
export const FORBIDDEN: readonly [string, RegExp][] = [
    ['react', /\breact(?:-dom)?\/|useSyncExternalStore|react\.(?:element|transitional\.element)/],
    ['localStorage 寫入', /localStorage\s*\.\s*(?:setItem|removeItem|clear)|localStorage\s*\[/],
    ['頂層 window 存取', /^window\s*\./m],
    ['外部套件', /^\s*(?:import|export)[^;'"]*from\s*["'](?!node:)[^"']+["']|\brequire\(\s*["'](?!node:)|\bimport\(\s*["'](?!node:)/m],
];

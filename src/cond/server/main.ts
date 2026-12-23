// src/cond/server/main.ts — fork：條件單引擎的進入點，打包成 dist-engine/main.mjs。

import { systemClock } from './clock';
import { readConfig } from './config';
import { core, CORE_IS_PLACEHOLDER } from './core-binding';
import { Engine } from './engine';
import { ApiServer } from './http-api';
import { consoleLogger } from './logger';

async function main(): Promise<void> {
    // 狀態檔只有自己能讀
    process.umask(0o077);
    const log = consoleLogger();
    const config = readConfig(process.env);
    if (CORE_IS_PLACEHOLDER) {
        if (config.send !== 'off') throw new Error('核心尚未整合，只能以 COND_ENGINE_SEND=off 啟動');
        log.warn('placeholderCore');
    }
    if (!config.token) log.warn('tokenMissing');
    const engine = new Engine({ config, core, clock: systemClock, log });
    const server = new ApiServer(engine);
    await engine.start();
    await server.listen(config.host, config.port);
    log.info('listening', { port: config.port, version: config.version });

    const shutdown = () => {
        void engine.drain().then(() => { engine.stop(); return server.close(); }).then(() => process.exit(0));
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
}

main().catch((error: unknown) => {
    // 只會是設定錯誤、狀態目錄不可寫或埠號被佔用；不含券商資料
    process.stderr.write(`cond-engine 啟動失敗：${error instanceof Error ? error.message : '未知錯誤'}\n`);
    process.exit(1);
});

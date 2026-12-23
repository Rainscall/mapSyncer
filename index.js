#!/usr/bin/env node
import path from 'node:path';
import config from './config.js';
import { createApi } from './src/api.js';
import { createStore } from './src/state.js';
import { openApp } from './src/ui/app.js';

if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('要在终端里打开');
    process.exit(1);
}

const { metadataFilePath, mapPath } = config.files;
try {
    await openApp({
        api: createApi(config.l4d2ListEndpoint),
        store: createStore(metadataFilePath),
        mapPath,
        lockFile: path.join(path.dirname(metadataFilePath), 'lock'),
    });
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
// 连不上后端时, 取消的请求还会占着进程好几秒
process.exit();

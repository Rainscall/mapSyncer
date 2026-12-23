import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function isRunning(pid) {
    if (!pid || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

/** 同一时间只能有一个在同步。@returns {() => void} 放开 */
export function lock(file) {
    mkdirSync(path.dirname(file), { recursive: true });
    for (;;) {
        try {
            writeFileSync(file, String(process.pid), { flag: 'wx' });
            return () => rmSync(file, { force: true });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const pid = Number(readFileSync(file, 'utf8'));
            if (isRunning(pid)) throw new Error(`另一个 mapSyncer 正在同步 (进程 ${pid})`);
            // 上次没有正常退出
            rmSync(file, { force: true });
        }
    }
}

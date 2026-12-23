import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 进程是哪次开机、什么时候启动的。进程号会重复使用, 只看号码会认错。不是 Linux 时是 null */
function startOf(pid) {
    try {
        const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        // 进程名里可能有空格和括号, 从最后一个括号往后数
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return `${boot} ${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
    } catch {
        return null;
    }
}

function isRunning({ pid, start }) {
    if (!pid || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
    } catch (error) {
        if (error.code !== 'EPERM') return false;
    }
    return startOf(pid) === start;
}

function readOwner(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8')) ?? {};
    } catch {
        // 写到一半就断了
        return {};
    }
}

/** 同一时间只能有一个在同步。@returns {() => void} 放开 */
export function lock(file) {
    mkdirSync(path.dirname(file), { recursive: true });
    for (;;) {
        try {
            writeFileSync(file, JSON.stringify({ pid: process.pid, start: startOf(process.pid) }), { flag: 'wx' });
            return () => rmSync(file, { force: true });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const owner = readOwner(file);
            if (isRunning(owner)) throw new Error(`另一个 mapSyncer 正在同步 (进程 ${owner.pid})。确定没有的话, 删掉 ${file} 再试`);
            // 上次没有正常退出
            rmSync(file, { force: true });
        }
    }
}

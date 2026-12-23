// 下载一个 zip: 断了从断的地方接着下, 一个节点不行就换下一个

import { open, rm, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { USER_AGENT } from './api.js';

const ATTEMPTS = 3;
const STALL = 30_000;

/** 接着已经下好的部分, 把剩下的写进 file。@returns {Promise<number>} 从哪里开始下的 */
async function fetchRest(url, file, size, { signal, stall, onProgress }) {
    let start = (await stat(file).catch(() => null))?.size ?? 0;
    if (start > size) start = 0;
    if (start === size) return start;

    // 超过 30 秒没有新数据就算断了
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new Error('太久没有收到数据')), stall);
    let handle;
    try {
        const response = await fetch(url, {
            headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity', ...(start && { Range: `bytes=${start}-` }) },
            signal: AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
        }
        // 不认 Range 的会从头发, 那就从头写
        if (response.status !== 206) start = 0;
        const total = response.status === 206
            ? Number(/^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range'))?.[2])
            : Number(response.headers.get('content-length') ?? size);
        if (total !== size) {
            await response.body?.cancel();
            throw new Error(`文件大小不对, 节点上可能还是旧的`);
        }

        handle = await open(file, start ? 'a' : 'w');
        let done = start;
        onProgress?.(done, size);
        for await (const chunk of response.body) {
            timer.refresh();
            await handle.appendFile(chunk);
            onProgress?.(done += chunk.length, size);
        }
        if (done !== size) throw new Error('下载中断');
        return start;
    } catch (error) {
        if (stalled.signal.aborted) throw stalled.signal.reason;
        throw error;
    } finally {
        clearTimeout(timer);
        await handle?.close();
    }
}

/**
 * @param {ReturnType<import('./api.js').createApi>} api
 * @param {import('./api.js').MapItem} map
 * @param {string} file 已经有一部分时接着下, 失败时留着下次用
 * @param {{ node?: string | null, signal?: AbortSignal, onProgress?: (done: number, total: number) => void }} options
 *   node: 用户选的节点, 没选或者已经没有了就用推荐的
 * @returns {Promise<boolean>} 是不是分几次下、拼起来的
 */
export async function download(api, map, file, { node: chosen, signal, onProgress, stall = STALL, retryDelay = 1000 }) {
    // 每张地图都重新要一次: 管理员可能刚改过节点
    const { nodes, preferred } = await api.nodes(signal);
    const first = nodes.find(node => node.id === chosen) ?? preferred;
    let lastError;
    for (const node of [first, ...nodes.filter(node => node !== first)]) {
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
            const before = (await stat(file).catch(() => null))?.size ?? 0;
            try {
                return await fetchRest(await api.downloadUrl(node, map.objectKey, signal), file, map.size, { signal, stall, onProgress }) > 0;
            } catch (error) {
                signal?.throwIfAborted();
                if (error.code === 'ENOSPC') {
                    await rm(file, { force: true });
                    throw new Error('磁盘空间不够', { cause: error });
                }
                lastError = error;
                // 这次有进展就不算失败, 大文件断很多次也能下完
                const after = (await stat(file).catch(() => null))?.size ?? 0;
                if (after > before) attempt = 0;
                await sleep(retryDelay * (attempt || 1), undefined, { signal });
            }
        }
    }
    throw new Error(`下载失败: ${lastError.cause?.code ?? lastError.message}`, { cause: lastError });
}

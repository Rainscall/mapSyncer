// 把一张地图的 VPK 做成要装的文件: 去掉开服用不到的, 几个合成一个
//
// 只读两遍: 第一遍读各个 VPK 的目录, 排好新文件; 第二遍边解压边写到最终位置, 不留中间文件

import { createReadStream } from 'node:fs';
import { open, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { formatBytes } from './format.js';
import { VpkError, isUnused, keyOf, layout, readVpk } from './vpk.js';

// 游戏是 32 位程序, 现有的地图也没有超过 2 GiB 的 VPK: 合起来更大就分成几个
const MAX_VPK = 2 ** 31 - 1;
const MAX_NAME_BYTES = 200;

/**
 * 一个 VPK: zip 里的, 或者已经在磁盘上的
 * @typedef {{ name: string, size: number, open: () => AsyncIterable<Buffer> }} Source
 */

/** @returns {Promise<Source>} */
export async function fileSource(file) {
    const { size } = await stat(file);
    return { name: path.basename(file), size, open: () => createReadStream(file, { highWaterMark: 1024 * 1024 }) };
}

/** 去掉文件名里不能有的字符, 太长就截断 (ext4 的上限是 255 字节) */
export function safeName(name) {
    const { name: base, ext } = path.parse(name.replace(/[/\\\x00-\x1f]/g, '_'));
    const letters = [...base];
    while (Buffer.byteLength(letters.join('')) > MAX_NAME_BYTES) letters.pop();
    return letters.join('') + ext;
}

/** 几个 VPK 里有同一个文件时, 留排在最后的那个 */
function pickEntries(parts) {
    const owner = new Map();
    for (const part of parts) for (const entry of part.entries) if (!isUnused(entry)) owner.set(keyOf(entry), entry);
    return parts.map(part => ({ ...part, entries: part.entries.filter(entry => owner.get(keyOf(entry)) === entry) }));
}

/** 按顺序装, 装不下就另起一个 */
function groupParts(parts, limit) {
    const groups = [];
    let used = Infinity;
    for (const part of parts) {
        const { size } = layout([part]);
        if (used + size > limit) {
            groups.push([]);
            used = 0;
        }
        groups.at(-1).push(part);
        used += size;
    }
    return groups;
}

/**
 * @param {Source[]} sources
 * @param {string} mergedName 合并之后的文件名
 * @returns {Promise<{ name: string, size: number, head: Buffer | null, copies: Map<Source, object[]> }[]>} 要写的文件
 */
export async function planOutputs(sources, mergedName, limit = MAX_VPK) {
    const parts = [];
    const raw = [];
    for (const source of sources) {
        try {
            parts.push({ source, ...await readVpk(source) });
        } catch (error) {
            if (!(error instanceof VpkError)) throw error;
            raw.push(source);
        }
    }

    const { name: base, ext } = path.parse(mergedName);
    const groups = groupParts(pickEntries(parts).filter(part => part.entries.length), limit);
    const outputs = groups.map((group, index) => {
        const { head, copies, size } = layout(group);
        const merged = safeName(index ? `${base} ${index + 1}${ext}` : mergedName);
        return {
            name: parts.length === 1 ? safeName(parts[0].source.name) : merged,
            size,
            head,
            copies: new Map(group.map((part, i) => [part.source, copies[i]])),
        };
    });
    // 处理不了的原样装, 不影响其他的
    for (const source of raw) {
        outputs.push({
            name: safeName(source.name),
            size: source.size,
            head: null,
            copies: new Map([[source, [{ from: 0, to: source.size, at: 0 }]]]),
        });
    }

    const names = new Set(outputs.map(output => output.name.toLowerCase()));
    if (names.size < outputs.length) throw new Error('压缩包里有同名的 VPK');
    return outputs;
}

async function writeAll(handle, chunk, position) {
    for (let done = 0; done < chunk.length; ) {
        done += (await handle.write(chunk, done, chunk.length - done, position + done)).bytesWritten;
    }
}

/** 从头到尾读一遍, 把要的几段写到新位置 */
async function copyRanges(source, ranges, handle, onRead) {
    let position = 0;
    let next = 0;
    for await (const chunk of source.open()) {
        const end = position + chunk.length;
        for (; next < ranges.length && ranges[next].from < end; next++) {
            const { from, to, at } = ranges[next];
            const start = Math.max(from, position);
            const stop = Math.min(to, end);
            await writeAll(handle, chunk.subarray(start - position, stop - position), at + start - from);
            if (to > end) break;
        }
        position = end;
        onRead(chunk.length);
    }
    if (next < ranges.length) throw new Error(`${source.name} 不完整`);
}

export async function requireSpace(directory, bytes) {
    const { bavail, bsize } = await statfs(directory);
    const missing = bytes - bavail * bsize;
    if (missing > 0) throw new Error(`磁盘空间不够, 还差 ${formatBytes(missing)}`);
}

/**
 * @param {Source[]} sources
 * @param {{ directory: string, mergedName: string, limit?: number, signal?: AbortSignal, onProgress?: (done: number, total: number) => void }} options
 *   directory: 做好的文件放在这里, 出错时里面可能有半截的, 由调用方清理
 * @returns {Promise<{ name: string, file: string, size: number }[]>} name 是要装成的文件名
 */
export async function pack(sources, { directory, mergedName, limit, signal, onProgress }) {
    const outputs = await planOutputs(sources, mergedName, limit);
    await requireSpace(directory, outputs.reduce((sum, output) => sum + output.size, 0));

    const total = sources.reduce((sum, source) => sum + source.size, 0);
    let done = 0;
    const onRead = bytes => {
        signal?.throwIfAborted();
        onProgress?.(done += bytes, total);
    };

    const files = [];
    // 要去掉的部分也读一遍: 读到最后才能核对 zip 的校验值
    const unread = new Set(sources);
    for (const [index, output] of outputs.entries()) {
        const file = path.join(directory, `${index}.tmp`);
        const handle = await open(file, 'w');
        try {
            if (output.head) await writeAll(handle, output.head, 0);
            for (const [source, ranges] of output.copies) {
                await copyRanges(source, ranges, handle, onRead);
                unread.delete(source);
            }
            await handle.sync();
        } finally {
            await handle.close();
        }
        files.push({ name: output.name, file, size: output.size });
    }
    for (const source of unread) for await (const chunk of source.open()) onRead(chunk.length);
    return files;
}

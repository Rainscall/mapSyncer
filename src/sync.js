// 让服务器上的地图和选择的一致: 去掉不要的, 补压旧版没压缩成的, 再下载新的和有更新的。
// 一张失败不影响其他的

import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { download } from './download.js';
import { nameOf } from './format.js';
import { lock } from './lock.js';
import { fileSource, pack, requireSpace, safeName } from './pack.js';
import { VpkError, crcOf, isUnused, keyOf, readVpk } from './vpk.js';
import { ZipError, listVpks, openEntry } from './zip.js';

/**
 * @typedef {import('./api.js').MapItem} MapItem
 * @typedef {'none' | 'installed' | 'update' | 'broken' | 'delisted'} MapStatus
 *   broken: 装过, 但是文件不见了或者装到一半; delisted: 装着, 但是后端的列表里已经没有
 */

/** 目录写错的话, 地图会装到一个游戏看不到的地方 */
export function checkMapPath(mapPath) {
    if (!existsSync(path.dirname(mapPath))) throw new Error(`找不到 ${path.dirname(mapPath)}, 请检查 config.js 里的 mapPath`);
}

/** @returns {MapStatus} */
export function statusOf(state, map, mapPath) {
    const installed = state.installed[map.installKey];
    if (!installed) return 'none';
    if (!installed.versionTag || installed.files.some(file => !existsSync(path.join(mapPath, file)))) return 'broken';
    return installed.versionTag === map.versionTag ? 'installed' : 'update';
}

/**
 * @param {import('./state.js').State} state
 * @param {MapItem[]} maps
 * @returns {{ download: MapItem[], remove: string[], repack: string[], delisted: string[] }}
 *   delisted: 还选着、但是后端已经没有的。文件留着, 不自动删: 分不清是下架还是列表出了问题
 */
export function planSync(state, maps, mapPath) {
    const listed = new Set(maps.map(map => map.installKey));
    const selected = new Set(state.selected);
    const keys = Object.keys(state.installed);
    const kept = keys.filter(key => selected.has(key));
    const toDownload = maps.filter(map => selected.has(map.installKey) && statusOf(state, map, mapPath) !== 'installed');
    const downloading = new Set(toDownload.map(map => map.installKey));
    return {
        download: toDownload,
        remove: keys.filter(key => !selected.has(key)),
        repack: kept.filter(key => !state.installed[key].packed && !downloading.has(key)),
        delisted: kept.filter(key => !listed.has(key)),
    };
}

/** 有没有名字和内容都一样的: 旧版合并失败后留在外面的分卷, 合并后的文件里已经有了 */
async function isLeftover(file, original) {
    try {
        const crcs = new Map((await readVpk(original)).entries.map(entry => [keyOf(entry), crcOf(entry)]));
        const { entries } = await readVpk(await fileSource(file));
        return entries.length > 0 && entries.every(entry => crcs.get(keyOf(entry)) === crcOf(entry));
    } catch (error) {
        if (error instanceof VpkError) return false;
        throw error;
    }
}

/**
 * @param {{
 *   api: ReturnType<import('./api.js').createApi>,
 *   store: ReturnType<import('./state.js').createStore>,
 *   mapPath: string,
 *   lockFile: string,
 *   signal?: AbortSignal,
 *   report?: (event: SyncEvent) => void,
 *   retryDelay?: number,
 * }} options
 *
 * @typedef {{ type: 'plan', download: number, bytes: number, remove: number, repack: number }
 *   | { type: 'progress', name: string, step: 'download' | 'pack' | 'repack', index: number, count: number, done: number, total: number }
 *   | { type: 'done', name: string, action: 'install' | 'update' | 'repack' | 'remove', before?: number, after?: number }
 *   | { type: 'failed', name: string, error: Error }} SyncEvent
 *
 * @returns {Promise<{ installed: number, updated: number, removed: number, repacked: number, saved: number,
 *   failed: { name: string, error: Error }[] }>}
 */
export async function sync({ api, store, mapPath, lockFile, signal, report = () => {}, retryDelay }) {
    checkMapPath(mapPath);
    const unlock = lock(lockFile);
    // 和地图放在同一个磁盘, 做好的文件改个名就能装上
    const workPath = path.join(mapPath, '.mapsyncer');
    const stagePath = path.join(workPath, 'stage');
    const result = { installed: 0, updated: 0, removed: 0, repacked: 0, saved: 0, failed: [] };

    /** 别的地图装的文件 */
    const filesOfOthers = key => new Set(Object.entries(store.read().installed).flatMap(([other, { files }]) => (other === key ? [] : files)));

    async function removeFiles(key, files) {
        const others = filesOfOthers(key);
        for (const file of files) if (!others.has(file)) await rm(path.join(mapPath, file), { force: true });
    }

    /** 换成新文件: 新的全部就位之后才删旧的 */
    async function install(key, record, files) {
        const old = store.read().installed[key]?.files ?? [];
        const others = filesOfOthers(key);
        const names = files.map(({ name }) => {
            if (!others.has(name)) return name;
            const { name: base, ext } = path.parse(name);
            return safeName(`${base} (${createHash('sha256').update(key).digest('hex').slice(0, 8)})${ext}`);
        });
        // 先记下来再动文件: 中途断了, 下次会重装, 也知道哪些文件要清理
        store.update(state => {
            state.installed[key] = { ...record, versionTag: null, files: [...new Set([...old, ...names])] };
        });
        for (const [index, { file }] of files.entries()) await rename(file, path.join(mapPath, names[index]));
        await removeFiles(key, old.filter(name => !names.includes(name)));
        store.update(state => {
            state.installed[key] = { ...record, files: names, packed: true };
        });
        return names;
    }

    async function emptyStage() {
        await rm(stagePath, { recursive: true, force: true });
        await mkdir(stagePath, { recursive: true });
    }

    async function remove(key) {
        const { name, files } = store.read().installed[key];
        await removeFiles(key, files);
        store.update(state => delete state.installed[key]);
        result.removed++;
        report({ type: 'done', name, action: 'remove' });
    }

    /** 旧版遇到中文文件名会放弃压缩, 更早的版本不合并。直接用磁盘上的文件补做, 不用重新下载 */
    async function repack(key, position) {
        const record = store.read().installed[key];
        const markPacked = () => store.update(state => {
            state.installed[key].packed = true;
        });
        if (!record.versionTag || record.files.some(file => !existsSync(path.join(mapPath, file)))) return;

        const sources = await Promise.all(record.files.map(file => fileSource(path.join(mapPath, file))));
        const readable = [];
        for (const source of sources) {
            try {
                readable.push(await readVpk(source));
            } catch (error) {
                if (!(error instanceof VpkError)) throw error;
            }
        }
        if (readable.length < 2 && !readable.some(({ entries }) => entries.some(isUnused))) return markPacked();

        await emptyStage();
        const files = await pack(sources, {
            directory: stagePath,
            mergedName: `[merged]${record.name}.vpk`,
            signal,
            onProgress: (done, total) => report({ type: 'progress', name: record.name, step: 'repack', ...position, done, total }),
        });
        const { packed, ...rest } = record;
        await install(key, rest, files);
        const before = sources.reduce((sum, source) => sum + source.size, 0);
        const after = files.reduce((sum, file) => sum + file.size, 0);
        result.repacked++;
        result.saved += before - after;
        report({ type: 'done', name: record.name, action: 'repack', before, after });
    }

    const partName = map => `${map.id}-${createHash('sha256').update(map.versionTag).digest('hex').slice(0, 16)}.zip`;

    async function fetchAndInstall(map, position) {
        const name = nameOf(map);
        const zip = path.join(workPath, partName(map));
        const onProgress = step => (done, total) => report({ type: 'progress', name, step, ...position, done, total });
        const have = (await stat(zip).catch(() => null))?.size ?? 0;
        await requireSpace(workPath, map.size - have);
        await download(api, map, zip, { node: store.read().node, signal, onProgress: onProgress('download'), retryDelay });

        let files;
        let sources;
        try {
            const vpks = await listVpks(zip);
            if (!vpks.length) throw new ZipError('压缩包里没有 VPK');
            sources = vpks.map(entry => ({ name: entry.name, size: entry.size, open: () => openEntry(zip, entry) }));
            await emptyStage();
            files = await pack(sources, {
                directory: stagePath,
                mergedName: `[merged]${path.posix.basename(map.objectKey).replace(/^【Map】|\.zip$/gi, '')}.vpk`,
                signal,
                onProgress: onProgress('pack'),
            });
        } catch (error) {
            // 下来的包是坏的, 留着也没用
            if (error instanceof ZipError) await rm(zip, { force: true });
            throw error;
        }

        const updating = Boolean(store.read().installed[map.installKey]);
        const names = await install(map.installKey, { name, versionTag: map.versionTag }, files);

        const inUse = new Set([...names, ...filesOfOthers(map.installKey)]);
        for (const source of sources) {
            const file = path.join(mapPath, safeName(source.name));
            if (!inUse.has(safeName(source.name)) && existsSync(file) && await isLeftover(file, source)) await rm(file);
        }
        await rm(zip, { force: true });

        const before = sources.reduce((sum, source) => sum + source.size, 0);
        const after = files.reduce((sum, file) => sum + file.size, 0);
        result[updating ? 'updated' : 'installed']++;
        result.saved += before - after;
        report({ type: 'done', name, action: updating ? 'update' : 'install', before, after });
    }

    /** 坏了的包重新下一次: 可能是接着上次的下, 两次拼到一起对不上 */
    async function retryBadZip(map, position) {
        try {
            await fetchAndInstall(map, position);
        } catch (error) {
            if (!(error instanceof ZipError)) throw error;
            await fetchAndInstall(map, position);
        }
    }

    async function attempt(name, task) {
        signal?.throwIfAborted();
        try {
            await task();
        } catch (error) {
            signal?.throwIfAborted();
            result.failed.push({ name, error });
            report({ type: 'failed', name, error });
        }
    }

    try {
        const maps = await api.maps(signal);
        await mkdir(workPath, { recursive: true });
        const plan = planSync(store.read(), maps, mapPath);
        const { installed } = store.read();
        report({
            type: 'plan',
            download: plan.download.length,
            bytes: plan.download.reduce((sum, map) => sum + map.size, 0),
            remove: plan.remove.length,
            repack: plan.repack.length,
        });

        // 上次没下完、这次用不到了的
        const wanted = new Set(plan.download.map(partName));
        for (const file of await readdir(workPath)) if (!wanted.has(file)) await rm(path.join(workPath, file), { recursive: true, force: true });

        // 先做能腾出空间的
        for (const key of plan.remove) await attempt(installed[key].name, () => remove(key));
        for (const [index, key] of plan.repack.entries()) {
            await attempt(installed[key].name, () => repack(key, { index: index + 1, count: plan.repack.length }));
        }
        for (const [index, map] of plan.download.entries()) {
            await attempt(nameOf(map), () => retryBadZip(map, { index: index + 1, count: plan.download.length }));
        }
        return result;
    } finally {
        await rm(stagePath, { recursive: true, force: true });
        // 没有要接着下的就不留空目录
        if (existsSync(workPath) && !(await readdir(workPath)).length) await rm(workPath, { recursive: true, force: true });
        unlock();
    }
}

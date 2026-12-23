// 选了哪些地图、装了哪些文件, 存在 metadata.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} Installed
 * @property {string} name
 * @property {string | null} versionTag  null: 装到一半, 或者不知道是哪个版本
 * @property {string[]} files
 * @property {boolean} [packed]          已经按现在的方法压缩过; 从旧版转过来的没有
 *
 * @typedef {object} State
 * @property {2} version
 * @property {string | null} node        选的下载节点, null 是自动
 * @property {string[]} selected         要装的地图, installKey
 * @property {Record<string, Installed>} installed 键是 installKey
 */

/** @returns {State} */
const emptyState = () => ({ version: 2, node: null, selected: [], installed: {} });

/** 旧版 (1.x) 的记录。以前的 ETag 去掉引号就是现在的 versionTag, 不用重新下载 */
export function migrate({ required_map_keys: required = [], downloaded_maps: downloaded = [], s3Endpoint }) {
    const state = emptyState();
    state.selected = [...new Set([...required, ...downloaded.map(map => map.key)])];
    // 其余两个节点: CN 是以前的默认值, HK 已经没有了, 都改成自动
    if (s3Endpoint === 'US') state.node = 'r2';
    for (const { key, ETag, extractedFiles = [] } of downloaded) {
        state.installed[key] = {
            name: key.replace(/^maps\/(【Map】)?/, '').replace(/\.zip$/i, ''),
            versionTag: ETag?.replaceAll('"', '') || null,
            files: extractedFiles,
        };
    }
    return state;
}

export function createStore(file) {
    function write(state) {
        mkdirSync(path.dirname(file), { recursive: true });
        // 先写到旁边再改名: 写到一半断电也不会丢记录
        writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
        renameSync(`${file}.tmp`, file);
    }

    /** @returns {State} */
    function read() {
        if (!existsSync(file)) return emptyState();
        let data;
        try {
            data = JSON.parse(readFileSync(file, 'utf8'));
        } catch (error) {
            throw new Error(`读不了安装记录 ${file}: ${error.message}`, { cause: error });
        }
        if (data.version === 2) return data;
        if (data.version) throw new Error(`安装记录 ${file} 是更新的版本写的, 请先升级 mapSyncer`);
        copyFileSync(file, path.join(path.dirname(file), 'metadata.v1.json'));
        const state = migrate(data);
        write(state);
        return state;
    }

    return {
        read,
        /** 每次都重新读再改, 不会盖掉别处刚写的 */
        update(change) {
            const state = read();
            change(state);
            write(state);
            return state;
        },
    };
}

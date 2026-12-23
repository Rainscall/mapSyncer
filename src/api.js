// 向 L4D2List 后端要地图列表、下载节点和下载地址

import { createHash } from 'node:crypto';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';

const TIMEOUT = 30_000;
const ATTEMPTS = 3;
export const USER_AGENT = 'MapSyncer';

/**
 * @typedef {object} MapItem
 * @property {number} id
 * @property {string} installKey  一张地图永远不变, 安装记录用它认地图
 * @property {string} versionTag  和安装记录里的不同就是有更新
 * @property {string} objectKey
 * @property {number} size        压缩包的大小
 * @property {string | null} translatedName
 * @property {string} originalName
 * @property {string} search
 *
 * @typedef {{ id: string, geo: string | null, location: string | null, desc: string | null, baseUrl: string | null, powRequired: boolean }} Node
 */

/** 算出满足难度的 nonce。每算一批让出一次, 不卡界面 */
async function solve(salt, difficulty, signal) {
    const target = '0'.repeat(difficulty);
    for (let nonce = 0; ; nonce++) {
        if (createHash('sha3-512').update(`${salt}:${nonce}`).digest('hex').startsWith(target)) return nonce;
        if (nonce % 5000 === 4999) await nextTurn(undefined, { signal });
    }
}

/** 按访客所在的地区推荐: 先找这个地区的, 再找给其余地区的, 都没有就用第一个 */
export function preferredNode(nodes, geo) {
    return nodes.find(node => geo && node.geo === geo) ?? nodes.find(node => node.geo === 'default') ?? nodes[0];
}

export function createApi(endpoint, { retryDelay = 1000 } = {}) {
    async function request(path, { body, signal } = {}) {
        for (let attempt = 1; ; attempt++) {
            const timeout = AbortSignal.timeout(TIMEOUT);
            try {
                const response = await fetch(endpoint + path, {
                    method: body ? 'POST' : 'GET',
                    headers: { 'User-Agent': USER_AGENT, ...(body && { 'Content-Type': 'application/json' }) },
                    body: body && JSON.stringify(body),
                    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return { ...await response.json(), headers: response.headers };
            } catch (error) {
                signal?.throwIfAborted();
                if (attempt === ATTEMPTS) throw new Error(`连不上后端 (${error.cause?.code ?? error.message})`, { cause: error });
                await sleep(retryDelay * attempt, undefined, { signal });
            }
        }
    }

    return {
        /** @returns {Promise<MapItem[]>} 已发布的地图, 最近更新的在前 */
        async maps(signal) {
            const { status, message } = await request('/maps', { signal });
            if (status !== 'SUCCESS' || !Array.isArray(message?.maps)) throw new Error(`地图列表加载失败 (${status})`);
            return message.maps;
        },

        /** @returns {Promise<{ nodes: Node[], preferred: Node }>} */
        async nodes(signal) {
            const { status, message, headers } = await request('/storage/nodes', { signal });
            if (status !== 'SUCCESS') throw new Error(`下载节点加载失败 (${status})`);
            if (!message.length) throw new Error('暂时没有可用的下载节点');
            return { nodes: message, preferred: preferredNode(message, headers.get('x-client-geo')) };
        },

        /** 公开的节点直接拼地址, 其余的要后端签一个 10 分钟有效的 */
        async downloadUrl(node, key, signal) {
            if (node.baseUrl) return `${node.baseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;

            let proof = {};
            if (node.powRequired) {
                const { status, message } = await request('/pow/generate', { body: { service: 'generateGetSignedUrl' }, signal });
                if (status !== 'SUCCESS') throw new Error(`安全检查失败 (${status})`);
                proof = { salt: message.salt, nonce: await solve(message.salt, message.difficulty, signal) };
            }
            const { status, message } = await request('/storage/generateSignedUrl/get', { body: { key, node: node.id, ...proof }, signal });
            if (status === 'NOT FOUND') throw new Error('地图已下架, 或者下载节点刚改过');
            if (status !== 'SUCCESS') throw new Error(`拿不到下载地址 (${status})`);
            return message;
        },
    };
}

// powClient.mjs
import { createSHA3 } from 'hash-wasm';
import config from './config.js';

/**
 * 验证给定的 salt + nonce 是否满足 difficulty 要求
 * @param {string} salt - 服务端下发的挑战字符串
 * @param {number} nonce - 客户端计算得出的随机数
 * @param {number} difficulty - 前导零个数（默认 4）
 * @returns {Promise<boolean>}
 */
export async function verifyProof(salt, nonce, difficulty = 4) {
    const hasher = await createSHA3(512);
    const target = '0'.repeat(difficulty);

    const encoder = new TextEncoder();
    const data = encoder.encode(`${salt}:${nonce}`);

    hasher.update(data);
    const hashHex = hasher.digest(); // hash-wasm 返回小写 hex 字符串

    return hashHex.startsWith(target);
}

/**
 * 单线程计算满足 difficulty 的 nonce（参考浏览器端逻辑）
 * @param {string} salt - 挑战字符串
 * @param {number} difficulty - 前导零个数（默认 4）
 * @param {number} [startNonce=0] - 起始 nonce（用于多 worker 并行，此处单线程从 0 开始）
 * @returns {Promise<{ hash: string, nonce: number }>}
 */
export async function computeProof(salt, difficulty = 4, startNonce = 0) {
    const hasher = await createSHA3(512);
    const target = '0'.repeat(difficulty);
    const encoder = new TextEncoder();

    let nonce = startNonce;
    const prefix = `${salt}:`;

    while (true) {
        hasher.init();
        hasher.update(encoder.encode(prefix + nonce.toString()));
        const hashHex = hasher.digest();

        if (hashHex.startsWith(target)) {
            return { hash: hashHex, nonce };
        }
        nonce++;
    }
}

/**
 * 从服务端获取挑战并计算 proof（对应浏览器端的 requestProofOfWork）
 * @param {string} service - 服务标识（例如 "login"）
 * @returns {Promise<{ salt: string, nonce: number }>}
 */
export async function requestProofOfWork(service) {
    const response = await fetch(`${config.l4d2ListEndpoint}/pow/generate`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'MapSyncer',
        },
        body: JSON.stringify({ service }),
    });
    const req = await response.json();

    const { salt, difficulty } = req.message;
    const proof = await computeProof(salt, difficulty);

    return { salt, nonce: proof.nonce };
}

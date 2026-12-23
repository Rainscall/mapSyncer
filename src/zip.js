// 读下载好的 zip: 先看结尾的目录, 再按需打开里面的文件。支持存储和 deflate, 不支持 ZIP64、加密

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATE = 8;
const CHUNK = 1024 * 1024;

/** 这个包装不了 */
export class ZipError extends Error {
    name = 'ZipError';
}

/** 包坏了: 可能是下载出了问题, 重新下也许就好了 */
export class DamagedZipError extends ZipError {
    name = 'DamagedZipError';
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const gbk = new TextDecoder('gbk');

// 中文 Windows 自带的压缩写的是 GBK, 也没有标记
function decodeName(bytes) {
    try {
        return utf8.decode(bytes);
    } catch {
        return gbk.decode(bytes);
    }
}

async function readAt(handle, position, length) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead < length) throw new DamagedZipError('zip 不完整');
    return buffer;
}

/**
 * @typedef {object} ZipEntry
 * @property {string} name  文件名, 不含目录
 * @property {number} size  解压后的大小
 */

/**
 * 包里的 VPK。放在子目录里的也算; macOS 打包时附带的 __MACOSX 和 ._ 开头的不是 VPK
 * @returns {Promise<ZipEntry[]>}
 */
export async function listVpks(file) {
    const handle = await open(file);
    try {
        const { size } = await handle.stat();
        // 目录结尾在最后, 后面可能还有一段不超过 64 KB 的注释
        const tail = await readAt(handle, Math.max(0, size - 22 - 0xffff), Math.min(size, 22 + 0xffff));
        let end = tail.length - 22;
        while (end >= 0 && tail.readUInt32LE(end) !== END_OF_DIRECTORY) end--;
        if (end < 0) throw new DamagedZipError('不是 zip 文件');

        const count = tail.readUInt16LE(end + 10);
        const directorySize = tail.readUInt32LE(end + 12);
        const directoryOffset = tail.readUInt32LE(end + 16);
        if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw new ZipError('不支持 ZIP64');
        if (directoryOffset + directorySize > size) throw new DamagedZipError('zip 不完整');
        const directory = await readAt(handle, directoryOffset, directorySize);

        const vpks = [];
        for (let i = 0, pos = 0; i < count; i++) {
            if (pos + 46 > directory.length || directory.readUInt32LE(pos) !== DIRECTORY_ENTRY) throw new DamagedZipError('zip 目录损坏');
            const nameEnd = pos + 46 + directory.readUInt16LE(pos + 28);
            const path = decodeName(directory.subarray(pos + 46, nameEnd)).replaceAll('\\', '/');
            const name = path.slice(path.lastIndexOf('/') + 1);
            if (/\.vpk$/i.test(name) && !name.startsWith('._') && !/^__MACOSX\//i.test(path)) {
                vpks.push({
                    name,
                    encrypted: Boolean(directory.readUInt16LE(pos + 8) & 1),
                    method: directory.readUInt16LE(pos + 10),
                    crc: directory.readUInt32LE(pos + 16),
                    compressedSize: directory.readUInt32LE(pos + 20),
                    size: directory.readUInt32LE(pos + 24),
                    localOffset: directory.readUInt32LE(pos + 42),
                });
            }
            pos = nameEnd + directory.readUInt16LE(pos + 30) + directory.readUInt16LE(pos + 32);
        }
        return vpks;
    } finally {
        await handle.close();
    }
}

/** 解压一个文件。读到最后会核对大小和 CRC, 对不上就抛 DamagedZipError; 中途不要了直接停下就行 */
export async function* openEntry(file, entry) {
    if (entry.encrypted) throw new ZipError('不支持加密的 zip');
    if (entry.method !== STORED && entry.method !== DEFLATE) throw new ZipError('不支持的压缩方式');

    const handle = await open(file);
    let header;
    try {
        header = await readAt(handle, entry.localOffset, 30);
    } finally {
        await handle.close();
    }
    if (header.readUInt32LE(0) !== LOCAL_HEADER) throw new DamagedZipError('zip 已损坏');

    let size = 0;
    let crc = 0;
    if (entry.compressedSize) {
        const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        const raw = createReadStream(file, { start, end: start + entry.compressedSize - 1, highWaterMark: CHUNK });
        // 读文件出错时 pipeline 会让 inflate 带着同一个错误停下, 下面的循环就能收到
        const stream = entry.method === DEFLATE ? pipeline(raw, createInflateRaw({ chunkSize: CHUNK }), () => {}) : raw;
        try {
            for await (const chunk of stream) {
                size += chunk.length;
                if (size > entry.size) break;
                crc = crc32(chunk, crc);
                yield chunk;
            }
        } catch (error) {
            if (error.code?.startsWith('Z_')) throw new DamagedZipError('zip 已损坏', { cause: error });
            throw error;
        }
    }
    if (size !== entry.size || crc !== entry.crc) throw new DamagedZipError('zip 已损坏: 内容和校验值对不上');
}

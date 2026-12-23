// 单文件 VPK v1 的目录树: 读出来, 去掉开服用不到的文件, 几个 VPK 合成一个
//
// 名字一律按字节对待 (latin1 一个字节对一个字符), 不解码再编码: GBK 之类的文件名才不会被改坏

const SIGNATURE = 0x55aa1234;
const ARCHIVE_SELF = 0x7fff;
const TERMINATOR = 0xffff;
const RECORD_SIZE = 18;
const HEADER_SIZE = 12;
// 真实的目录树不到 1 MB, 比这还大的当作坏包, 免得按它自己报的大小去分配内存
const MAX_TREE = 64 * 1024 * 1024;

/** 专用服务器不渲染也不放声音: 贴图、音频, 以及地图源文件 (和网页端打包时去掉的一致) */
const SERVER_UNUSED = new Set(['vtf', 'wav', 'mp3', 'vmf', 'vmx']);

/** 处理不了的 VPK: v2、分卷或者损坏。这样的原样使用 */
export class VpkError extends Error {
    name = 'VpkError';
}

export class DamagedVpkError extends VpkError {
    name = 'DamagedVpkError';
}

/**
 * @typedef {object} VpkEntry
 * @property {string} extension
 * @property {string} folder
 * @property {string} name
 * @property {Buffer} record  18 字节的记录加上 preload
 * @property {number} offset  在数据区里的位置
 * @property {number} length
 */

export const isUnused = entry => SERVER_UNUSED.has(entry.extension.toLowerCase());

/** 文件路径, 只把 ASCII 字母转成小写: 整个转会把 GBK 的字节也改掉, 不同的名字就成了同名 */
export const keyOf = ({ extension, folder, name }) =>
    `${folder}/${name}.${extension}`.replace(/[A-Z]+/g, letters => letters.toLowerCase());

export const crcOf = entry => entry.record.readUInt32LE(0);

/** 数据区从哪里开始 (文件头 + 目录树) */
function dataStartOf(head, size) {
    if (head.readUInt32LE(0) !== SIGNATURE) throw new DamagedVpkError('不是 VPK 文件');
    if (head.readUInt32LE(4) !== 1) throw new VpkError(`不支持 v${head.readUInt32LE(4)} 的 VPK`);
    const treeSize = head.readUInt32LE(8);
    if (treeSize > MAX_TREE || HEADER_SIZE + treeSize > size) throw new DamagedVpkError('VPK 目录损坏');
    return HEADER_SIZE + treeSize;
}

/** @returns {VpkEntry[]} */
export function parseTree(tree, dataSize) {
    let pos = 0;
    const text = () => {
        const end = tree.indexOf(0, pos);
        if (end < 0) throw new DamagedVpkError('VPK 目录损坏');
        const value = tree.toString('latin1', pos, end);
        pos = end + 1;
        return value;
    };

    const entries = [];
    for (let extension; (extension = text()); ) {
        for (let folder; (folder = text()); ) {
            for (let name; (name = text()); ) {
                if (pos + RECORD_SIZE > tree.length) throw new DamagedVpkError('VPK 目录损坏');
                const end = pos + RECORD_SIZE + tree.readUInt16LE(pos + 4);
                const archive = tree.readUInt16LE(pos + 6);
                const offset = tree.readUInt32LE(pos + 8);
                const length = tree.readUInt32LE(pos + 12);
                if (tree.readUInt16LE(pos + 16) !== TERMINATOR || end > tree.length) throw new DamagedVpkError('VPK 目录损坏');
                if (length && archive !== ARCHIVE_SELF) throw new VpkError('不支持分卷的 VPK');
                if (length && offset + length > dataSize) throw new DamagedVpkError('VPK 不完整');
                entries.push({ extension, folder, name, record: tree.subarray(pos, end), offset, length });
                pos = end;
            }
        }
    }
    return entries;
}

/**
 * 从头读一个 VPK, 读完目录就停
 * @param {{ size: number, open: () => AsyncIterable<Buffer> }} source
 * @returns {Promise<{ entries: VpkEntry[], dataStart: number }>}
 */
export async function readVpk(source) {
    if (source.size < HEADER_SIZE) throw new DamagedVpkError('不是 VPK 文件');
    let head = Buffer.alloc(0);
    let dataStart = null;
    const pending = [];
    let length = 0;
    for await (const chunk of source.open()) {
        pending.push(chunk);
        length += chunk.length;
        if (length < (dataStart ?? HEADER_SIZE)) continue;
        head = Buffer.concat(pending.splice(0));
        pending.push(head);
        dataStart ??= dataStartOf(head, source.size);
        if (length >= dataStart) break;
    }
    if (dataStart === null || length < dataStart) throw new DamagedVpkError('VPK 不完整');
    return { entries: parseTree(head.subarray(HEADER_SIZE, dataStart), source.size - dataStart), dataStart };
}

/**
 * 安排新 VPK 里的位置: 目录树怎么写, 每个原 VPK 的哪几段搬到哪里
 * @param {{ entries: VpkEntry[], dataStart: number }[]} parts 要留下的文件
 * @returns {{ head: Buffer, copies: { from: number, to: number, at: number }[][], size: number }}
 *   copies 和 parts 一一对应, 按 from 排好、互不重叠; from、to 是原文件里的位置, at 是新文件里的位置
 */
export function layout(parts) {
    let dataSize = 0;
    const offsets = new Map();
    const copies = parts.map(({ entries, dataStart }) => {
        const segments = [];
        const byOffset = entries.filter(entry => entry.length).sort((a, b) => a.offset - b.offset);
        for (const entry of byOffset) {
            const from = dataStart + entry.offset;
            const to = from + entry.length;
            let last = segments.at(-1);
            // 相邻的并成一段; 几个文件共用同一段内容时也只搬一份
            if (last && from <= last.to) {
                dataSize += Math.max(0, to - last.to);
                last.to = Math.max(last.to, to);
            } else {
                last = { from, to, at: dataSize };
                segments.push(last);
                dataSize += entry.length;
            }
            offsets.set(entry, last.at + from - last.from);
        }
        return segments;
    });

    const head = buildHead(parts.flatMap(part => part.entries), offsets);
    for (const segment of copies.flat()) segment.at += head.length;
    return { head, copies, size: head.length + dataSize };
}

function buildHead(entries, offsets) {
    const parts = [];
    const text = value => parts.push(Buffer.from(`${value}\0`, 'latin1'));
    for (const [extension, sameExtension] of Map.groupBy(entries, entry => entry.extension)) {
        text(extension);
        for (const [folder, files] of Map.groupBy(sameExtension, entry => entry.folder)) {
            text(folder);
            for (const entry of files) {
                text(entry.name);
                const record = Buffer.from(entry.record);
                record.writeUInt32LE(offsets.get(entry) ?? 0, 8);
                parts.push(record);
            }
            text('');
        }
        text('');
    }
    text('');

    const tree = Buffer.concat(parts);
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeUInt32LE(SIGNATURE, 0);
    header.writeUInt32LE(1, 4);
    header.writeUInt32LE(tree.length, 8);
    return Buffer.concat([header, tree]);
}

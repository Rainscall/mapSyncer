import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { createApi } from '../src/api.js';
import { createStore } from '../src/state.js';
import { sync } from '../src/sync.js';

const latin1 = text => Buffer.from(text, 'latin1');
/** 把中文变成 GBK 之类的原始字节, 用 latin1 写在路径里 */
export const raw = (...bytes) => Buffer.from(bytes).toString('latin1');
export const GBK_MAP = raw(0xb5, 0xd8, 0xcd, 0xbc); // 地图

/** @param {Record<string, string | { preload?: string, content: string }>} files 路径按 latin1 写进目录树 */
export function buildVpk(files, { version = 1, archive = 0x7fff } = {}) {
    const items = Object.entries(files).map(([file, value]) => {
        const slash = file.lastIndexOf('/');
        const dot = file.lastIndexOf('.');
        const { preload = '', content } = typeof value === 'string' ? { content: value } : value;
        return { folder: slash < 0 ? ' ' : file.slice(0, slash), name: file.slice(slash + 1, dot), extension: file.slice(dot + 1), preload: latin1(preload), data: latin1(content) };
    });
    // 数据倒着放: 和目录树的顺序不同, 位置算错了就会露馅
    let size = 0;
    for (const item of items.toReversed()) {
        item.offset = size;
        size += item.data.length;
    }
    const tree = [];
    for (const [extension, a] of Map.groupBy(items, item => item.extension)) {
        tree.push(latin1(`${extension}\0`));
        for (const [folder, b] of Map.groupBy(a, item => item.folder)) {
            tree.push(latin1(`${folder}\0`));
            for (const { name, preload, data, offset } of b) {
                const record = Buffer.alloc(18);
                record.writeUInt32LE(crc32(Buffer.concat([preload, data])), 0);
                record.writeUInt16LE(preload.length, 4);
                record.writeUInt16LE(archive, 6);
                record.writeUInt32LE(offset, 8);
                record.writeUInt32LE(data.length, 12);
                record.writeUInt16LE(0xffff, 16);
                tree.push(latin1(`${name}\0`), record, preload);
            }
            tree.push(Buffer.alloc(1));
        }
        tree.push(Buffer.alloc(1));
    }
    tree.push(Buffer.alloc(1));
    const treeBytes = Buffer.concat(tree);
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x55aa1234, 0);
    header.writeUInt32LE(version, 4);
    header.writeUInt32LE(treeBytes.length, 8);
    return Buffer.concat([header, treeBytes, ...items.toReversed().map(item => item.data)]);
}

/** 不用正式代码, 另写一个读法: 路径 -> 内容, 顺便核对每个文件的 CRC */
export function readVpkFiles(bytes) {
    const start = 12 + bytes.readUInt32LE(8);
    const files = {};
    let pos = 12;
    const text = () => {
        const end = bytes.indexOf(0, pos);
        const value = bytes.toString('latin1', pos, end);
        pos = end + 1;
        return value;
    };
    for (let e = text(); e; e = text()) for (let d = text(); d; d = text()) for (let n = text(); n; n = text()) {
        const preload = bytes.readUInt16LE(pos + 4);
        const from = start + bytes.readUInt32LE(pos + 8);
        const content = Buffer.concat([bytes.subarray(pos + 18, pos + 18 + preload), bytes.subarray(from, from + bytes.readUInt32LE(pos + 12))]);
        const file = `${d === ' ' ? '' : `${d}/`}${n}.${e}`;
        if (crc32(content) !== bytes.readUInt32LE(pos)) throw new Error(`bad crc: ${file}`);
        files[file] = content.toString('latin1');
        pos += 18 + preload;
    }
    if (pos !== start) throw new Error('tree size is wrong');
    return files;
}

/** @param {Record<string, Buffer>} files  @param {{ store?: boolean, corrupt?: boolean, names?: Record<string, Buffer> }} [options] */
export function buildZip(files, { store = false, corrupt = false, names = {} } = {}) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, data] of Object.entries(files)) {
        const packed = store ? data : deflateRawSync(data);
        const nameBytes = names[name] ?? Buffer.from(name);
        const fields = Buffer.alloc(26);
        fields.writeUInt16LE(store ? 0 : 8, 4);
        fields.writeUInt32LE((crc32(data) ^ (corrupt ? 1 : 0)) >>> 0, 10);
        fields.writeUInt32LE(packed.length, 14);
        fields.writeUInt32LE(data.length, 18);
        fields.writeUInt16LE(nameBytes.length, 22);
        const local = Buffer.concat([Buffer.from('PK\x03\x04'), fields, nameBytes, packed]);
        const tail = Buffer.alloc(14);
        tail.writeUInt32LE(offset, 10);
        centrals.push(Buffer.from('PK\x01\x02'), Buffer.alloc(2), fields, tail, nameBytes);
        locals.push(local);
        offset += local.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06', 'latin1');
    end.writeUInt16LE(Object.keys(files).length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}

/**
 * 假后端 + 两个下载节点: cn 要 PoW 和签名, r2 公开。
 * maps: { id, name, zip, tag? }; fault(节点, 地图, 次数, 起点) 返回 { status } / { cut: 字节数 } / { data } 来捣乱
 */
export async function startBackend(t, { maps = [], fault = () => {} } = {}) {
    const backend = { maps, fault, geo: 'CN', requests: [], salts: new Map(), down: false };
    const itemOf = ({ id, name, zip, tag = `tag-${id}`, key = `maps/【Map】${name}.zip`, objectKey = key }) => ({
        id, installKey: key, versionTag: tag, objectKey, size: zip.length, updatedAt: 0, translatedName: null, originalName: name, search: name.toLowerCase(),
    });
    backend.items = () => backend.maps.filter(map => !map.hidden).map(itemOf);
    const counts = new Map();
    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
        const reply = (status, message) => response.setHeader('X-Client-Geo', backend.geo).end(JSON.stringify({ status, message }));
        if (backend.down) return response.writeHead(502).end();
        if (backend.hang) return backend.hang(response);

        if (request.url === '/maps') return reply('SUCCESS', { maps: backend.items() });
        if (request.url === '/storage/nodes') {
            return reply('SUCCESS', [
                { id: 'cn', geo: 'CN', location: '中国浙江', desc: null, baseUrl: null, powRequired: true },
                { id: 'r2', geo: 'default', location: '美国西部', desc: null, baseUrl: `${backend.url}/r2`, powRequired: false },
            ]);
        }
        if (request.url === '/pow/generate') {
            const salt = String(Math.random());
            backend.salts.set(salt, true);
            return reply('SUCCESS', { salt, difficulty: 2 });
        }
        if (request.url === '/storage/generateSignedUrl/get') {
            const solved = createHash('sha3-512').update(`${body.salt}:${body.nonce}`).digest('hex').startsWith('00');
            if (!backend.salts.delete(body.salt) || !solved) return reply('ACCESS DECLINE', '');
            return reply('SUCCESS', `${backend.url}/${body.node}/${encodeURIComponent(body.key)}?signed`);
        }

        const [, node, key] = /^\/(cn|r2)\/([^?]+)/.exec(request.url);
        const map = backend.maps.find(map => itemOf(map).objectKey === decodeURIComponent(key));
        const start = Number(/bytes=(\d+)-/.exec(request.headers.range)?.[1] ?? 0);
        const count = (counts.get(map.id) ?? 0) + 1;
        counts.set(map.id, count);
        backend.requests.push({ node, id: map.id, start });
        const { status, cut, data = map.zip } = backend.fault(node, map, count, start) ?? {};
        if (status) return response.writeHead(status).end('<Error/>');
        const part = data.subarray(start);
        response.writeHead(start ? 206 : 200, { 'Content-Length': part.length, ...(start && { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` }) });
        if (cut === undefined) return response.end(part);
        response.write(part.subarray(0, cut), () => setTimeout(() => response.destroy(), 20));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    backend.url = `http://127.0.0.1:${server.address().port}`;
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return backend;
}

/** 一台服务器: 地图目录和安装记录都在临时目录里 */
export function createServerDir(t, backend) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mapsyncer-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const mapPath = path.join(root, 'addons', 'workshop');
    mkdirSync(mapPath, { recursive: true });
    const metadata = path.join(root, 'metadata', 'metadata.json');
    const store = createStore(metadata);
    const context = { api: createApi(backend.url, { retryDelay: 1 }), store, mapPath, lockFile: path.join(root, 'metadata', 'lock'), retryDelay: 1 };
    return {
        ...context,
        context,
        metadata,
        select: (...names) => store.update(state => {
            state.selected = names.map(name => `maps/【Map】${name}.zip`);
        }),
        list: () => readdirSync(mapPath).sort(),
        read: file => readVpkFiles(readFileSync(path.join(mapPath, file))),
        sync: options => sync({ ...context, ...options }),
    };
}

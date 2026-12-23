import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileSource, pack, safeName } from '../src/pack.js';
import { listVpks, openEntry } from '../src/zip.js';
import { GBK_MAP, buildVpk, buildZip, raw, readVpkFiles } from './helpers.js';

function tempDir(t) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'mapsyncer-pack-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

/** 每次只给几个字节, 目录和内容都会跨块 */
const source = (name, bytes, step = 7) => ({
    name,
    size: bytes.length,
    async* open() {
        for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step);
    },
});

async function packAll(t, vpks, options) {
    const outputs = await pack(Object.entries(vpks).map(([name, bytes]) => source(name, bytes)), { directory: tempDir(t), mergedName: '[merged]图.vpk', ...options });
    return outputs.map(({ name, file, size }) => {
        const bytes = readFileSync(file);
        assert.equal(bytes.length, size);
        return [name, bytes];
    });
}

const FILES = {
    'maps/c1m1.bsp': 'VBSP'.repeat(50),
    'materials/wall.vtf': 'T'.repeat(300),
    'materials/WALL2.VTF': 'T'.repeat(300),
    'materials/wall.vmt': '"Lightmapped" {}',
    'sound/a.wav': 'R'.repeat(200),
    'sound/b.mp3': 'M'.repeat(200),
    'mapsrc/c1m1.vmf': 'versioninfo',
    'mapsrc/c1m1.vmx': 'versioninfo',
    'models/crate.mdl': { preload: 'IDST', content: 'body' },
    'models/tiny.phy': { preload: 'only preload', content: '' },
    'scripts/empty.txt': '',
    'addoninfo.txt': '"AddonInfo" {}',
};
const KEPT = {
    'maps/c1m1.bsp': 'VBSP'.repeat(50),
    'materials/wall.vmt': '"Lightmapped" {}',
    'models/crate.mdl': 'IDSTbody',
    'models/tiny.phy': 'only preload',
    'scripts/empty.txt': '',
    'addoninfo.txt': '"AddonInfo" {}',
};

test('一个 VPK: 去掉开服用不到的, 其余原样, 名字不变', async t => {
    const [[name, bytes], ...rest] = await packAll(t, { '图.vpk': buildVpk(FILES) });
    assert.equal(name, '图.vpk');
    assert.equal(rest.length, 0);
    assert.deepEqual(readVpkFiles(bytes), KEPT);
});

test('文件名是 GBK 或者别的编码: 照样压缩, 名字的字节不变', async t => {
    const files = { [`models/${GBK_MAP}/${GBK_MAP}.mdl`]: 'model', [`materials/${GBK_MAP}.vtf`]: 'texture', 'maps/a.bsp': 'bsp' };
    const [[, bytes]] = await packAll(t, { 'a.vpk': buildVpk(files) });
    assert.deepEqual(readVpkFiles(bytes), { [`models/${GBK_MAP}/${GBK_MAP}.mdl`]: 'model', 'maps/a.bsp': 'bsp' });
});

test('几个 VPK 合成一个: 同名的留最后一个, 大小写不同也算同名', async t => {
    const [[name, bytes], ...rest] = await packAll(t, {
        'a.vpk': buildVpk({ 'addoninfo.txt': 'one', 'maps/a.bsp': 'aaa', 'Models/X.mdl': 'old' }),
        'b.vpk': buildVpk({ 'addoninfo.txt': 'two', 'materials/b.vtf': 'ttt', 'models/x.mdl': 'new' }),
        'c.vpk': buildVpk({ 'materials/only.vtf': 'ttt' }),
    });
    assert.equal(name, '[merged]图.vpk');
    assert.equal(rest.length, 0);
    assert.deepEqual(readVpkFiles(bytes), { 'maps/a.bsp': 'aaa', 'addoninfo.txt': 'two', 'models/x.mdl': 'new' });
});

test('GBK 里碰巧像大写字母的字节不同, 不是同名', async t => {
    // 0xC0 和 0xE0 按 latin1 是 À 和 à
    const [[, bytes]] = await packAll(t, { 'a.vpk': buildVpk({ [`m/${raw(0xc0, 0xb0)}.mdl`]: '1' }), 'b.vpk': buildVpk({ [`m/${raw(0xe0, 0xb0)}.mdl`]: '2' }) });
    assert.equal(Object.keys(readVpkFiles(bytes)).length, 2);
});

test('合起来太大就分成几个, 一个也不少', async t => {
    const part = letter => buildVpk({ [`maps/${letter}.bsp`]: letter.repeat(1000), 'addoninfo.txt': letter });
    const outputs = await packAll(t, { 'a.vpk': part('a'), 'b.vpk': part('b'), 'c.vpk': part('c') }, { limit: 2300 });
    assert.deepEqual(outputs.map(([name]) => name), ['[merged]图.vpk', '[merged]图 2.vpk']);
    assert.ok(outputs.every(([, bytes]) => bytes.length <= 2300));
    const all = outputs.map(([, bytes]) => readVpkFiles(bytes));
    assert.deepEqual(all.flatMap(files => Object.keys(files)).sort(), ['addoninfo.txt', 'maps/a.bsp', 'maps/b.bsp', 'maps/c.bsp']);
    assert.equal(all[1]['addoninfo.txt'], 'c');
});

test('处理不了的 VPK 原样装, 不影响其他的', async t => {
    const v2 = buildVpk({ 'materials/a.vtf': 't' }, { version: 2 });
    const split = buildVpk({ 'materials/a.vtf': 't' }, { archive: 0 });
    const cut = buildVpk({ 'materials/a.vtf': 'tttt' }).subarray(0, -1);
    const outputs = await packAll(t, { 'v2.vpk': v2, 'split.vpk': split, 'cut.vpk': cut, 'text.vpk': Buffer.from('not a vpk at all'), 'ok.vpk': buildVpk(FILES) });
    const byName = Object.fromEntries(outputs);
    assert.deepEqual(readVpkFiles(byName['ok.vpk']), KEPT);
    assert.deepEqual(byName['v2.vpk'], v2);
    assert.deepEqual(byName['split.vpk'], split);
    assert.deepEqual(byName['cut.vpk'], cut);
    assert.equal(byName['text.vpk'].toString(), 'not a vpk at all');
});

test('已经压缩过的再压一次, 内容不变', async t => {
    const [[, once]] = await packAll(t, { 'a.vpk': buildVpk(FILES) });
    const directory = tempDir(t);
    writeFileSync(path.join(directory, 'a.vpk'), once);
    const [{ file }] = await pack([await fileSource(path.join(directory, 'a.vpk'))], { directory, mergedName: 'x.vpk' });
    assert.deepEqual(readVpkFiles(readFileSync(file)), KEPT);
});

for (const store of [false, true]) {
    test(`从 zip 里读 (${store ? '存储' : 'deflate'})`, async t => {
        const directory = tempDir(t);
        const zip = path.join(directory, 'a.zip');
        const vpk = buildVpk({ ...FILES, 'maps/big.bsp': 'x'.repeat(3_000_000) });
        writeFileSync(zip, buildZip({ '地图.vpk': vpk, 'sub/b.VPK': vpk, '__MACOSX/._a.vpk': vpk, '说明.txt': Buffer.from('hi') }, { store, names: { '地图.vpk': Buffer.concat([Buffer.from(GBK_MAP, 'latin1'), Buffer.from('.vpk')]) } }));
        const vpks = await listVpks(zip);
        assert.deepEqual(vpks.map(entry => entry.name), ['地图.vpk', 'b.VPK']);
        const [{ file }] = await pack([{ name: 'a.vpk', size: vpks[0].size, open: () => openEntry(zip, vpks[0]) }], { directory, mergedName: 'x.vpk' });
        assert.deepEqual(readVpkFiles(readFileSync(file)), { ...KEPT, 'maps/big.bsp': 'x'.repeat(3_000_000) });
    });

    test(`zip 的校验值对不上就报错 (${store ? '存储' : 'deflate'})`, async t => {
        const directory = tempDir(t);
        const zip = path.join(directory, 'a.zip');
        // 只有去掉的部分坏了也要发现: 说明整个包不可信
        writeFileSync(zip, buildZip({ 'a.vpk': buildVpk(FILES) }, { store, corrupt: true }));
        const [entry] = await listVpks(zip);
        await assert.rejects(pack([{ name: 'a.vpk', size: entry.size, open: () => openEntry(zip, entry) }], { directory, mergedName: 'x.vpk' }), { name: 'DamagedZipError' });
    });
}

test('整个 VPK 都被去掉时, 也会核对 zip', async t => {
    const directory = tempDir(t);
    const zip = path.join(directory, 'a.zip');
    writeFileSync(zip, buildZip({ 'a.vpk': buildVpk({ 'materials/a.vtf': 't' }) }, { corrupt: true }));
    const [entry] = await listVpks(zip);
    await assert.rejects(pack([{ name: 'a.vpk', size: entry.size, open: () => openEntry(zip, entry) }], { directory, mergedName: 'x.vpk' }), { name: 'DamagedZipError' });
});

test('不完整的 zip', async t => {
    const zip = path.join(tempDir(t), 'a.zip');
    for (const bytes of [Buffer.from('<Error/>'), Buffer.from('<Error/>'.repeat(20)), buildZip({ 'a.vpk': buildVpk(FILES) }).subarray(100)]) {
        writeFileSync(zip, bytes);
        await assert.rejects(listVpks(zip), { name: 'DamagedZipError' });
    }
});

test('文件名: 去掉路径, 太长就截断', () => {
    assert.equal(safeName('a/b\\c.vpk'), 'a_b_c.vpk');
    const long = safeName(`${'长'.repeat(200)}.vpk`);
    assert.ok(Buffer.byteLength(long) <= 204 && long.endsWith('长.vpk'));
    // 用来区分的编号不能被截掉
    assert.ok(safeName(`${'长'.repeat(200)}.vpk`, ' 2').endsWith('长 2.vpk'));
});

test('名字很长的也能分成几个', async t => {
    const part = letter => buildVpk({ [`maps/${letter}.bsp`]: letter.repeat(1000) });
    const outputs = await packAll(t, { 'a.vpk': part('a'), 'b.vpk': part('b') }, { limit: 1500, mergedName: `${'长'.repeat(100)}.vpk` });
    assert.equal(new Set(outputs.map(([name]) => name)).size, 2);
});

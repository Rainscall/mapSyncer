import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { planSync, statusOf } from '../src/sync.js';
import { GBK_MAP, buildVpk, buildZip, createServerDir, startBackend } from './helpers.js';

const simple = (name, extra = {}) => buildVpk({ [`maps/${name}.bsp`]: name.repeat(100), 'materials/a.vtf': 't'.repeat(500), ...extra });
const one = (id, name, extra) => ({ id, name, zip: buildZip({ [`【Map】${name}.vpk`]: simple(name, extra) }) });

async function setup(t, maps, options) {
    const backend = await startBackend(t, { maps, ...options });
    return { backend, server: createServerDir(t, backend) };
}

test('装新的: 压缩、合并、记下来, 再同步一次什么都不做', async t => {
    const multi = { id: 2, name: '多卷', zip: buildZip({ 'p1.vpk': simple('p1', { [`models/${GBK_MAP}.mdl`]: 'm' }), 'p2.vpk': simple('p2'), 'readme.txt': Buffer.from('x') }) };
    const { backend, server } = await setup(t, [one(1, '单卷'), multi, one(3, '没选')]);
    server.select('单卷', '多卷');

    const result = await server.sync();
    assert.deepEqual([result.installed, result.updated, result.failed], [2, 0, []]);
    assert.ok(result.saved > 1000);
    assert.deepEqual(server.list(), ['[merged]多卷.vpk', '【Map】单卷.vpk']);
    assert.deepEqual(Object.keys(server.read('[merged]多卷.vpk')).sort(), ['maps/p1.bsp', 'maps/p2.bsp', `models/${GBK_MAP}.mdl`].sort());
    assert.deepEqual(server.store.read().installed['maps/【Map】单卷.zip'], { name: '单卷', versionTag: 'tag-1', files: ['【Map】单卷.vpk'], packed: true });

    backend.requests.length = 0;
    const again = await server.sync();
    assert.deepEqual([again.installed, again.repacked, backend.requests.length], [0, 0, 0]);
    assert.equal(existsSync(server.lockFile), false);
});

test('推荐的节点要签名; 选了节点就用选的, 选的没有了就用推荐的', async t => {
    const { backend, server } = await setup(t, [one(1, 'a'), one(2, 'b'), one(3, 'c')]);
    server.select('a');
    await server.sync();
    server.store.update(state => { state.node = 'r2'; });
    server.select('a', 'b');
    await server.sync();
    server.store.update(state => { state.node = 'gone'; });
    server.select('a', 'b', 'c');
    await server.sync();
    assert.deepEqual(backend.requests.map(({ node }) => node), ['cn', 'r2', 'cn']);
});

test('断了接着下, 不从头来', async t => {
    const map = { id: 1, name: '大图', zip: buildZip({ 'a.vpk': buildVpk({ 'maps/a.bsp': 'x'.repeat(400_000) }) }, { store: true }) };
    const { backend, server } = await setup(t, [map], { fault: (node, _, count) => (count <= 5 ? { cut: 60_000 } : undefined) });
    server.select('大图');
    const result = await server.sync();
    assert.equal(result.installed, 1);
    // 一直有进展, 断 5 次也不算失败, 不用换节点
    assert.deepEqual(backend.requests.map(({ node, start }) => [node, start > 0]), [['cn', false], ...Array(5).fill(['cn', true])]);
});

test('一个节点不行换下一个; 都不行就跳过这张, 旧版还在, 其他的照常', async t => {
    const { server } = await setup(t, [one(1, 'a'), one(2, 'b'), one(3, 'c')]);
    server.select('a', 'b', 'c');
    await server.sync();

    const next = await setup(t, [{ ...one(1, 'a', { 'maps/new.bsp': 'new' }), tag: 'v2' }, { ...one(2, 'b', { 'maps/new.bsp': 'new' }), tag: 'v2' }, { ...one(3, 'c', { 'maps/new.bsp': 'new' }), tag: 'v2' }], {
        fault: (node, map) => (map.id === 1 || (map.id === 2 && node === 'cn') ? { status: 403 } : undefined),
    });
    const result = await server.sync({ api: next.server.context.api });
    assert.deepEqual([result.updated, result.failed.map(({ name, error }) => [name, error.message])], [2, [['a', '下载失败: HTTP 403']]]);
    assert.deepEqual(['a', 'b', 'c'].map(name => 'maps/new.bsp' in server.read(`【Map】${name}.vpk`)), [false, true, true]);
    assert.equal(statusOf(server.store.read(), next.backend.items()[0], server.mapPath), 'update');
});

test('下到坏包就算失败, 不留垃圾; 分几次下的, 从头再下一次', async t => {
    const good = one(1, 'a');
    const bad = { ...good, zip: buildZip({ 'a.vpk': simple('a') }, { corrupt: true }) };
    const { backend, server } = await setup(t, [bad]);
    server.select('a');
    const result = await server.sync();
    assert.match(result.failed[0].error.message, /校验值/);
    // 一次下完的还是坏的, 说明节点上的就是坏的, 不用再下
    assert.equal(backend.requests.length, 1);
    assert.deepEqual(server.list(), []);
    assert.deepEqual(server.store.read().installed, {});

    // 上次留下的半截和现在的拼不到一起
    const next = await setup(t, [good], { fault: (node, map, count, start) => (start ? { data: Buffer.alloc(map.zip.length, 1) } : undefined) });
    const dir = next.server;
    dir.select('a');
    const controller = new AbortController();
    next.backend.fault = (node, map, count) => { if (count === 1) return { cut: 100 }; controller.abort(); return { status: 500 }; };
    await assert.rejects(dir.sync({ signal: controller.signal }), { name: 'AbortError' });
    assert.equal(readdirSync(path.join(dir.mapPath, '.mapsyncer')).length, 1);
    next.backend.fault = (node, map, count, start) => (start ? { data: Buffer.alloc(map.zip.length, 1) } : undefined);
    assert.equal((await dir.sync()).installed, 1);
    assert.deepEqual(dir.list(), ['【Map】a.vpk']);
});

test('更新: 新的就位之后才删旧的, 不再有的文件也清掉', async t => {
    const map = one(1, 'a');
    const { backend, server } = await setup(t, [map]);
    server.select('a');
    await server.sync();
    backend.maps = [{ ...map, tag: 'v2', zip: buildZip({ 'x.vpk': simple('x'), 'y.vpk': simple('y') }) }];
    assert.equal((await server.sync()).updated, 1);
    assert.deepEqual(server.list(), ['[merged]a.vpk']);
});

test('去掉选择就删文件', async t => {
    const { server } = await setup(t, [one(1, 'a'), one(2, 'b')]);
    server.select('a');
    await server.sync();
    server.select('b');
    const result = await server.sync();
    assert.deepEqual([result.installed, result.removed, server.list()], [1, 1, ['【Map】b.vpk']]);
});

test('下架的留着不动', async t => {
    const { backend, server } = await setup(t, [one(1, 'a'), one(2, 'b')]);
    server.select('a', 'b');
    await server.sync();
    backend.maps = backend.maps.map(map => ({ ...map, hidden: map.id === 1 }));
    assert.deepEqual(planSync(server.store.read(), backend.items(), server.mapPath).delisted, ['maps/【Map】a.zip']);
    assert.deepEqual([(await server.sync()).removed, server.list().length], [0, 2]);
});

test('文件被人删了就重装', async t => {
    const { server } = await setup(t, [one(1, 'a')]);
    server.select('a');
    await server.sync();
    rmSync(path.join(server.mapPath, '【Map】a.vpk'));
    assert.equal((await server.sync()).updated, 1);
    assert.deepEqual(server.list(), ['【Map】a.vpk']);
});

test('两张地图的 VPK 同名: 各装各的, 删一张不影响另一张', async t => {
    const same = (id, name) => ({ id, name, zip: buildZip({ 'music.vpk': simple(name) }) });
    const { server } = await setup(t, [same(1, 'a'), same(2, 'b')]);
    server.select('a', 'b');
    await server.sync();
    assert.equal(server.list().length, 2);
    const [file] = server.store.read().installed['maps/【Map】b.zip'].files;
    server.select('b');
    await server.sync();
    assert.deepEqual(server.list(), [file]);
    assert.ok('maps/b.bsp' in server.read(file));
});

test('同名而且名字很长: 也不会互相盖掉', async t => {
    const same = (id, name) => ({ id, name, zip: buildZip({ [`${'长'.repeat(80)}.vpk`]: simple(name) }) });
    const { server } = await setup(t, [same(1, 'a'), same(2, 'b'), same(3, 'c')]);
    server.select('a', 'b', 'c');
    await server.sync();
    assert.equal(server.list().length, 3);
});

test('旧版留下的记录: 不重新下载, 没压缩成的在本地补上, 没合并的合并', async t => {
    const maps = [one(1, '好的'), one(2, '中文名', { [`materials/${GBK_MAP}.vtf`]: 'ttt' }), one(3, '两卷')];
    const { backend, server } = await setup(t, maps);
    const put = (file, bytes) => writeFileSync(path.join(server.mapPath, file), bytes);
    put('good.vpk', buildVpk({ 'maps/a.bsp': 'a' }));
    put('gbk.vpk', simple('gbk', { [`materials/${GBK_MAP}.vtf`]: 'ttt' }));
    put('1.vpk', buildVpk({ 'maps/1.bsp': '1' }));
    put('2.vpk', buildVpk({ 'maps/2.bsp': '2' }));
    put('v2.vpk', buildVpk({ 'materials/a.vtf': '2' }, { version: 2 }));
    const old = (name, ETag, ...extractedFiles) => ({ key: `maps/【Map】${name}.zip`, ETag, extractedFiles });
    mkdirSync(path.dirname(server.metadata), { recursive: true });
    const before = JSON.stringify({ s3Endpoint: 'US', required_map_keys: maps.map(({ name }) => `maps/【Map】${name}.zip`), downloaded_maps: [old('好的', '"tag-1"', 'good.vpk'), old('中文名', '"tag-2"', 'gbk.vpk'), old('两卷', '"tag-3"', '1.vpk', '2.vpk'), old('下架的', '"x"', 'v2.vpk')] });
    writeFileSync(server.metadata, before);

    const result = await server.sync();
    assert.deepEqual([backend.requests.length, result.installed, result.repacked, result.failed], [0, 0, 2, []]);
    assert.deepEqual(server.list(), ['[merged]两卷.vpk', 'gbk.vpk', 'good.vpk', 'v2.vpk']);
    assert.deepEqual(server.read('gbk.vpk'), { 'maps/gbk.bsp': 'gbk'.repeat(100) });
    assert.deepEqual(server.read('[merged]两卷.vpk'), { 'maps/1.bsp': '1', 'maps/2.bsp': '2' });
    assert.equal(readFileSync(path.join(path.dirname(server.metadata), 'metadata.v1.json'), 'utf8'), before);
    assert.equal(server.store.read().node, 'r2');
    assert.equal((await server.sync()).repacked, 0);
});

test('旧版写坏的 VPK: 还能下载的重新装, 下架的留着', async t => {
    const { backend, server } = await setup(t, [one(1, 'a')]);
    const whole = simple('a');
    writeFileSync(path.join(server.mapPath, 'a.vpk'), whole.subarray(0, -10));
    writeFileSync(path.join(server.mapPath, 'gone.vpk'), whole.subarray(0, -10));
    const old = (name, ETag, file) => ({ key: `maps/【Map】${name}.zip`, ETag, extractedFiles: [file] });
    mkdirSync(path.dirname(server.metadata), { recursive: true });
    writeFileSync(server.metadata, JSON.stringify({ downloaded_maps: [old('a', '"tag-1"', 'a.vpk'), old('gone', '"x"', 'gone.vpk'), old('没有版本', null, 'gone.vpk')] }));

    const result = await server.sync();
    assert.deepEqual([backend.requests.length, result.updated, result.failed], [1, 1, []]);
    assert.deepEqual(server.list(), ['gone.vpk', '【Map】a.vpk']);
    // 之后就是最新的了, 不会一直提示要检查
    const plan = planSync(server.store.read(), backend.items(), server.mapPath);
    assert.deepEqual([plan.download, plan.repack], [[], []]);
});

test('装不了的包: 只下一次, 也不占着空间', async t => {
    const v2 = letter => buildVpk({ 'materials/a.vtf': letter }, { version: 2 });
    const { backend, server } = await setup(t, [{ id: 1, name: '没有', zip: buildZip({ 'readme.txt': Buffer.from('x') }) }, { id: 2, name: '同名', zip: buildZip({ 'x/a.vpk': v2('1'), 'y/a.vpk': v2('2') }) }]);
    server.select('没有', '同名');
    const result = await server.sync();
    assert.deepEqual(result.failed.map(({ error }) => error.message), ['压缩包里没有 VPK', '压缩包里有同名的 VPK']);
    assert.equal(backend.requests.length, 2);
    assert.deepEqual(readdirSync(server.mapPath), []);
});

test('旧版合并时崩溃留下的分卷: 装好之后清掉; 名字一样但内容不同的不动', async t => {
    const p1 = simple('p1');
    const p2 = simple('p2', { [`models/${GBK_MAP}.mdl`]: 'm' });
    const { server } = await setup(t, [{ id: 1, name: '多卷', zip: buildZip({ 'p1.vpk': p1, 'p2.vpk': p2, 'p3.vpk': simple('p3') }) }]);
    writeFileSync(path.join(server.mapPath, 'p1.vpk'), buildVpk({ 'maps/p1.bsp': 'p1'.repeat(100) }));
    writeFileSync(path.join(server.mapPath, 'p2.vpk'), p2);
    writeFileSync(path.join(server.mapPath, 'p3.vpk'), buildVpk({ 'maps/p3.bsp': 'mine' }));
    server.select('多卷');
    await server.sync();
    assert.deepEqual(server.list(), ['[merged]多卷.vpk', 'p3.vpk']);
});

test('装到一半断了: 下次重装, 旧文件也会清掉', async t => {
    const { backend, server } = await setup(t, [one(1, 'a')]);
    writeFileSync(path.join(server.mapPath, 'old.vpk'), 'old');
    server.select('a');
    server.store.update(state => { state.installed['maps/【Map】a.zip'] = { name: 'a', versionTag: null, files: ['old.vpk', '【Map】a.vpk'] }; });
    assert.equal(statusOf(server.store.read(), backend.items()[0], server.mapPath), 'broken');
    await server.sync();
    assert.deepEqual(server.list(), ['【Map】a.vpk']);
});

test('后端连不上: 报错, 什么都不动', async t => {
    const { backend, server } = await setup(t, [one(1, 'a')]);
    server.select('a');
    await server.sync();
    server.select();
    backend.down = true;
    await assert.rejects(server.sync(), /连不上后端/);
    assert.deepEqual(server.list(), ['【Map】a.vpk']);
    assert.equal(existsSync(server.lockFile), false);
});

test('同时只能有一个在同步; 上次没正常退出留下的锁不算', async t => {
    const { server } = await setup(t, [one(1, 'a')]);
    mkdirSync(path.dirname(server.lockFile), { recursive: true });
    const other = spawn(process.execPath, ['--input-type=module', '-e', `import { lock } from './src/lock.js'; lock(process.argv[1]); console.log('locked'); setInterval(() => {}, 1000);`, server.lockFile], { cwd: path.join(import.meta.dirname, '..') });
    t.after(() => other.kill());
    await once(other.stdout, 'data');
    await assert.rejects(server.sync(), error => error.message.includes(`进程 ${other.pid}`) && error.message.includes(server.lockFile));
    other.kill('SIGKILL');
    await once(other, 'exit');
    await server.sync();
    // 重启之后, 同一个进程号是别的程序了; 或者锁只写了一半
    for (const content of [JSON.stringify({ pid: process.ppid, start: 'another boot 1' }), '{"pid":', '']) {
        writeFileSync(server.lockFile, content);
        await server.sync();
    }
});

test('地图目录写错了就报错, 不会自己建一个', async t => {
    const { server } = await setup(t, []);
    await assert.rejects(server.sync({ mapPath: path.join(server.mapPath, 'nope', 'workshop') }), /mapPath/);
});

test('选着但是还没装的地图下架了: 不下载也不报错', async t => {
    const { backend, server } = await setup(t, [{ ...one(1, 'a'), hidden: true }]);
    server.select('a');
    const plan = planSync(server.store.read(), backend.items(), server.mapPath);
    assert.deepEqual(plan, { download: [], remove: [], repack: [], delisted: [] });
});

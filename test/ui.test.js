import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { render } from 'ink';
import { App } from '../src/ui/app.js';
import { html } from '../src/ui/html.js';
import { MouseProvider } from '../src/ui/mouse.js';
import { createTracker } from '../src/ui/progress.js';
import { buildVpk, buildZip, createServerDir, startBackend } from './helpers.js';

const DOWN = '\x1b[B';
const ESC = '\x1b';
const map = (id, name) => ({ id, name, zip: buildZip({ [`${name}.vpk`]: buildVpk({ [`maps/${id}.bsp`]: name, 'a/b.vtf': 'x' }) }) });

const widthOf = text => [...text].reduce((sum, letter) => sum + (/[\u2e80-\uffef]/.test(letter) ? 2 : 1), 0);

/** debug 模式下每次都输出完整的一屏 */
async function open(t, server) {
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true });
    let screen = '';
    let output = '';
    stdout.on('data', data => {
        output += data;
        // 开关鼠标之类的, 没有画面
        if (!data.includes('\n')) return;
        screen = data.toString().replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const app = render(html`<${MouseProvider}><${App} context=${server.context} /><//>`, { stdout, stdin, debug: true, exitOnCtrlC: false, patchConsole: false });
    t.after(() => app.unmount());
    let exited = false;
    app.waitUntilExit().then(() => { exited = true; });
    const until = async (condition, what) => {
        for (let i = 0; i < 300; i++) {
            // 画出来之后, 按键处理才换成新的
            if (condition()) return sleep(30);
            await sleep(10);
        }
        assert.fail(`等不到 ${what}:\n${screen}`);
    };
    return {
        see: pattern => until(() => pattern.test(screen), pattern),
        exited: () => until(() => exited, '退出'),
        async press(...keys) {
            for (const key of keys) {
                stdin.write(key);
                await sleep(30);
            }
        },
        get screen() { return screen; },
        get output() { return output; },
        /** 点屏幕上第一处这段文字 */
        async click(text) {
            const lines = screen.split('\n');
            const row = lines.findIndex(line => line.includes(text));
            assert.notEqual(row, -1, `没有 ${text}:\n${screen}`);
            const column = widthOf(lines[row].slice(0, lines[row].indexOf(text)));
            stdin.write(`\x1b[<0;${column + 1};${row + 1}M\x1b[<0;${column + 1};${row + 1}m`);
            await sleep(30);
        },
        wheel: async (...directions) => {
            stdin.write(directions.map(direction => `\x1b[<${direction > 0 ? 65 : 64};10;8M`).join(''));
            await sleep(30);
        },
    };
}

test('搜索、选择、同步, 再去掉一张', async t => {
    const backend = await startBackend(t, { maps: [map(1, '甲 First'), map(2, '乙 Second'), map(3, '丙 Third')] });
    const server = createServerDir(t, backend);
    const ui = await open(t, server);
    await ui.see(/已选 0 \/ 3/);

    // 空格在搜索里是文字, 不是选择
    await ui.press('/', '乙 s');
    await ui.see(/搜索: 乙 s/);
    assert.doesNotMatch(ui.screen, /甲/);
    await ui.press('\r', ' ', ESC);
    await ui.see(/\[x\] 乙 Second +待下载/);
    await ui.press(' ', '\r');
    await ui.see(/确认同步[\s\S]*待下载 2 张/);
    assert.deepEqual(server.store.read().selected, []);
    await ui.press('\r');
    await ui.see(/同步完成[\s\S]*新装 2 张/);
    await ui.press('\r');
    await ui.see(/\[x\] 甲 First +已安装/);
    assert.deepEqual(server.list(), ['乙 Second.vpk', '甲 First.vpk']);

    await ui.press(' ', '\r');
    await ui.see(/待删除 1 张[\s\S]*删除 甲 First/);
    await ui.press('\r');
    await ui.see(/删除 1 张/);
    assert.deepEqual(server.list(), ['乙 Second.vpk']);
});

test('全选只管列出来的; 不保存就退出, 记录不变', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'aa'), map(2, 'ab'), map(3, 'b')] });
    const server = createServerDir(t, backend);
    const ui = await open(t, server);
    await ui.see(/已选 0/);
    await ui.press('/', 'a', '\r', 'a');
    await ui.see(/已选 2 \/ 3/);
    await ui.press('a');
    await ui.see(/已选 0 \/ 3/);
    await ui.press('a', 'q');
    await ui.see(/还没有保存/);
    await ui.press(DOWN, '\r');
    await ui.exited();
    assert.deepEqual(server.store.read().selected, []);
});

test('同步到一半停下, 回到列表; 有失败时说明原因', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'a'), map(2, 'b')], fault: (node, map) => (map.id === 1 ? { cut: 20 } : undefined) });
    // 一直断, 又一直有一点进展
    backend.maps[0].zip = buildZip({ 'a.vpk': buildVpk({ 'maps/a.bsp': 'x'.repeat(50_000) }) }, { store: true });
    const server = createServerDir(t, backend);
    server.select('a', 'b');
    const ui = await open(t, server);
    await ui.see(/待下载 2 张/);
    await ui.press('\r', '\r');
    await ui.see(/\[1\/2\] 下载 a/);
    await ui.press(ESC);
    await ui.see(/已停止/);
    await ui.press('\r');
    await ui.see(/\[x\] a +待下载/);

    backend.fault = (node, map) => (map.id === 1 ? { status: 404 } : undefined);
    await ui.press('\r', '\r');
    await ui.see(/有几张失败了[\s\S]*失败 {2}a: 下载失败: HTTP 404[\s\S]*新装 1 张 {2}失败 1 张/);
});

test('鼠标: 点地图、筛选和按钮, 走完一次同步', async t => {
    const backend = await startBackend(t, { maps: [map(1, '甲 First'), map(2, '乙 Second'), map(3, '丙 Third')] });
    const server = createServerDir(t, backend);
    const ui = await open(t, server);
    await ui.see(/已选 0 \/ 3/);

    await ui.click('乙 Second');
    await ui.see(/> \[x\] 乙 Second/);
    await ui.click('丙 Third');
    await ui.click('丙 Third');
    await ui.see(/> \[ \] 丙 Third/);
    await ui.see(/已选 1 \/ 3/);
    await ui.click('待处理');
    assert.doesNotMatch(ui.screen, /甲/);
    assert.match(ui.screen, /乙 Second +待下载/);

    await ui.click('搜索');
    await ui.see(/搜索: /);
    await ui.press('second');
    // 鼠标不会变成搜索的文字
    await ui.see(/搜索: second /);
    await ui.click('清空');
    await ui.see(/按 \/ 搜索/);

    await ui.click('节点');
    await ui.see(/下载节点/);
    await ui.click('美国西部');
    await ui.see(/节点 美国西部/);
    await ui.click('同步');
    await ui.see(/确认同步/);
    await ui.click('返回');
    await ui.see(/已选 1/);
    await ui.click('同步');
    await ui.click('开始同步');
    await ui.see(/同步完成/);
    await ui.click('返回');
    await ui.see(/都是最新的/);
    assert.deepEqual(server.list(), ['乙 Second.vpk']);
    assert.deepEqual(new Set(backend.requests.map(({ node }) => node)), new Set(['r2']));

    await ui.click('退出');
    await ui.exited();
    assert.match(ui.output, /\x1b\[\?1000h\x1b\[\?1006h/);
    assert.ok(ui.output.lastIndexOf('\x1b[?1000l') > ui.output.lastIndexOf('\x1b[?1000h'));
});

test('滚动: 几个一起到的都算数, 点了之后列表不跳', async t => {
    const names = Array.from({ length: 60 }, (_, i) => `map-${String(i).padStart(2, '0')}`);
    const backend = await startBackend(t, { maps: names.map((name, i) => map(i + 1, name)) });
    const ui = await open(t, createServerDir(t, backend));
    const visible = () => [...ui.screen.matchAll(/map-\d\d/g)].map(([name]) => name);
    const current = () => /> \[.\] (map-\d\d)/.exec(ui.screen)[1];
    await ui.see(/已选 0/);
    const height = visible().length;

    await ui.press(DOWN.repeat(3));
    assert.deepEqual([current(), visible()[0]], ['map-03', 'map-00']);
    await ui.wheel(1, 1, 1);
    // 一格 3 行; 光标出了画面才跟着动
    assert.deepEqual([current(), visible()[0]], ['map-09', 'map-09']);
    await ui.click('map-15');
    assert.deepEqual([current(), visible()[0]], ['map-15', 'map-09']);
    await ui.see(/\[x\] map-15/);

    await ui.wheel(...Array(40).fill(1));
    assert.deepEqual([visible().length, visible().at(-1), current()], [height, 'map-59', visible()[0]]);
    await ui.wheel(...Array(40).fill(-1));
    assert.equal(visible()[0], 'map-00');
    await ui.press('\x1b[F');
    assert.deepEqual([current(), visible().at(-1)], ['map-59', 'map-59']);
    await ui.press('\x1b[5~');
    assert.equal(current(), `map-${59 - height}`);

    await ui.press('/', 'zzz', '\x7f\x7f');
    await ui.see(/搜索: z /);
});

test('后端连不上时可以重试', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'a')] });
    backend.down = true;
    const ui = await open(t, createServerDir(t, backend));
    await ui.see(/连不上后端 \(HTTP 502\)/);
    backend.down = false;
    await ui.press('r');
    await ui.see(/已选 0 \/ 1/);
});

test('下载速度和剩余时间', () => {
    let time = 0;
    const tracker = createTracker(() => time);
    const at = (ms, name, step, done, total) => {
        time = ms;
        tracker.report({ type: 'progress', name, step, index: 1, count: 2, done, total });
    };
    tracker.report({ type: 'plan', download: 2, bytes: 3000, remove: 0, repack: 0 });
    at(0, 'a', 'download', 0, 1000);
    at(1000, 'a', 'download', 500, 1000);
    assert.deepEqual([tracker.speed, tracker.remaining()], [500, 5]);
    at(2000, 'a', 'download', 1000, 1000);
    at(2100, 'a', 'pack', 10, 9999);
    assert.equal(tracker.remaining(), 4);
    at(3000, 'b', 'download', 0, 2000);
    assert.equal(tracker.remaining(), 4);
    at(4000, 'b', 'download', 1000, 2000);
    assert.deepEqual([tracker.speed, tracker.remaining()], [1000, 1]);
});

test('几个按键一起到: 后面的接着前面的结果算', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'aa'), map(2, 'ab'), map(3, 'b')] });
    const ui = await open(t, createServerDir(t, backend));
    await ui.see(/已选 0/);
    await ui.press(`${DOWN} `);
    await ui.see(/> \[x\] ab/);
    assert.match(ui.screen, /\[ \] aa/);
    await ui.press('/b\t');
    await ui.see(/搜索: b /);
});

test('同步完时后端断了: 列表照样是同步之后的', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'a')] });
    const server = createServerDir(t, backend);
    server.select('a');
    const ui = await open(t, server);
    await ui.see(/待下载 1 张/);
    await ui.press('\r', '\r');
    await ui.see(/同步完成/);
    backend.down = true;
    await ui.press('\r');
    await ui.see(/\[x\] a +已安装/);
});

test('第一次用就导出名单', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'a'), map(2, 'b')] });
    const server = createServerDir(t, backend);
    const ui = await open(t, server);
    await ui.see(/已选 0/);
    assert.equal(existsSync(path.dirname(server.metadata)), false);
    await ui.press('a', 'e', '\r');
    await ui.see(/已存到/);
    assert.equal(readFileSync(path.join(path.dirname(server.metadata), 'maps.txt'), 'utf8'), 'a\nb');
});

test('记录写不进去: 说明原因, 选择还在', async t => {
    const backend = await startBackend(t, { maps: [map(1, 'a')] });
    const server = createServerDir(t, backend);
    // 目录的位置上是一个文件
    writeFileSync(path.dirname(server.metadata), '');
    const ui = await open(t, server);
    await ui.see(/已选 0/);
    for (const steps of [[' ', '\r', '\r'], ['\r', DOWN, '\r'], ['n', '\r']]) {
        await ui.press(...steps);
        await ui.see(/保存失败: [\s\S]*同步/);
        assert.match(ui.screen, /已选 1/);
    }
    rmSync(path.dirname(server.metadata));
    mkdirSync(path.dirname(server.metadata));
    await ui.press('\r', DOWN, '\r');
    await ui.see(/已保存/);
});

test('还在加载就退出: 不等网络', async t => {
    const backend = await startBackend(t, { maps: [] });
    let closed = 0;
    backend.hang = response => response.on('close', () => { closed++; });
    const ui = await open(t, createServerDir(t, backend));
    await ui.see(/正在加载/);
    await ui.press('q');
    await ui.exited();
    for (let i = 0; i < 100 && closed < 2; i++) await sleep(10);
    assert.equal(closed, 2);
});

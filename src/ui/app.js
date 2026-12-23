import { statfsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink';
import { formatBytes, nameOf } from '../format.js';
import { shareText } from '../share.js';
import { checkMapPath, planSync, statusOf } from '../sync.js';
import { html } from './html.js';
import { MapList, filterRows } from './mapList.js';
import { Menu } from './menu.js';
import { Buttons, Clickable, MouseProvider } from './mouse.js';
import { SyncScreen } from './progress.js';

async function load({ api, store, mapPath }, signal) {
    checkMapPath(mapPath);
    const [maps, nodes] = await Promise.all([
        api.maps(signal),
        // 选节点用的, 拿不到也能看列表
        api.nodes(signal).catch(() => null),
    ]);
    return { ...inspect({ store, mapPath }, maps), nodes };
}

/** 对照列表, 看看装了哪些、还剩多少空间 */
function inspect({ store, mapPath }, maps) {
    const state = store.read();
    const disk = statfsSync(path.dirname(mapPath));
    const listed = new Set(maps.map(map => map.installKey));
    const rows = [
        ...maps.map(map => ({ key: map.installKey, name: nameOf(map), search: map.search, size: map.size, status: statusOf(state, map, mapPath) })),
        ...Object.entries(state.installed).filter(([key]) => !listed.has(key))
            .map(([key, { name }]) => ({ key, name, search: name.toLowerCase(), size: null, status: 'delisted' })),
    ];
    return { maps, rows, state, free: disk.bavail * disk.bsize };
}

/** 和 useState 一样, 另外给一个总是最新的 ref: 几个按键一起到时, 后面的要接着前面的结果算 */
function useLatest(initial) {
    const [value, setValue] = useState(initial);
    const latest = useRef(initial);
    const update = change => {
        latest.current = change(latest.current);
        setValue(latest.current);
    };
    return [value, update, latest];
}

export function App({ context }) {
    const { store, mapPath } = context;
    const { exit } = useApp();
    const { columns, rows: lines } = useWindowSize();
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    /** 'list' | 'confirm' | 'leave' | 'sync' | 'nodes' | 'export' */
    const [screen, setScreen] = useState('list');
    const [notice, setNotice] = useState('');
    // 改动先留在这里, 开始同步或者选了保存才写进记录: 按错了直接退出就行
    const [selected, updateSelected, latestSelected] = useLatest(new Set());
    const [view, updateView, latestView] = useLatest({ query: '', searching: false, filter: '全部', at: 0, top: 0 });
    const setView = change => updateView(view => ({ ...view, ...change(view) }));
    const running = useRef(null);
    running.current ??= new AbortController();
    const { signal } = running.current;

    async function reload() {
        setError(null);
        try {
            const data = await load(context, signal);
            updateSelected(() => new Set(data.state.selected));
            setData(data);
        } catch (error) {
            if (!signal.aborted) setError(error);
        }
    }
    useEffect(() => {
        reload();
        // 还在等网络就退出时, 不停下来的话要等到超时才回到命令行
        return () => running.current.abort();
    }, []);

    const plan = useMemo(() => data && planSync({ ...data.state, selected: [...selected] }, data.maps, mapPath), [data, selected]);
    const shown = useMemo(() => (data ? filterRows(data.rows, selected, view) : []), [data, selected, view.query, view.filter]);

    useInput((input, key) => {
        if (error && input === 'r') reload();
        else if (input === 'q' || key.escape || (key.ctrl && input === 'c')) exit();
    }, { isActive: !data });

    if (!data) {
        return html`<${Box} flexDirection="column">
            <${Text} bold>mapSyncer<//>
            ${error ? html`<${Text} color="red">${error.message}<//>` : html`<${Text} dimColor>正在加载地图列表…<//>`}
            ${error && html`<${Buttons} items=${[{ hint: 'r', label: '重试', onClick: reload }, { hint: 'q', label: '退出', onClick: exit }]} />`}
        <//>`;
    }

    const changed = selected.symmetricDifference(new Set(data.state.selected)).size > 0;
    const save = () => store.update(state => { state.selected = [...selected]; });
    const back = () => setScreen('list');
    const select = (rows, on) => {
        const keys = new Set(rows.map(row => row.key));
        updateSelected(selected => (on ? selected.union(keys) : selected.difference(keys)));
    };
    const latest = () => ({ view: latestView.current, rows: filterRows(data.rows, latestSelected.current, latestView.current) });
    /** 记录写不进去时 (没有权限、磁盘满了) 回到列表, 选择还在 */
    const saving = task => () => {
        try {
            task();
        } catch (error) {
            setNotice(`保存失败: ${error.message}`);
            back();
        }
    };

    const openNodes = () => (data.nodes ? setScreen('nodes') : setNotice('下载节点加载失败, 重新打开再试'));

    function handleKey(input, key) {
        setNotice('');
        if (key.return) setScreen('confirm');
        else if (input === 'q' || key.escape || (key.ctrl && input === 'c')) changed ? setScreen('leave') : exit();
        else if (key.ctrl) return;
        else if (input === 'a') {
            // 只管现在列出来的: 先搜索再按, 就是选上搜到的
            const { rows } = latest();
            select(rows, !rows.every(row => latestSelected.current.has(row.key)));
        } else if (input === 'n') openNodes();
        else if (input === 'e') setScreen('export');
        else if (input === 'c') {
            const gone = data.rows.filter(row => row.status === 'delisted' && selected.has(row.key));
            select(gone, false);
            setNotice(gone.length ? `去掉了 ${gone.length} 张, 同步时删除文件` : '没有已经下架的地图');
        }
    }

    if (screen === 'sync') {
        return html`<${SyncScreen} context=${context} columns=${columns} height=${lines - 1} onDone=${maps => {
            // 不再联网: 这时连不上的话, 刚装好的会显示成没装
            try {
                setData({ ...data, ...inspect(context, maps ?? data.maps) });
            } catch (error) {
                setNotice(error.message);
            }
            back();
        }} />`;
    }

    const bytes = plan.download.reduce((sum, map) => sum + map.size, 0);
    const pending = [
        plan.download.length && `待下载 ${plan.download.length} 张 (${formatBytes(bytes)})`,
        plan.remove.length && `待删除 ${plan.remove.length} 张`,
        plan.repack.length && `待检查压缩 ${plan.repack.length} 张`,
    ].filter(Boolean);
    const start = {
        label: '开始同步',
        run: saving(() => {
            save();
            setScreen('sync');
        }),
    };
    const saveOnly = {
        label: '只保存选择, 先不同步',
        run: saving(() => {
            setData({ ...data, state: save() });
            setNotice('已保存');
            screen === 'leave' ? exit() : back();
        }),
    };

    if (screen === 'confirm' && !pending.length && !changed) {
        return html`<${Menu} title="没有要同步的, 都是最新的" items=${[{ label: '返回', run: back }]} onCancel=${back} />`;
    }
    if (screen === 'confirm' || screen === 'leave') {
        const names = plan.remove.map(key => data.state.installed[key].name);
        const limit = Math.max(1, lines - 14);
        const items = screen === 'confirm'
            ? [...(pending.length ? [start] : []), ...(changed ? [saveOnly] : [])]
            : [{ ...saveOnly, label: '保存选择并退出' }, { label: '不保存, 直接退出', run: exit }];
        return html`<${Menu} title=${screen === 'confirm' ? '确认同步' : '选择改过, 还没有保存'} items=${items} onCancel=${back}>
            <${Box} flexDirection="column" marginTop=${1}>
                ${pending.map(line => html`<${Text} key=${line}>${line}<//>`)}
                ${names.slice(0, limit).map(name => html`<${Text} key=${name} color="red" wrap="truncate-end">  删除 ${name}<//>`)}
                ${names.length > limit && html`<${Text} color="red">  还有 ${names.length - limit} 张<//>`}
                <${Text} color=${bytes > data.free ? 'yellow' : undefined}>磁盘剩余 ${formatBytes(data.free)}${bytes > data.free ? ', 可能不够' : ''}<//>
            <//>
        <//>`;
    }

    const nodeName = node => [node.location, node.desc].filter(Boolean).join('  ') || node.id;
    const chosen = data.nodes?.nodes.find(node => node.id === data.state.node);
    if (screen === 'nodes') {
        const choose = id => saving(() => {
            setData({ ...data, state: store.update(state => { state.node = id; }) });
            back();
        });
        return html`<${Menu} title="下载节点" onCancel=${back} items=${[
            { label: '自动', note: `推荐 ${nodeName(data.nodes.preferred)}`, run: choose(null) },
            ...data.nodes.nodes.map(node => ({ label: nodeName(node), note: node === chosen ? '现在用的' : '', run: choose(node.id) })),
        ]} />`;
    }
    if (screen === 'export') {
        const names = data.rows.filter(row => selected.has(row.key)).map(row => row.name);
        const file = path.join(path.dirname(context.lockFile), 'maps.txt');
        const done = task => async () => {
            back();
            try {
                setNotice(await task());
            } catch (error) {
                setNotice(error.message);
            }
        };
        return html`<${Menu} title=${`导出选了的 ${names.length} 张地图的名字`} onCancel=${back} items=${[
            { label: '存成文件', note: file, run: done(async () => {
                await mkdir(path.dirname(file), { recursive: true });
                await writeFile(file, names.join('\n'));
                return `已存到 ${file}`;
            }) },
            { label: '上传到 as.al', note: '得到一个公开的链接', run: done(async () => `链接: ${await shareText(names.join('\n'), signal)}`) },
        ]} />`;
    }

    const actions = [
        { hint: '空格', label: '选择', input: ' ' },
        { hint: 'a', label: '全选', input: 'a' },
        { hint: '回车', label: '同步', input: '', key: { return: true } },
        { hint: '/', label: '搜索', input: '/' },
        { hint: 'Tab', label: '筛选', input: '', key: { tab: true } },
        { hint: 'n', label: '节点', input: 'n' },
        { hint: 'e', label: '导出', input: 'e' },
        ...(data.rows.some(row => row.status === 'delisted' && selected.has(row.key)) ? [{ hint: 'c', label: '去掉已下架的', input: 'c' }] : []),
        { hint: 'q', label: '退出', input: 'q' },
    ];
    const selectedCount = data.rows.filter(row => selected.has(row.key)).length;
    return html`<${Box} flexDirection="column" height=${lines - 1}>
        <${Box} justifyContent="space-between">
            <${Text} wrap="truncate-end"><${Text} bold>mapSyncer<//>  已选 ${selectedCount} / ${data.rows.length}<//>
            <${Box} flexShrink=${0} marginLeft=${2}><${Text} dimColor>磁盘剩余 ${formatBytes(data.free)}<//><//>
        <//>
        <${Clickable} onClick=${openNodes}><${Text} dimColor wrap="truncate-end">节点 ${chosen ? nodeName(chosen) : data.nodes ? `自动 (${nodeName(data.nodes.preferred)})` : '加载失败'}<//><//>
        <${MapList} rows=${shown} selected=${selected} height=${Math.max(3, lines - 8)} view=${view} latest=${latest} setView=${setView}
            status=${notice || pending.join('  ') || '都是最新的'} actions=${actions} onKey=${handleKey}
            onToggle=${row => {
                setNotice('');
                select([row], !latestSelected.current.has(row.key));
            }} />
    <//>`;
}

export async function openApp(context) {
    const app = render(html`<${MouseProvider}><${App} context=${context} /><//>`, { alternateScreen: true, exitOnCtrlC: false, incrementalRendering: true });
    await app.waitUntilExit();
    return 0;
}

import { Box, Text, useInput } from 'ink';
import { formatBytes } from '../format.js';
import { html } from './html.js';
import { Buttons, Clickable } from './mouse.js';

const WHEEL_ROWS = 3;
export const FILTERS = ['全部', '已选', '待处理', '已下架'];

/** 选中和安装的情况合起来, 就是同步时会怎样 */
export function rowState(status, selected) {
    if (!selected) return status === 'none' ? null : { label: '待删除', color: 'red' };
    return {
        none: { label: '待下载', color: 'cyan' },
        update: { label: '有更新', color: 'yellow' },
        broken: { label: '要重装', color: 'yellow' },
        installed: { label: '已安装', color: 'green', settled: true },
        delisted: { label: '已下架', color: 'magenta', settled: true },
    }[status];
}

/**
 * @param {{ key: string, name: string, search: string, status: string }[]} rows
 * @param {Set<string>} selected
 */
export function filterRows(rows, selected, { query, filter }) {
    const text = query.trim().toLowerCase();
    return rows.filter(row => {
        // search 里译名和原名分成两行, 把两个连着输入时要另外看完整的名字
        if (text && !row.search.includes(text) && !row.name.toLowerCase().includes(text)) return false;
        if (filter === '已选') return selected.has(row.key);
        if (filter === '已下架') return row.status === 'delisted';
        if (filter === '全部') return true;
        const state = rowState(row.status, selected.has(row.key));
        return Boolean(state && !state.settled);
    });
}

/** 光标和滚动的位置收在范围里, 光标总在看得见的地方 */
function place({ at, top }, count, height) {
    at = Math.max(0, Math.min(at, count - 1));
    top = Math.max(0, Math.min(top, count - height));
    return { at, top: Math.min(at, Math.max(top, at - height + 1)) };
}

/**
 * @param {{
 *   rows: object[], selected: Set<string>, height: number,
 *   view: { query: string, searching: boolean, filter: string, at: number, top: number },
 *   latest: () => { view: object, rows: object[] },
 *   setView: (change: (view: object) => object) => void, onToggle: (row: object) => void,
 *   status: string, actions: { hint: string, label: string, input: string, key?: object }[], onKey: (input: string, key: object) => void,
 * }} props rows 是筛选过的; latest 是现在的, 几个按键一起到时, 画面还没更新, view 和 rows 是旧的; onKey 收到这里不处理的按键; actions 是底部的按钮, 点了等于按那个键
 */
export function MapList({ rows, selected, height, view, latest, setView, onToggle, status, actions, onKey }) {
    const { query, searching, filter } = view;
    const { at, top } = place(view, rows.length, height);
    const move = change => {
        const { view, rows } = latest();
        const now = place(view, rows.length, height);
        setView(() => place({ ...now, ...change(now, rows.length) }, rows.length, height));
    };
    const search = change => setView(({ query }) => ({ query: change(query).replace(/[\x00-\x1f]/g, ''), at: 0, top: 0 }));
    const showFilter = filter => setView(() => ({ filter, at: 0, top: 0 }));

    function handle(input, key) {
        const { view, rows } = latest();
        const { query, searching, filter } = view;
        if (key.upArrow) move(({ at }) => ({ at: at - 1 }));
        else if (key.downArrow) move(({ at }) => ({ at: at + 1 }));
        else if (key.pageUp) move(({ at, top }) => ({ at: at - height, top: top - height }));
        else if (key.pageDown) move(({ at, top }) => ({ at: at + height, top: top + height }));
        else if (key.home) move(() => ({ at: 0 }));
        else if (key.end) move((_, count) => ({ at: count }));
        else if (key.ctrl) onKey(input, key);
        else if (key.tab) showFilter(FILTERS[(FILTERS.indexOf(filter) + (key.shift ? FILTERS.length - 1 : 1)) % FILTERS.length]);
        else if (searching) {
            if (key.return) setView(() => ({ searching: false }));
            else if (key.escape) setView(() => ({ searching: false, query: '', at: 0, top: 0 }));
            else if (key.backspace || key.delete) search(query => [...query].slice(0, -1).join(''));
            else if (!key.meta) search(query => query + input);
        } else if (input.startsWith('/')) {
            setView(() => ({ searching: true }));
            // 打得快时几个字会一起到
            if (input.length > 1) search(query => query + input.slice(1));
        } else if (key.escape && query) search(() => '');
        else if (input === ' ') {
            const row = rows[place(view, rows.length, height).at];
            if (row) onToggle(row);
        } else onKey(input, key);
    }
    useInput(handle);

    // 滚轮只滚列表, 光标出了画面才跟着动
    const scroll = direction => move(({ at, top }, count) => {
        const next = Math.max(0, Math.min(top + direction * WHEEL_ROWS, count - height));
        return { top: next, at: Math.max(next, Math.min(at, next + height - 1)) };
    });

    const buttons = searching
        ? [{ hint: '回车', label: '搜好了', input: '', key: { return: true } }, { hint: 'Esc', label: '清空', input: '', key: { escape: true } }]
        : actions;
    return html`<${Clickable} flexDirection="column" onWheel=${scroll}>
        <${Box} justifyContent="space-between">
            <${Clickable} flexShrink=${1} flexGrow=${1} onClick=${() => setView(() => ({ searching: true }))}><${Text} wrap="truncate-start">
                ${searching || query
                    ? html`<${Text}>搜索: ${query}${searching ? html`<${Text} inverse> <//>` : ''}<//>`
                    : html`<${Text} dimColor>按 / 搜索名字或拼音<//>`}
            <//><//>
            <${Box} flexShrink=${0} marginLeft=${2}>
                ${FILTERS.map(name => html`<${Clickable} key=${name} onClick=${() => showFilter(name)}><${Text} inverse=${name === filter} dimColor=${name !== filter}> ${name} <//><//>`)}
            <//>
        <//>
        <${Box} flexDirection="column" height=${height} marginY=${1}>
            ${rows.length ? rows.slice(top, top + height).map((row, i) => {
                const active = top + i === at;
                const state = rowState(row.status, selected.has(row.key));
                const onClick = () => {
                    setView(() => ({ at: top + i, top, searching: false }));
                    onToggle(row);
                };
                return html`<${Clickable} key=${row.key} onClick=${onClick}>
                    <${Box} flexGrow=${1} flexShrink=${1}>
                        <${Text} wrap="truncate-end" color=${active ? 'cyan' : undefined} bold=${active}>${active ? '>' : ' '} ${selected.has(row.key) ? '[x]' : '[ ]'} ${row.name}<//>
                    <//>
                    <${Box} width=${8} flexShrink=${0} justifyContent="flex-end"><${Text} color=${state?.color}>${state?.label ?? ''}<//><//>
                    <${Box} width=${9} flexShrink=${0} justifyContent="flex-end"><${Text} dimColor>${row.size === null ? '' : formatBytes(row.size)}<//><//>
                <//>`;
            }) : html`<${Text} dimColor>没有符合的地图<//>`}
        <//>
        <${Text} wrap="truncate-end">${status}<//>
        <${Buttons} items=${buttons.map(({ hint, label, input, key = {} }) => ({ hint, label, onClick: () => handle(input, key) }))} />
    <//>`;
}

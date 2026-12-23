// 鼠标: 让终端把点击和滚轮也发过来, 再按位置找出点的是哪个元素

import { createContext, use, useEffect, useRef } from 'react';
import { Box, Text, measureElement, useInput, useStdin, useStdout } from 'ink';
import { html } from './html.js';

const ENABLE = '\x1b[?1000h\x1b[?1006h';
const DISABLE = '\x1b[?1006l\x1b[?1000l';
// ESC [ < 按键 ; 列 ; 行, M 是按下, m 是松开
const EVENT = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const UNFINISHED = /\x1b(\[(<[\d;]*)?)?$/;
const LEFT = 0;
const WHEEL_UP = 64;
const WHEEL_DOWN = 65;

const Targets = createContext(null);

function find(targets, name, x, y) {
    let best = null;
    for (const target of targets) {
        if (!target.handlers[name] || !target.ref.current) continue;
        const box = measureElement(target.ref.current);
        if (x < box.x || y < box.y || x >= box.x + box.width || y >= box.y + box.height) continue;
        // 套在一起时, 算里面那个的
        const area = box.width * box.height;
        if (!best || area < best.area) best = { area, handler: target.handlers[name] };
    }
    return best?.handler;
}

/** 界面要从屏幕左上角开始画 (alternateScreen), 位置才对得上 */
export function MouseProvider({ children }) {
    const targets = useRef(new Set());
    const { stdin } = useStdin();
    const { stdout } = useStdout();
    // ink 会丢掉鼠标的信号, 只能自己从 stdin 里看。ink 用 read() 读, 每读一次这里也会收到同样的内容;
    // 占着一个 useInput, 换界面的时候 ink 就不会停下来, 不然按键会全到这里来
    useInput(() => {});
    useEffect(() => {
        let pending = '';
        const onData = data => {
            pending += data;
            for (const [, code, column, row, action] of pending.matchAll(EVENT)) {
                if (action !== 'M') continue;
                const at = [Number(column) - 1, Number(row) - 1];
                if (Number(code) === LEFT) find(targets.current, 'onClick', ...at)?.();
                else if (Number(code) === WHEEL_UP) find(targets.current, 'onWheel', ...at)?.(-1);
                else if (Number(code) === WHEEL_DOWN) find(targets.current, 'onWheel', ...at)?.(1);
            }
            pending = UNFINISHED.exec(pending)?.[0] ?? '';
        };
        stdin.on('data', onData);
        stdout.write(ENABLE);
        return () => {
            stdin.off('data', onData);
            // 不关掉的话, 退出后在命令行里点鼠标会冒出一串乱码
            stdout.write(DISABLE);
        };
    }, [stdin, stdout]);
    return html`<${Targets} value=${targets.current}>${children}<//>`;
}

/** 能点的 Box。onWheel 收到 -1 (向上) 或 1 */
export function Clickable({ onClick, onWheel, children, ...props }) {
    const targets = use(Targets);
    const ref = useRef(null);
    const target = useRef({ ref });
    target.current.handlers = { onClick, onWheel };
    useEffect(() => {
        targets.add(target.current);
        return () => targets.delete(target.current);
    }, [targets]);
    return html`<${Box} ref=${ref} ...${props}>${children}<//>`;
}

/** 底部的按钮: 前面是对应的按键 */
export function Button({ hint, label, onClick }) {
    return html`<${Clickable} onClick=${onClick} flexShrink=${0} marginRight=${1}>
        <${Text}>${hint}<${Text} color="black" backgroundColor="cyan">${label}<//><//>
    <//>`;
}

export function Buttons({ items }) {
    return html`<${Box} height=${1} overflow="hidden">${items.map(item => html`<${Button} key=${item.label} ...${item} />`)}<//>`;
}

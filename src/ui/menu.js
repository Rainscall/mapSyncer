import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from './html.js';
import { Buttons, Clickable } from './mouse.js';

/**
 * 几个选项里选一个
 * @param {{ title: string, items: { label: string, note?: string, run: () => void }[], onCancel: () => void, children?: any }} props
 */
export function Menu({ title, items, onCancel, children }) {
    const [at, setAt] = useState(0);
    useInput((input, key) => {
        if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onCancel();
        else if (key.upArrow) setAt(i => (i + items.length - 1) % items.length);
        else if (key.downArrow || key.tab) setAt(i => (i + 1) % items.length);
        else if (key.return) items[at].run();
    });
    return html`<${Box} flexDirection="column">
        <${Text} bold>${title}<//>
        ${children}
        <${Box} flexDirection="column" marginTop=${1}>
            ${items.map(({ label, note, run }, i) => html`<${Clickable} key=${label} onClick=${run}>
                <${Text} color=${i === at ? 'cyan' : undefined} bold=${i === at} wrap="truncate-end">
                    ${i === at ? '> ' : '  '}${label}${note ? html`<${Text} dimColor bold=${false}>  ${note}<//>` : ''}
                <//>
            <//>`)}
        <//>
        <${Box} marginTop=${1}><${Buttons} items=${[{ hint: '回车', label: '确定', onClick: items[at].run }, { hint: 'Esc', label: '返回', onClick: onCancel }]} /><//>
    <//>`;
}

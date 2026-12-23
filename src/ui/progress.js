import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { formatBytes, formatDuration } from '../format.js';
import { sync } from '../sync.js';
import { html } from './html.js';
import { Buttons } from './mouse.js';

const STEPS = { download: '下载', pack: '压缩', repack: '补压缩' };
const ACTIONS = { install: '已安装', update: '已更新', repack: '已补压缩', remove: '已删除' };
const SPEED_WINDOW = 5000;

function Bar({ ratio, width }) {
    const filled = Math.round(width * Math.min(1, ratio));
    return html`<${Text}><${Text} backgroundColor="cyan">${' '.repeat(filled)}<//><${Text} backgroundColor="gray">${' '.repeat(width - filled)}<//><//>`;
}

/** 把事件收在一起。事件一秒有几百个, 界面只隔一会儿来取一次 */
export function createTracker(now = Date.now) {
    const tracker = { plan: null, current: null, log: [], speed: 0, finished: 0 };
    let samples = [];
    tracker.report = event => {
        if (event.type === 'plan') tracker.plan = event;
        else if (event.type === 'progress') {
            const { current } = tracker;
            if (current && (current.name !== event.name || current.step !== event.step)) {
                if (current.step === 'download') tracker.finished += current.total;
                samples = [];
            }
            tracker.current = event;
            const time = now();
            if (event.step === 'download') {
                samples.push([time, event.done]);
                while (samples.length > 2 && time - samples[0][0] > SPEED_WINDOW) samples.shift();
                const elapsed = time - samples[0][0];
                tracker.speed = elapsed > 500 ? Math.max(0, ((event.done - samples[0][1]) / elapsed) * 1000) : tracker.speed;
            }
        } else tracker.log.push(event);
    };
    /** 全部下完大概还要几秒 */
    tracker.remaining = () => {
        const { plan, current, speed, finished } = tracker;
        const done = finished + (current?.step === 'download' ? current.done : 0);
        return speed ? Math.max(0, plan.bytes - done) / speed : Infinity;
    };
    return tracker;
}

/** @param {{ context: object, columns: number, height: number, onDone: (maps?: object[]) => void }} props maps 是同步时拿到的列表 */
export function SyncScreen({ context, columns, height, onDone }) {
    const leave = () => onDone(tracker.plan?.maps);
    const [, redraw] = useState(0);
    const [stopping, setStopping] = useState(false);
    const [outcome, setOutcome] = useState(null);
    const run = useRef(null);
    run.current ??= { controller: new AbortController(), tracker: createTracker() };
    const { controller, tracker } = run.current;

    useEffect(() => {
        const timer = setInterval(() => redraw(n => n + 1), 200);
        sync({ ...context, signal: controller.signal, report: tracker.report })
            .then(result => ({ result }), error => (controller.signal.aborted ? { stopped: true } : { error }))
            .then(outcome => {
                clearInterval(timer);
                setOutcome(outcome);
            });
        return () => {
            clearInterval(timer);
            controller.abort();
        };
    }, []);

    const stop = () => {
        setStopping(true);
        controller.abort();
    };
    useInput((input, key) => {
        const quit = key.escape || input === 'q' || (key.ctrl && input === 'c');
        if (outcome) {
            if (quit || key.return) leave();
        } else if (quit) stop();
    });

    const { plan, current, log, speed } = tracker;
    const width = Math.max(10, Math.min(40, columns - 40));
    const logLines = log.slice(-Math.max(1, height - 8));
    return html`<${Box} flexDirection="column">
        <${Text} bold>${outcome ? title(outcome) : stopping ? '正在停止…' : '正在同步'}<//>
        <${Box} flexDirection="column" marginY=${1}>
            ${logLines.map((event, i) => html`<${LogLine} key=${log.length - logLines.length + i} event=${event} />`)}
        <//>
        ${!outcome && (current ? html`
            <${Box} flexDirection="column">
                <${Text} wrap="truncate-end">[${current.index}/${current.count}] ${STEPS[current.step]} ${current.name}<//>
                <${Box}>
                    <${Bar} ratio=${current.total ? current.done / current.total : 1} width=${width} />
                    <${Text} wrap="truncate-end"> ${String(Math.floor(current.total ? (current.done / current.total) * 100 : 100)).padStart(3)}%  ${formatBytes(current.done)} / ${formatBytes(current.total)}${current.step === 'download' && speed ? `  ${formatBytes(speed)}/s` : ''}<//>
                <//>
                <${Text} dimColor>${current.step === 'download' && speed ? `全部下完还要约 ${formatDuration(tracker.remaining())}` : ' '}<//>
            <//>` : html`<${Text} dimColor>正在检查…<//>`)}
        ${outcome?.error && html`<${Text} color="red">${outcome.error.message}<//>`}
        ${outcome?.result && html`<${Summary} result=${outcome.result} />`}
        <${Box} marginTop=${1}><${Buttons} items=${[outcome ? { hint: '回车', label: '返回', onClick: leave } : { hint: 'Esc', label: '停止', onClick: stop }]} /><//>
    <//>`;
}

const title = ({ result, stopped }) => (result ? (result.failed.length ? '同步完成, 有几张失败了' : '同步完成') : stopped ? '已停止, 没下完的下次接着下' : '同步失败');

function LogLine({ event }) {
    if (event.type === 'failed') return html`<${Text} color="red" wrap="truncate-end">失败  ${event.name}: ${event.error.message}<//>`;
    const sizes = event.after === undefined ? '' : `  ${formatBytes(event.before)} -> ${formatBytes(event.after)}`;
    return html`<${Text} wrap="truncate-end"><${Text} color="green">${ACTIONS[event.action]}<//>  ${event.name}<${Text} dimColor>${sizes}<//><//>`;
}

function Summary({ result: { installed, updated, repacked, removed, failed, saved } }) {
    const counts = [['新装', installed], ['更新', updated], ['补压缩', repacked], ['删除', removed], ['失败', failed.length]].filter(([, count]) => count);
    return html`<${Text}>${counts.map(([label, count]) => `${label} ${count} 张`).join('  ') || '没有要做的'}${saved > 0 ? `  共省下 ${formatBytes(saved)}` : ''}<//>`;
}

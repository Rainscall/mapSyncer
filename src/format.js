export function formatBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let unit = 0;
    for (; bytes >= 1024 && unit < units.length - 1; unit++) bytes /= 1024;
    return `${unit > 2 ? bytes.toFixed(1) : Math.round(bytes)} ${units[unit]}`;
}

export function formatDuration(seconds) {
    if (!Number.isFinite(seconds)) return '';
    if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
    return `${Math.floor(seconds / 3600)} 小时 ${Math.round((seconds % 3600) / 60)} 分`;
}

/** 完整的名字 */
export const nameOf = map => (map.translatedName ? `${map.translatedName} ${map.originalName}` : map.originalName);

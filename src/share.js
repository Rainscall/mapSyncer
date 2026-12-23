/** 上传到 as.al, 任何人都能用返回的链接看到 */
export async function shareText(text, signal, endpoint = 'https://as.al') {
    const response = await fetch(`${endpoint}/api/create`, {
        method: 'POST',
        body: JSON.stringify({ content: text, isPrivate: false, language: 'text', share_password: '' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) throw new Error(`上传失败 (HTTP ${response.status})`);
    const { url } = await response.json();
    return `${endpoint}/raw/${new URL(url).pathname.split('/')[2]}`;
}

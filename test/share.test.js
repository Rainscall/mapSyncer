import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { shareText } from '../src/share.js';

test('分享名单', async t => {
    const server = http.createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        response.end(JSON.stringify({ url: `https://as.al/p/${JSON.parse(body).content === '甲\n乙' ? 'abc123' : 'wrong'}` }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await shareText('甲\n乙', new AbortController().signal, endpoint), `${endpoint}/raw/abc123`);
});

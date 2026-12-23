// Compressed pages (src/gzip.js): the same bytes for a browser with and one without gzip, and nothing else touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { withGzip } from '../src/gzip.js';

const HTML = `<!doctype html>${'<p>Fizzl</p>'.repeat(400)}`;
const JSON_TEXT = JSON.stringify({ kinds: 'x'.repeat(4000) });

const get = (port, path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
  }).on('error', reject).end();
});

test('pages are compressed for who takes gzip; JSON, small answers, errors and HEAD stay as they are', async () => {
  const app = http.createServer((req, res) => {
    const path = req.url;
    if (path === '/page') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: '"a"' }); return res.end(req.method === 'HEAD' ? undefined : HTML); }
    if (path === '/parts') { res.writeHead(200, { 'content-type': 'text/html' }); res.write(HTML.slice(0, 900)); res.write(Buffer.from(HTML.slice(900, 2000))); return res.end(HTML.slice(2000)); }
    if (path === '/json') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(JSON_TEXT) }); return res.end(JSON_TEXT); }
    if (path === '/small') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('ok'); }
    if (path === '/broken') { res.writeHead(200, { 'content-type': 'text/html' }); res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"x"}'); }
    if (path === '/moved') { res.writeHead(302, { location: '/page' }); return res.end(); }
    res.writeHead(404, { 'content-type': 'text/html' }); return res.end(HTML);
  });
  withGzip(app);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const { port } = app.address();
  const gz = { 'accept-encoding': 'gzip, deflate, br' };
  try {
    const packed = await get(port, '/page', gz);
    const plain = await get(port, '/page');
    assert.equal(packed.headers['content-encoding'], 'gzip');
    assert.equal(Number(packed.headers['content-length']), packed.body.length);
    assert.equal(gunzipSync(packed.body).toString(), HTML);
    assert.ok(packed.body.length < HTML.length / 4);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), HTML);
    for (const r of [packed, plain]) { assert.match(String(r.headers.vary), /accept-encoding/i); assert.equal(r.headers.etag, '"a"'); }
    const parts = await get(port, '/parts', gz);
    assert.equal(parts.body.toString(), HTML, 'written in parts: plain, and complete');
    assert.equal(parts.headers['content-type'], 'text/html');
    assert.equal((await get(port, '/page', { 'accept-encoding': 'gzip;q=0' })).body.toString(), HTML, 'gzip refused');
    const json = await get(port, '/json', gz);
    assert.equal(json.headers['content-encoding'], undefined, 'JSON is left alone');
    assert.equal(json.body.toString(), JSON_TEXT);
    assert.equal((await get(port, '/small', gz)).body.toString(), 'ok');
    const moved = await get(port, '/moved', gz);
    assert.equal(moved.status, 302); assert.equal(moved.headers.location, '/page');
    const broken = await get(port, '/broken', gz);
    assert.equal(broken.status, 500, 'an error after a page that was never sent'); assert.equal(broken.body.toString(), '{"error":"x"}');
    const missing = await get(port, '/missing', gz);
    assert.equal(missing.status, 404);
    assert.equal((missing.headers['content-encoding'] === 'gzip' ? gunzipSync(missing.body) : missing.body).toString(), HTML);
    const head = await get(port, '/page', gz, 'HEAD');
    assert.equal(head.status, 200); assert.equal(head.body.length, 0);
  } finally { await new Promise((r) => app.close(r)); }
});

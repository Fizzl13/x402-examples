// Smaller pages: GET answers that are a page, a style sheet or a script go out with gzip when the client takes it
// (server.js wraps the app with this). Railway's edge doesn't compress: the checkout page was 45 kB and the Concordium
// SDK for the phone 478 kB. JSON answers are left as they are, so nothing changes for programs.
//
// It holds back writeHead until end(body) says how large the answer is: for these three kinds only, and only for a
// whole body given at once. Files kept in memory are packed once.
import { gzipSync } from 'node:zlib';

const KINDS = /^text\/(html|css|javascript)\b/;
const MIN = 1024;
const packed = new WeakMap(); // Buffer -> its gzip

export const takesGzip = (header) => String(header ?? '').split(',').some((part) => {
  const [name, ...params] = part.trim().toLowerCase().split(/\s*;\s*/);
  return name === 'gzip' && !params.some((p) => /^q=0(\.0*)?$/.test(p));
});

function pack(body) {
  if (typeof body === 'string') return gzipSync(body);
  if (!packed.has(body)) packed.set(body, gzipSync(body));
  return packed.get(body);
}

export function withGzip(app) {
  const [handler] = app.listeners('request');
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    const { writeHead, end, write } = res;
    res.writeHead = function held(status, headers, ...more) {
      res.end = end; // an error page after a page that was never sent
      res.write = write;
      const plain = headers && typeof headers === 'object' && !Array.isArray(headers);
      if (status !== 200 || !plain || !KINDS.test(headers['content-type'] ?? '') || headers['content-encoding'] || headers['content-length'] !== undefined) return writeHead.call(res, status, headers, ...more);
      const own = { ...headers, vary: [headers.vary, 'Accept-Encoding'].filter(Boolean).join(', ') };
      if (req.method !== 'GET' || !takesGzip(req.headers['accept-encoding'])) return writeHead.call(res, status, own);
      res.write = function parts(...args) { // in parts after all: plain, with the headers that were held back
        res.end = end; res.write = write;
        writeHead.call(res, status, own);
        return write.apply(res, args);
      };
      res.end = function endPacked(body, ...rest) {
        res.end = end; res.write = write;
        const fits = (typeof body === 'string' || Buffer.isBuffer(body)) && Buffer.byteLength(body) >= MIN;
        const out = fits ? pack(body) : body;
        writeHead.call(res, status, fits ? { ...own, 'content-encoding': 'gzip', 'content-length': out.length } : own);
        return end.call(res, out, ...rest);
      };
      return res;
    };
    return handler(req, res);
  });
  return app;
}

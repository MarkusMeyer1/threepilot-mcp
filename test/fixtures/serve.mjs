// Tiny dev server for the open "start" test: serves test/fixtures on the given port after a short delay.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] || 5199);
setTimeout(() => {
  http.createServer((q, s) => {
    const f = path.join(dir, decodeURIComponent(q.url.split('?')[0]) === '/' ? 'good.html' : decodeURIComponent(q.url.split('?')[0]));
    if (!f.startsWith(dir) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html' : 'text/javascript' });
    fs.createReadStream(f).pipe(s);
  }).listen(port, '127.0.0.1');
}, 800);

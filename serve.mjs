import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const type = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.png':'image/png', '.glb':'model/gltf-binary', '.md':'text/plain; charset=utf-8' };
const server = createServer(async (req, res) => {
  try {
    const page = new URL(req.url, 'http://localhost').pathname;
    if (page === '/favicon.ico') return res.writeHead(204).end();
    const path = resolve(root, `.${decodeURIComponent(page === '/' ? '/index.html' : page)}`);
    if (!path.startsWith(resolve(root)+sep) || !(await stat(path)).isFile()) return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type':type[extname(path)] ?? 'application/octet-stream', 'Cache-Control':'no-cache'});
    createReadStream(path).pipe(res);
  } catch { res.writeHead(404).end(); }
});
server.listen(Number(process.argv[2]) || 8327, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));

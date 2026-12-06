// U09 helper (tester): production build behind a local HTTPS proxy that ALSO adds the strict SEC-044 policy from
// SECURITY.md (default-src 'self' with no style 'unsafe-inline'), so a browser enforces the stricter of the two policies.
// Run through scratch-db.ts so DATABASE_URL points to the scratch database:
//   SCRATCH_DB=u09_scratch node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/u09-server.ts <certDir>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';

const PORT = Number(process.env.U09_API_PORT ?? 3200);
const PROXY_PORT = Number(process.env.U09_PROXY_PORT ?? 8445);
const CERT_DIR = process.argv[2] ?? '';
const STRICT = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production', APP_ORIGIN: `https://localhost:${PROXY_PORT}`, PORT: String(PORT) };
delete env.TEST_DATABASE_URL;
delete env.TEST_MIGRATION_DATABASE_URL;
const server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'inherit', 'inherit'] });
const tls = { key: readFileSync(join(CERT_DIR, 'key.pem')), cert: readFileSync(join(CERT_DIR, 'cert.pem')) };
const proxy = createHttpsServer(tls, (req, res) => {
  const headers = { ...req.headers, 'x-forwarded-for': String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? ''), 'x-forwarded-proto': 'https' };
  const up = httpRequest({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers }, (r) => {
    const h: Record<string, string | string[] | undefined> = { ...r.headers };
    const csp = r.headers['content-security-policy'];
    h['content-security-policy'] = [...(Array.isArray(csp) ? csp : csp ? [csp] : []), STRICT];
    res.writeHead(r.statusCode ?? 502, h as Record<string, string | string[]>);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
});
proxy.on('upgrade', (req, socket, head) => {
  const up = netConnect(PORT, '127.0.0.1', () => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, 'x-forwarded-proto': 'https' };
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(headers)) for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) raw += `${k}: ${value}\r\n`;
    up.write(`${raw}\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
proxy.listen(PROXY_PORT, '127.0.0.1', () => console.log(`u09 proxy https://localhost:${PROXY_PORT} -> ${PORT}`));
const stop = () => { server.kill(); proxy.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
server.on('exit', () => process.exit(1));

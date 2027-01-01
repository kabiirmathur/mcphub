// A real hub (dist/index.js) in front of a small MCP server that forgets its sessions when it restarts.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';

const UP = 4100;
const HUB = 3900;
let server;

const answers = {
  'tools/list': { tools: [{ name: 'now', inputSchema: { type: 'object' } }] },
  'tools/call': { content: [{ type: 'text', text: 'noon' }] },
  'prompts/list': { prompts: [{ name: 'tell_time' }] },
  'prompts/get': { messages: [{ role: 'user', content: { type: 'text', text: 'It is noon' } }] },
  'resources/list': { resources: [{ uri: 'clock://now', name: 'now' }] },
  'resources/templates/list': { resourceTemplates: [] },
  'resources/read': { contents: [{ uri: 'clock://now', text: 'It is noon' }] },
  ping: {},
};

const startUpstream = () =>
  new Promise((ok) => {
    const sessions = new Set();
    server = http
      .createServer(async (req, res) => {
        let raw = '';
        for await (const c of req) raw += c;
        const sid = req.headers['mcp-session-id'];
        if (req.method !== 'POST') return res.writeHead(405).end();
        const m = JSON.parse(raw);
        const send = (body, status = 200, extra = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', ...extra });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id ?? null, ...body }));
        };
        if (m.method === 'initialize') {
          const id = randomUUID();
          sessions.add(id);
          const result = {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {}, prompts: {}, resources: {} },
            serverInfo: { name: 'clock', version: '1' },
          };
          return send({ result }, 200, { 'mcp-session-id': id });
        }
        if (!sid) return send({ error: { code: -32601, message: 'Method not found' } });
        if (!sessions.has(sid))
          return send({ error: { code: -32001, message: 'Session not found' } }, 404);
        if (m.id === undefined) return res.writeHead(202).end();
        const result = answers[m.method];
        send(result ? { result } : { error: { code: -32601, message: 'Method not found' } });
      })
      .listen(UP, '127.0.0.1', ok);
  });
const stopUpstream = () =>
  new Promise((ok) => {
    server.close(ok);
    server.closeAllConnections();
  });

await startUpstream();
mkdirSync('live', { recursive: true });
writeFileSync(
  'live/mcp_settings.json',
  JSON.stringify({
    mcpServers: {
      clock: { type: 'streamable-http', url: `http://127.0.0.1:${UP}/mcp`, enabled: true, owner: 'admin' },
    },
    users: [],
    systemConfig: {
      routing: { enableGlobalRoute: true, enableGroupNameRoute: true, enableBearerAuth: false },
    },
  }),
);
const hub = spawn('node', ['dist/index.js'], {
  env: {
    ...process.env,
    PORT: String(HUB),
    DISABLE_WEB: 'true',
    MCPHUB_SETTING_PATH: `${process.cwd()}/live/mcp_settings.json`,
  },
});
const log = createWriteStream('live/hub.log');
hub.stdout.pipe(log);
hub.stderr.pipe(log);

let session;
let n = 0;
const ask = async (method, params, notify) => {
  const r = await fetch(`http://127.0.0.1:${HUB}/mcp/clock`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notify ? {} : { id: ++n }) }),
  });
  session ??= r.headers.get('mcp-session-id') ?? undefined;
  const t = await r.text();
  return `${r.status} ${(t.match(/^data: (.*)$/m)?.[1] ?? t).slice(0, 210)}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) {
  try {
    await fetch(`http://127.0.0.1:${HUB}/`);
    break;
  } catch {
    await sleep(1000);
  }
}
await sleep(5000);
const clientInfo = { name: 'live', version: '1' };
console.log(
  'init    ',
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo }),
);
await ask('notifications/initialized', {}, true);
const prompts = await ask('prompts/list', {});
console.log('prompts ', prompts);
const name = prompts.match(/"name":"([^"]+)"/)?.[1] ?? 'tell_time';
const prompt = () => ask('prompts/get', { name });
const resource = () => ask('resources/read', { uri: 'clock://now' });
console.log('prompt  ', await prompt());
console.log('resource', await resource());
await stopUpstream();
await startUpstream();
console.log('--- upstream restarted');
for (let i = 1; i <= 2; i++) {
  console.log(`prompt   #${i}`, await prompt());
  console.log(`resource #${i}`, await resource());
}
const tool = (await ask('tools/list', {})).match(/"name":"([^"]+)"/)?.[1];
console.log('tool    ', await ask('tools/call', { name: tool, arguments: {} }));
console.log('prompt  ', await prompt());
hub.kill('SIGKILL');
server.close();
process.exit(0);

// Run the supervisor as a separate process, with synthetic Editor and phone
// connections. No Unity installation, project, or external network required.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from '../Relay~/vendor/ws/index.js';

const supervisor = fileURLToPath(new URL('../Relay~/playlink.mjs', import.meta.url));
const run = promisify(execFile);
const jpeg = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
function packet(data) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, Buffer.from(data)]);
}

async function session(t, audio = false, capture = false) {
  const temp = fs.realpathSync(tmpdir());
  const cwd = fs.realpathSync(fs.mkdtempSync(join(temp, 'PlayLink session ')));
  assert.equal(dirname(cwd), temp);
  const id = randomBytes(16).toString('hex');
  const dir = join(cwd, 'Library', 'PlayLink', id);
  fs.mkdirSync(dir, { recursive: true });
  const bridgePath = join(dir, 'bridge.json');
  const invitePath = join(dir, 'invite.json');
  const options = { cwd, windowsHide: true };
  const cli = async action => (await run(process.execPath, [supervisor, action],
    { ...options, timeout: 8000 })).stdout;
  const query = async action => JSON.parse(await cli(action));
  const child = spawn(process.execPath, [supervisor, 'run', '--id', id,
    '--owner-pid', String(process.pid), '--transport', 'local', '--mode', 'touch', ...(audio ? ['--audio'] : []), ...(capture ? ['--capture'] : [])], options);
  let log = '', editor, phone;
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const finished = once(child, 'close');
  t.after(async () => {
    phone?.terminate();
    editor?.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await finished;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  async function until(description, check) {
    const deadline = Date.now() + 10000;
    do {
      const result = await check();
      if (result) return result;
      if (child.exitCode !== null) break;
      await delay(50);
    } while (Date.now() < deadline);
    assert.fail('Waiting for ' + description + '. ' + log);
  }

  await until('bridge', () => fs.existsSync(bridgePath));
  const bridge = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
  assert.equal(bridge.mode, 'touch');
  assert.equal(bridge.audio, audio);
  editor = net.connect(bridge.port, '127.0.0.1');
  await once(editor, 'connect');
  const commands = [];
  createInterface({ input: editor }).on('line', line => commands.push(JSON.parse(line)));
  editor.write(packet(bridge.key));
  await until('warmup', () => commands.some(c => c.type === 'watch' && c.active));
  const early = await query('link');
  assert.equal(early.state, 'starting');
  assert.ok(!early.url);
  editor.write(packet(jpeg));
  const ready = await until('link', async () => {
    const result = await query('link');
    return result.state === 'ready' && result;
  });
  const url = new URL(ready.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/play/');
  const key = url.hash.slice(1);
  assert.ok(key && !ready.url.includes(bridge.key));
  const status = await query('status');
  assert.equal(status.state, 'ready');
  assert.equal(status.audio, audio);
  assert.equal(status.capture, capture);
  assert.equal(status.recording, false);
  assert.equal(status.fps, 24);
  assert.equal(status.maxEdge, 960);
  assert.equal(status.quality, 70);
  assert.ok(!status.url && !JSON.stringify(status).includes(key));
  return {
    async verifyPermissions() {
      for (const file of [invitePath, bridgePath, join(dir,'status.json')]) {
        const original = fs.readFileSync(file, 'utf8');
        for (const change of [{mode:'view'}, {audio:!audio}, {capture:!capture}, {recording:true}, {transport:'direct'}, {id:randomBytes(16).toString('hex')}]) {
          fs.writeFileSync(file,JSON.stringify({...JSON.parse(original),...change}));
          try { assert.ok(!(await query('link')).url, 'Never expose an unverified link'); }
          finally { fs.writeFileSync(file, original); }
        }
      }
      assert.ok((await query('link')).url === ready.url);
    },
    async phoneEnd() {
      phone = new WebSocket('ws://' + url.host + '/live', { origin: url.origin });
      const messages = [];
      phone.on('message', (data, binary) => messages.push(binary ? data : JSON.parse(data)));
      const send = message => phone.send(JSON.stringify(message));
      await once(phone, 'open');
      send({ type: 'join', key });
      await until('player', () => messages.some(m => m.state === 'playing'));
      editor.write(packet(jpeg));
      await until('frame on phone', () => messages.some(m => Buffer.isBuffer(m) && m.equals(jpeg)));
      send({ type: 'ack' });
      const pointer = { type: 'pointer', id: 1, x: 0.5, y: 0.75, phase: 'down' };
      send(pointer);
      assert.deepEqual(await until('touch', () => commands.find(c => c.type === 'pointer')), pointer);
      send({ type: 'end' });
      await until('end confirmation', () => messages.some(m => m.state === 'ended'));
    },
    localStop: () => cli('stop'),
    async verifyClosed() {
      const [code] = await finished;
      assert.equal(code, 0, log);
      assert.ok(!log.includes(bridge.key) && !log.includes(key), 'keep secrets out of the supervisor log');
      assert.ok(!fs.existsSync(bridgePath));
      assert.ok(!fs.existsSync(invitePath));
      assert.ok(!(await query('link')).url);
    }
  };
}

test('warmup, private phone invitation, live touch and authenticated end', { timeout: 30000 }, async t => {
  const s = await session(t);
  await s.phoneEnd();
  await s.verifyClosed();
});

test('the host can stop a ready session before a viewer connects', { timeout: 30000 }, async t => {
  const s = await session(t);
  await s.localStop();
  await s.verifyClosed();
});

test('host and relay permissions must agree before handing out an audio invitation', {timeout:45000}, async t => {
  const s = await session(t, true, true);
  await s.verifyPermissions();
  await s.localStop();
  await s.verifyClosed();
});

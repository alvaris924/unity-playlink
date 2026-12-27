// Unity starts one supervisor for an explicitly requested Play Mode session.
// All control files stay inside that project's ignored Library directory.
import { existsSync, readdirSync, writeFileSync, statSync, accessSync, constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chooseRoute, serve } from './lib/local.mjs';
import { startRelay } from './lib/relay.mjs';

import {validId, alive, read, write, prepare, shutdown, matches} from './lib/session-files.mjs';

const base = join(process.cwd(), 'Library', 'PlayLink');
const minute = 60000;

function inspect(command) {
  const sessions = [];
  for (const id of existsSync(base) ? readdirSync(base) : []) {
    if (!validId(id)) continue;
    const dir = join(base, id);
    const status = read(join(dir, 'status.json'));
    if (!alive(status?.pid) || !['starting', 'ready'].includes(status.state) ||
        Date.now() >= status.expires || !existsSync(join(dir, 'bridge.json'))) continue;
    sessions.push({dir, id, status});
  }
  if (!sessions.length) return { state:'idle' };
  if (sessions.length !== 1) throw Error('Ambiguous session');
  const {dir, id, status} = sessions[0];
  const stop = join(dir, 'stop');
  if (command === 'stop' && !existsSync(stop))
    writeFileSync(stop, '', { flag:'wx' });
  if (existsSync(stop)) return { state:'stopping' };
  const { state, mode, transport, audio, capture, recording, viewer, expires, fps, maxEdge, quality } = status;
  const bridge = read(join(dir,'bridge.json'));
  if (!matches(bridge,status,id)) return {state:'unverified'};
  const info = {state, mode, transport, audio, capture, recording, viewer, fps, maxEdge, quality, expires:new Date(expires).toISOString()};
  if (command === 'link' && state === 'ready') {
    const invite = read(join(dir,'invite.json'));
    if (!matches(invite,status,id) || existsSync(stop)) return {state:'unverified'};
    info.url = invite.url;
  }
  return info;
}

async function run(options) {
  const owner = Number(options['owner-pid']);
  if (!validId(options.id) || !alive(owner) || !['touch','view'].includes(options.mode) ||
      !['local','direct','https'].includes(options.transport)) throw Error('Bad launch parameters');
  const dir = join(base, options.id);
  const file = name => join(dir, name);
  prepare(base, options.id);
  let relay, closeServe, stopping = false, code = 'route';
  const stop = () => { stopping = true; };
  const cancelled = () => stopping || !alive(owner) || existsSync(file('stop'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) {
      code = 'node';
      return;
    }
    const route = await chooseRoute(options.transport);
    if (cancelled()) return;
    code = 'bind';
    const capture = options.capture === true && options.mode === 'touch';
    const recording = capture && options.recording === true;
    const ffmpeg = recording ? process.env.PLAYLINK_FFMPEG : undefined;
    const saveDirectory = join(homedir(), 'Videos', 'PlayLink');
    if (recording) {
      code = 'encoder';
      if (!ffmpeg || !isAbsolute(ffmpeg) || !statSync(ffmpeg).isFile()) return;
      accessSync(ffmpeg, constants.X_OK);
      code = 'bind';
    }
    const permissions = {id:options.id, mode:options.mode, transport:route.kind,
      audio:options.audio === true, capture, recording};
    relay = await startRelay({...route.options, mode:permissions.mode, audio:permissions.audio, project:'PlayLink',
      fps:24, warmup:true, onEnd:stop, capture, ffmpeg, saveDirectory});
    code = 'serve';
    closeServe = await serve(route, relay.phonePort, stop);
    if (cancelled()) return;
    code = 'startup';
    const status = {pid:process.pid, state:'starting', viewer:false, ...permissions,
      fps:24, maxEdge:960, quality:70, expires:Date.now() + 3 * minute};
    write(file('status.json'), status);
    write(file('bridge.json'), {port:relay.editorPort, key:relay.key, ...permissions,
      fps:24, maxEdge:960, quality:70, flipY:true});
    let attached = false, limit;
    while (!cancelled()) {
      const {editor, frameReady, viewer, ended, fps, maxEdge, quality} = relay.status();
      if (ended || (attached && !editor)) { code = 'closed'; break; }
      attached ||= editor;
      if (Date.now() >= status.expires) {
        code = status.state === 'ready' ? 'expired' : 'timeout';
        break;
      }
      if (status.state === 'starting' && editor && frameReady) {
        limit = Date.now() + 60 * minute;
        status.expires = Date.now() + 10 * minute;
        status.state = 'ready';
        write(file('invite.json'), {url:relay.url, ...permissions});
        write(file('status.json'), status);
      }
      if (status.viewer !== viewer && status.state === 'ready') {
        status.viewer = viewer;
        status.expires = viewer ? limit : Math.min(limit, Date.now() + 5 * minute);
        write(file('status.json'), status);
      }
      if (status.state === 'ready' && (fps !== status.fps || maxEdge !== status.maxEdge || quality !== status.quality)) {
        Object.assign(status, {fps, maxEdge, quality});
        write(file('status.json'), status);
      }
      await delay(200);
    }
    if (stopping || existsSync(file('stop'))) code = 'closed';
  } catch {
    // Do not forward OS errors, machine names, account data or paths to logs.
    process.exitCode = 1;
  } finally {
    if (!await shutdown(dir, relay, closeServe, code)) process.exitCode = 1;
  }
}

try {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    capture:{type:'boolean'}, recording:{type:'boolean'}, audio:{type:'boolean'}, id:{type:'string'}, 'owner-pid':{type:'string'}, mode:{type:'string'}, transport:{type:'string'}
  }});
  const [command = 'status'] = positionals;
  if (positionals.length > 1) throw Error();
  if (command === 'run') await run(values);
  else if (['status','link','stop'].includes(command)) console.log(JSON.stringify(inspect(command)));
  else throw Error();
} catch {
  console.error('PlayLink could not run. Use status, link or stop from your Unity project root.');
  process.exitCode = 1;
}

// Session files are local capabilities. Never echo a filename or an OS error.
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const validId = id => /^[a-f0-9]{32}$/.test(id);
export const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
export function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
export function write(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode:0o600, flag:'wx' });
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, {force:true});
  }
}
const credential = /^(?:bridge|invite|status)\.json(?:\.\d+\.tmp)?$/;
function clean(dir) {
  // One locked file must not prevent revocation of the others.
  let ok = true;
  const names = new Set(['invite.json', 'bridge.json', 'status.json']);
  try {
    for (const name of readdirSync(dir)) if (credential.test(name)) names.add(name);
  } catch { ok = false; }
  for (const name of names) {
    try { rmSync(join(dir, name), { force:true }); } catch { ok = false; }
  }
  return ok;
}
export function prepare(base, id) {
  const dir = join(base,id);
  if (!validId(id) || !lstatSync(base).isDirectory() ||
      !lstatSync(dir).isDirectory() || readdirSync(dir).length) throw Error('Session unavailable');
  if (process.platform !== 'win32') chmodSync(dir,0o700);
  // Recover files after a forced exit. Ignore active owners and links.
  for (const entry of readdirSync(base,{withFileTypes:true})) {
    if (!entry.isDirectory() || !validId(entry.name) || entry.name === id) continue;
    const other = join(base,entry.name);
    const status = read(join(other,'status.json'));
    if (Number.isSafeInteger(status?.pid) && status.pid > 0 && !alive(status.pid)) clean(other);
    else if (!status && existsSync(join(other,'ended.json'))) clean(other);
  }
}

export async function shutdown(dir, relay, closeServe, code) {
  let ok = true;
  try { relay?.end(); } catch { ok = false; }
  // Erase secrets *before* waiting on either network resource.
  clean(dir);
  const results = await Promise.allSettled([
    Promise.resolve().then(() => closeServe?.()),
    Promise.resolve().then(() => relay?.close())
  ]);
  if (results.some(r => r.status === 'rejected')) ok = false;
  for (const delay of [0, 50, 200, 500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve,delay));
    if (clean(dir)) {
      write(join(dir,'ended.json'), {code});
      return ok;
    }
  }
  write(join(dir,'ended.json'), {code:'cleanup'});
  return false;
}

// The CLI, bridge and invitation must agree before the secret can leave the host.
export function matches(record, session, id) {
  return !!record && !!session && validId(id) && session.id === id && record.id === id &&
    ['local','direct','https'].includes(session.transport) &&
    ['view','touch'].includes(session.mode) && typeof session.audio === 'boolean' &&
    typeof session.capture === 'boolean' && typeof session.recording === 'boolean' &&
    (!session.capture || session.mode === 'touch') && (!session.recording || session.capture) &&
    record.capture === session.capture && record.recording === session.recording &&
    record.transport === session.transport && record.mode === session.mode && record.audio === session.audio;
}

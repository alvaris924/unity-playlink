// One touch session, one viewer and one private preview. Nothing in the
// browser request selects a filename, directory, external URL or command.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const MiB = 1024 * 1024;
const lifetime = 5 * 60 * 1000;

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Recheck on every save. Refuse junctions, symlinks, Git worktrees and bare
// repositories before creating anything beneath them. No shell or Git calls.
async function prepareDirectory(directory) {
  if (!directory || !isAbsolute(directory) || directory.startsWith('\\\\')) throw Error();
  const parents = [];
  for (let path=resolve(directory); ; path=dirname(path)) {
    parents.unshift(path);
    if (dirname(path) === path) break;
  }
  for (const path of parents) {
    if (basename(path).toLowerCase() === '.git') throw Error();
    if (!await info(path)) await mkdir(path, {mode:0o700});
    if (!(await lstat(path)).isDirectory() || await info(join(path,'.git')) ||
        (await info(join(path,'HEAD')) && await info(join(path,'objects')) && await info(join(path,'refs'))))
      throw Error();
  }
  if (relative(directory,await realpath(directory))) throw Error();
}

async function persist(directory, kind, bytes) {
  await prepareDirectory(directory);
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  const name = 'PlayLink-' + stamp + '-' + randomBytes(8).toString('hex') +
    (kind === 'video' ? '.mp4' : '.jpg');
  const path = join(directory, name);
  const file = await open(path, 'wx', 0o600);
  try {
    try { await file.writeFile(bytes); }
    finally { await file.close(); }
  } catch {
    await unlink(path).catch(()=>{});
    throw Error();
  }
}

export function createCapture({clock, recorder, send, deliver, saveDirectory}) {
  let pending, displayed, includePending = false;
  let generation = 0, encoding = false, updateTimer, lastStatus;
  let preview, expiryTimer, saving = false, saveCount = 0, saveBytes = 0;
  const error = message => send({type:'captureError', message});

  function forget(expired = false) {
    clearTimeout(expiryTimer);
    if (expired && preview) send({type:'discarded', id:preview.id});
    preview = undefined;
  }
  function publish(kind, bytes, details, frames = []) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 48 * MiB ||
        frames.length > 5 || frames.some(f=>!Buffer.isBuffer(f) || f.length > MiB))
      return error('This capture is too large. Try a shorter clip.');
    const id = randomBytes(16).toString('hex');
    const header = {type:'preview', id, kind, ...details, count:1 + frames.length};
    if (!deliver(header, [bytes, ...frames]))
      return error('Transfer is busy. Try again when the picture catches up.');
    forget();
    preview = {id, kind, bytes, expires:clock()+lifetime, saved:false};
    expiryTimer = setTimeout(()=>forget(true),lifetime);
    expiryTimer.unref();
  }
  async function save(item) {
    if (item.saved) return;
    if (saving) return error('Wait for the previous host save to finish.');
    const size = item.bytes.length;
    if (saveCount >= 200 || saveBytes + size > 512 * MiB)
      return error('The host save limit for this session has been reached.');
    // Reserve the quota before yielding. Concurrent requests cannot reuse a
    // preview ID or write beyond this session's budget.
    saving = item.saved = true;
    saveCount++;
    saveBytes += size;
    try {
      await persist(saveDirectory, item.kind, item.bytes);
      if (preview === item) send({type:'saved', id:item.id});
    } catch {
      item.saved = false;
      saveCount--;
      saveBytes -= size;
      if (preview === item) error('The host could not save this capture.');
    } finally {
      saving = false;
    }
  }
  function announce(force = false) {
    const status = recorder.status();
    if (force || status.active !== lastStatus?.active || status.full !== lastStatus?.full)
      send({type:'recorder', ...status});
    lastStatus = status;
    if (!status.active) clearInterval(updateTimer);
  }
  function cancel() {
    // A finished encoder must never hand an old viewer's media to a new one.
    generation++;
    encoding = includePending = false;
    clearInterval(updateTimer);
    lastStatus = undefined;
    recorder?.reset();
    forget();
  }
  async function clip(flipped) {
    const ticket = generation;
    encoding = true;
    send({type:'captureBusy'});
    try {
      const result = recorder.clip({flipped});
      announce(true);
      const {bytes, frames, seconds, fps, audio, touches, width, height, times} = await result;
      if (generation === ticket)
        publish('video', bytes, {seconds, fps, audio, touches, width, height, times}, frames);
    } catch {
      if (generation === ticket) error('Could not create a clip. Record a few seconds and try again.');
    } finally {
      if (generation === ticket) {
        encoding = false;
        announce(true);
      }
    }
  }
  function command(message, audioActive) {
    const {action, id} = message;
    if (action === 'cancel') {
      cancel();
      if (recorder) announce(true);
      return;
    }
    if (action === 'save' || action === 'discard') {
      if (!preview || preview.id !== id) {
        if (action === 'save') error('This preview is no longer available.');
        return;
      }
      if (clock() >= preview.expires) return forget(true);
      if (action === 'discard') return forget();
      return void save(preview);
    }
    if (encoding) return error('Wait for the current clip to finish.');
    if (action === 'shot') {
      if (!displayed) return error('Wait for a game frame.');
      return publish('image', displayed, {seconds:0, fps:0, audio:false, touches:false});
    }
    if (!recorder) return error('Video recording is unavailable for this session.');
    if (action === 'clip') return void clip(message.flipped === true);
    if (action !== 'start') return;
    if (recorder.status().active) return error('Recording is already active.');
    includePending = false;
    try {
      recorder.start({rolling:message.rolling === true, audio:audioActive && message.audio === true,
        touches:message.touches === true, flipped:message.flipped === true});
      clearInterval(updateTimer);
      updateTimer = setInterval(()=>announce(true),1000);
      updateTimer.unref();
      announce(true);
    } catch {
      error('Could not start recording.');
    }
  }

  return {
    command,
    sent(jpeg) {
      pending = jpeg;
      includePending = lastStatus?.active === true;
    },
    acknowledged(visible) {
      if (visible && pending) {
        displayed = pending;
        if (includePending && lastStatus?.active) {
          recorder.frame(pending);
          announce();
        }
      }
      pending = undefined;
    },
    sound(pcm) { if (lastStatus?.active && lastStatus.audio) recorder.sound(pcm); },
    pointer(point) { if (lastStatus?.active && lastStatus.touches) recorder.pointer(point); },
    reset() {
      cancel();
      pending = displayed = undefined;
    }
  };
}

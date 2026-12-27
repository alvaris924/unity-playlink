import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const fps = 24, rollingMs = 30_000, manualMs = 120_000;
const maxVideo = 96 * MiB, maxMovie = 48 * MiB, maxImage = MiB;
const maxFrames = 3000, maxAudio = 6100, maxTouches = 36_000;
const endOfImage = Buffer.from([0xff, 0xd9]);

// Read the dimensions before admitting a displayed Unity frame. Never let a
// short header cause the decoder to allocate an arbitrarily large image.
function dimensions(jpeg) {
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 12 || jpeg.length > maxImage ||
      jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return;
  for (let pos = 2; pos + 4 <= jpeg.length && jpeg[pos++] === 0xff;) {
    const marker = jpeg[pos++];
    const size = jpeg.readUInt16BE(pos);
    if (size < 2 || pos + size > jpeg.length || marker === 0xda) return;
    if (marker >= 0xc0 && marker <= 0xc2 && size >= 8) {
      const height = jpeg.readUInt16BE(pos + 3), width = jpeg.readUInt16BE(pos + 5);
      if (width >= 2 && height >= 2 && width <= 960 && height <= 960) return {width, height};
      return;
    }
    pos += size;
  }
}

// All timestamps are host monotonic milliseconds. Capture is viewer-local and
// opt-in. The caller supplies only acknowledged frames and forwarded game audio.
export function createRecorder({clock = () => performance.now(), ffmpeg} = {}) {
  let capture, job, expiry, generation = 0;

  function reset() {
    generation++;
    clearTimeout(expiry);
    expiry = capture = undefined;
    job?.abort();
  }

  function start({rolling, audio, touches, flipped} = {}) {
    if ((job && !job.signal.aborted) || capture) throw Error('A recording is already in progress.');
    const now = clock();
    capture = {
      rolling:rolling === true, audio:audio === true, touches:touches === true, flipped:flipped === true,
      start:now, end:now, full:false, bytes:0, frames:[], sounds:[], events:[]
    };
    return status();
  }

  function trim(list, cutoff) {
    let count = 0;
    while (count < list.length && list[count].at < cutoff) count++;
    if (count) list.splice(0, count);
  }

  function advance() {
    const c = capture;
    if (!c || c.full) return c;
    c.end = Math.max(c.end, clock());
    if (!c.rolling) {
      if (c.end >= c.start + manualMs) {
        c.end = c.start + manualMs;
        c.full = true;
      }
      return c;
    }
    const cutoff = c.end - rollingMs;
    while (c.frames.length && c.frames[0].at < cutoff) c.bytes -= c.frames.shift().jpeg.length;
    trim(c.sounds, cutoff);
    trim(c.events, cutoff);
    // Expire data even if the game stalls with the connection still open.
    if (!expiry) {
      const oldest = Math.min(...[c.frames, c.sounds, c.events].map(list => list[0]?.at ?? Infinity));
      if (Number.isFinite(oldest)) {
        expiry = setTimeout(() => { expiry = undefined; advance(); }, Math.max(1, oldest - cutoff + 1));
        expiry.unref();
      }
    }
    return c;
  }

  function frame(jpeg) {
    const c = advance();
    if (!c || c.full) return;
    const size = dimensions(jpeg);
    if (!size) return;
    while (c.bytes + jpeg.length > maxVideo || c.frames.length >= maxFrames) {
      if (!c.rolling) { c.full = true; return; }
      c.bytes -= c.frames.shift().jpeg.length;
    }
    c.frames.push({...size, at:c.end, jpeg:Buffer.from(jpeg)});
    c.bytes += jpeg.length;
    if (c.rolling && !expiry) advance();
  }

  function sound(pcm) {
    if (!capture?.audio || !Buffer.isBuffer(pcm) || pcm.length !== 640) return;
    const c = advance();
    if (c.full) return;
    if (c.sounds.length === maxAudio) {
      if (!c.rolling) return;
      c.sounds.shift();
    }
    c.sounds.push({at:c.end, pcm:Buffer.from(pcm)});
    if (c.rolling && !expiry) advance();
  }

  function pointer({id, phase, x, y} = {}) {
    if (!capture?.touches) return;
    const c = advance();
    if (c.full) return;
    if (phase !== 'reset' && (!Number.isInteger(id) || id < 1 || id > 10 ||
        !['down', 'move', 'up', 'cancel'].includes(phase) ||
        ![x, y].every(v => Number.isFinite(v) && v >= 0 && v <= 1))) return;
    if (c.events.length === maxTouches) {
      if (!c.rolling) return;
      c.events.shift();
    }
    c.events.push(phase === 'reset' ? {at:c.end, phase} : {at:c.end, id, phase, x, y});
    if (c.rolling && !expiry) advance();
  }

  function status() {
    const c = advance();
    if (!c) return {active:false, rolling:false, seconds:0, full:false, audio:false, touches:false};
    const seconds = c.frames.length ? (c.end - c.frames[0].at) / 1000 : 0;
    return {active:true, rolling:c.rolling, seconds, full:c.full, audio:c.audio, touches:c.touches};
  }

  async function clip({flipped} = {}) {
    if (job) throw Error('A clip is already being prepared.');
    const c = advance();
    if (!c?.frames.length) throw Error('Wait for a displayed game frame before saving.');
    const owner = generation;
    if (!c.rolling) c.full = true;
    if (typeof ffmpeg !== 'string' || !isAbsolute(ffmpeg) || ffmpeg.includes('\0') ||
        (process.platform === 'win32' && !/^[a-z]:[\\/].*\.exe$/i.test(ffmpeg)))
      throw Error('A local FFmpeg executable is required.');
    // Freeze array membership only. Retained buffers are immutable, even when
    // the active rolling window evicts a frame during a long encode.
    const snapshot = {...c, frames:c.frames.slice(), sounds:c.sounds.slice(), events:c.events.slice()};
    if (typeof flipped === 'boolean') snapshot.flipped = flipped;
    if (!c.rolling) capture = undefined;
    job = new AbortController();
    const timeout = setTimeout(() => job.abort(), 90_000);
    try {
      const result = await encode(ffmpeg, snapshot, job.signal);
      if (job.signal.aborted) throw Error();
      return result;
    } catch {
      // Keep the frozen manual take for a retry, even after a timeout. A
      // disconnect or cancel permanently revokes ownership of those buffers.
      if (!c.rolling && owner === generation && !capture) capture = c;
      // Neither FFmpeg diagnostics nor spawn errors may reach the browser.
      throw Error(job.signal.aborted ? 'Clip cancelled or timed out.' : 'Could not encode the clip with FFmpeg.');
    } finally {
      clearTimeout(timeout);
      job = undefined;
    }
  }

  return {start, frame, sound, pointer, status, clip, reset};
}

// Preserve what the viewer saw through uneven ACKs, including a held frame
// during a stall. Elapsed time, not the number of incoming images, sets duration.
function timeline(c) {
  const start = c.frames[0].at;
  const count = Math.max(3, Math.ceil((c.end - start) * fps / 1000));
  const frames = [];
  let index = 0;
  for (let i = 0; i < count; i++) {
    const at = start + i * 1000 / fps;
    while (index + 1 < c.frames.length && c.frames[index + 1].at <= at) index++;
    frames.push(c.frames[index]);
  }
  // Saving immediately after a new image arrives must include that image,
  // even if it arrived in the last fraction of an output frame interval.
  frames[count - 1] = c.frames.at(-1);
  const largest = c.frames.reduce((best, f) => best.width * best.height >= f.width * f.height ? best : f);
  const width = largest.width + largest.width % 2, height = largest.height + largest.height % 2;
  const stills = Array.from({length:Math.min(count, 5)}, (_, i) =>
    Math.round(i * (count - 1) / (Math.min(count, 5) - 1)));
  return {frames, start, end:c.end, width, height, count, stills};
}

// Keep adjacent 20 ms packets contiguous despite small variations or bursts
// on the socket. A longer gap leaves silence in the corresponding video time.
function audioTrack(c, {start, count}) {
  if (!c.audio || !c.sounds.length) return;
  const bytes = Buffer.alloc(Math.round(count * 16000 / fps) * 2);
  let next = 0, written = false;
  for (const packet of c.sounds) {
    if (packet.at < start) continue;
    const measured = Math.max(0, Math.round((packet.at - start - 20) * 16) * 2);
    const offset = written && measured <= next + 1920 ? next : measured;
    if (offset >= bytes.length) break;
    packet.pcm.copy(bytes, offset);
    written = true;
    next = offset + packet.pcm.length;
  }
  return written ? bytes : undefined;
}

// A small transparent RGBA plane, enlarged by FFmpeg. This avoids including
// coordinates in the process arguments and bounds the cost of multi-touch.
function* highlights(events, video, w, h) {
  const active = new Map();
  const empty = Buffer.alloc(w * h * 4);
  const radius = Math.max(4, Math.min(w, h) * .048);
  let index = 0;
  for (let i = 0; i < video.count; i++) {
    const at = i === video.count - 1 ? video.end : video.start + i * 1000 / fps;
    while (index < events.length && events[index].at <= at) {
      const e = events[index++];
      if (e.phase === 'reset') active.clear();
      else if (e.phase === 'cancel') active.delete(e.id);
      else if (e.phase === 'down' || e.phase === 'move' || active.has(e.id))
        active.set(e.id, {...e, until:e.phase === 'up' ? e.at + 150 : Infinity});
    }
    if (!active.size) { yield empty; continue; }
    const layer = Buffer.alloc(empty.length);
    const frame = video.frames[i];
    const scale = Math.min(w / frame.width, h / frame.height);
    for (const [id, p] of active) {
      if (at > p.until) { active.delete(id); continue; }
      const cx = w / 2 + (p.x - .5) * frame.width * scale;
      const cy = h / 2 + (p.y - .5) * frame.height * scale;
      for (let y = Math.max(0, Math.floor(cy - radius)); y < Math.min(h, cy + radius); y++) {
        for (let x = Math.max(0, Math.floor(cx - radius)); x < Math.min(w, cx + radius); x++) {
          const d = ((x - cx)**2 + (y - cy)**2) / (radius * radius);
          if (d <= 1) layer.writeUInt32BE(d > .78 ? 0x072431cf : d > .40 ? 0xffffffff : 0x08d8fca0, (y*w + x)*4);
        }
      }
    }
    yield layer;
  }
}

function splitImages(data, expected) {
  const frames = [];
  let pos = 0;
  while (pos < data.length && frames.length < expected) {
    const end = data.indexOf(endOfImage, pos);
    if (end < 0) throw Error();
    const frame = data.subarray(pos, end + 2);
    if (!dimensions(frame)) throw Error();
    frames.push(frame);
    pos = end + 2;
  }
  if (pos !== data.length || frames.length !== expected) throw Error();
  return frames;
}

async function collect(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function encode(ffmpeg, c, signal) {
  const video = timeline(c);
  const {count, width, height, stills} = video;
  const sound = audioTrack(c, video);
  const touches = c.touches && c.events.some(e => e.phase === 'down' || e.phase === 'move');
  const ratio = Math.min(1, 240 / Math.max(width, height));
  const w = Math.max(2, Math.round(width * ratio)), h = Math.max(2, Math.round(height * ratio));
  const rate = String(fps);
  // An adaptive stream changes JPEG dimensions. Keep one filter graph and
  // normalize every input to a fixed, even canvas without stretching it.
  let graph = '[0:v]scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:force_divisible_by=2,' +
    'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,' + (c.flipped ? 'vflip,' : '');
  if (touches) {
    graph += 'format=yuv420p[base];[' + (sound ? 2 : 1) + ':v]scale=' + width + ':' + height +
      '[dots];[base][dots]overlay=0:0,';
  }
  graph += 'format=yuv420p,split=2[movie][samples];[samples]select=' +
    stills.map(i => 'eq(n\\,' + i + ')').join('+') + '[images]';
  const args = ['-nostdin', '-v', 'error', '-filter_complex_threads', '1',
    '-threads', '1', '-max_pixels', '921600', '-reinit_filter', '0', '-f', 'mjpeg', '-framerate', rate, '-i', 'pipe:0'];
  if (sound) args.push('-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:3');
  if (touches) args.push('-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', w+'x'+h,
    '-framerate', rate, '-i', 'pipe:4');
  args.push('-filter_complex', graph, '-map', '[movie]');
  if (sound) args.push('-map', '1:a', '-c:a', 'aac', '-b:a', '48k');
  args.push('-map_metadata', '-1', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
    '-crf', '21', '-maxrate', '2600k', '-bufsize', '3000k', '-g', '48', '-bf', '0',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
    '-map', '[images]', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '3',
    '-fps_mode', 'passthrough', '-f', 'image2pipe', 'pipe:5');

  // Host-selected executable, fixed protocols and anonymous pipes only. No
  // shell, temporary files, inherited reporting flags or session credentials.
  const child = spawn(ffmpeg, args, {
    shell:false, windowsHide:true, env:process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {},
    stdio:['pipe', 'pipe', 'ignore', sound ? 'pipe' : 'ignore', touches ? 'pipe' : 'ignore', 'pipe']
  });
  // A reset can arrive before an unsuccessful spawn emits its error.
  const stop = () => {
    if (child.pid && child.exitCode === null && !child.killed) child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, {once:true});
  try {
    const [[code], bytes, images] = await Promise.all([
      once(child, 'close'),
      collect(child.stdout, maxMovie),
      collect(child.stdio[5], maxImage * stills.length),
      pipeline(video.frames.map(f => f.jpeg), child.stdin),
      sound && pipeline([sound], child.stdio[3]),
      touches && pipeline(highlights(c.events, video, w, h), child.stdio[4])
    ]);
    if (code !== 0 || bytes.toString('ascii', 4, 8) !== 'ftyp') throw Error();
    return {bytes, frames:splitImages(images, stills.length), times:stills.map(i => i/fps),
      width, height, seconds:count/fps, fps, audio:!!sound, touches};
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

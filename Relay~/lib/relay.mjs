import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { adaptiveQuality } from './quality.mjs';
import { createCapture } from './capture.mjs';
import { createRecorder } from './recorder.mjs';

const require = createRequire(import.meta.url);
process.env.WS_NO_BUFFER_UTIL = '1';
process.env.WS_NO_UTF_8_VALIDATE = '1';
const { WebSocketServer, WebSocket } = require('../vendor/ws/index.js');
const tailnet = new net.BlockList();
tailnet.addSubnet('100.64.0.0',10);
function read(name) {
  try { return readFileSync(new URL('../web/' + name, import.meta.url)); }
  catch { throw Error('PlayLink web assets are missing or unreadable.'); }
}
const page = new Map([
  ['/play/', ['text/html', read('index.html')]],
  ['/play/style.css', ['text/css', read('style.css')]],
  ['/play/share.css', ['text/css', read('share.css')]],
  ['/play/share.js', ['text/javascript', read('share.js')]],
  ['/play/capture.js', ['text/javascript', read('capture.js')]],
  ['/play/client.js', ['text/javascript', read('client.js')]]
]);
function reply(res, status, type = 'text/plain', body = '', socketOrigin = '') {
  res.writeHead(status, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src blob:; connect-src 'self' " + socketOrigin + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  });
  res.end(body);
}
function listen(server, ip, port = 0) {
  return new Promise((resolve, reject) => {
    // OS bind errors can contain the machine's private address. Do not
    // propagate them through a launcher that might display them in chat.
    const failed = error => reject(Error(error.code === 'EADDRINUSE'
      ? 'The PlayLink port is already in use.'
      : 'Cannot bind the private PlayLink listener. Check network permissions.'));
    server.once('error', failed);
    server.listen(port, ip, () => { server.off('error', failed); resolve(server.address().port); });
  });
}
function same(a, b) {
  return typeof a === 'string' && Buffer.byteLength(a) === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// After the key, each packet is a JPEG or 20 ms of signed little-endian
// 16-bit mono PCM at 16 kHz. The length prefix excludes its own four bytes.
const audioTag = Buffer.from('PLA1');
const audioLength = audioTag.length + 320 * 2;
const mediaTag = Buffer.from('PLM1');
function parsePackets(socket, key, attach, frame, sound) {
  let header = Buffer.alloc(4), target = header, offset = 0, paired = false;
  socket.setNoDelay(true);
  socket.setTimeout(3500, () => socket.destroy());
  socket.on('data', chunk => {
    let pos = 0;
    while (pos < chunk.length) {
      const n = Math.min(target.length - offset, chunk.length - pos);
      chunk.copy(target, offset, pos, pos+n);
      pos += n;
      offset += n;
      if (offset !== target.length) continue;
      offset = 0;
      if (target === header) {
        const size = header.readUInt32BE();
        if (paired ? size < 4 || size > 4*1024*1024 : size !== key.length) return socket.destroy();
        target = Buffer.allocUnsafe(size);
      } else {
        if (!paired) {
          if (!same(target.toString('utf8'),key) || !attach()) return socket.destroy();
          paired = true;
          socket.setTimeout(0);
        } else if (target.subarray(0, audioTag.length).equals(audioTag)) {
          if (target.length !== audioLength) return socket.destroy();
          sound(target);
        } else {
          if (target[0] !== 255 || target[1] !== 216 || target.at(-2) !== 255 || target.at(-1) !== 217)
            return socket.destroy();
          frame(target);
        }
        target = header;
      }
    }
  });
}

export async function startRelay({
  ip, port = 4817, mode = 'touch', project, fps = 24,
  publicOrigin, authorize, warmup = false, onEnd, audio = false, clock = () => performance.now(),
  capture = false, ffmpeg, saveDirectory
}) {
  // The launcher selects this PC's Tailscale address. Never listen on all interfaces.
  const loopback = ip === '127.0.0.1';
  if (!loopback && !(net.isIPv4(ip) && tailnet.check(ip)))
    throw Error('PlayLink requires loopback or a Tailscale IPv4 address.');
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw Error('PlayLink requires a numeric port.');
  if (mode !== 'touch' && mode !== 'view')
    throw Error('PlayLink supports game touch or view only.');
  if (!Number.isInteger(fps) || fps < 1 || fps > 60)
    throw Error('PlayLink requires a frame rate between 1 and 60.');
  if (publicOrigin !== undefined) {
    const proxy = typeof publicOrigin === 'string' && URL.canParse(publicOrigin) && new URL(publicOrigin);
    if (!loopback || !proxy || proxy.protocol !== 'https:' || proxy.origin !== publicOrigin)
      throw Error('Serve requires a canonical HTTPS origin and a loopback listener.');
  }
  if ((!loopback || publicOrigin !== undefined) && typeof authorize !== 'function')
    throw Error('Remote PlayLink requires Tailscale authorization.');

  const key = randomBytes(32).toString('hex');
  const phoneKey = randomBytes(24).toString('hex');
  const peers = new Set();
  const wss = new WebSocketServer({ noServer:true, maxPayload:2048, maxFragments:32, perMessageDeflate:false });
  const video = adaptiveQuality(fps);
  const audioAllowed = audio === true;
  const captureAllowed = capture === true && mode === 'touch';
  const recording = captureAllowed && typeof ffmpeg === 'string' && isAbsolute(ffmpeg);
  let viewer, editor, timer, waitingAck = null, seen = false, lastFrame = null;
  let frameReady = false, ended = false, audioActive = false;
  const settings = () => ({project, mode, audio:audioAllowed, capture:captureAllowed, recording, ...video.profile});
  const status = () => ({ ...settings(), audioActive, editor:!!editor, viewer:!!viewer, frameReady, ended,
    lastFrameMs:lastFrame !== null && viewer && editor ? Math.round(clock()-lastFrame) : null });
  const send = (ws, data) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
  const notify = () => send(viewer,{type:'status', state:editor ? 'playing':'waiting', ...settings()});
  const captures = captureAllowed ? createCapture({
    clock, saveDirectory, recorder:recording ? createRecorder({clock,ffmpeg}) : undefined,
    send:message=>send(viewer,message),
    deliver(header, media) {
      // Never expose a file URL. Queue the header and all tagged payloads on
      // this authenticated connection in the same turn, with no interleaving.
      const target = viewer;
      if (ended || !seen || !editor || target?.readyState !== WebSocket.OPEN ||
          target.previewDeadline || target.bufferedAmount > 256*1024) return false;
      target.previewDeadline = clock()+120000;
      send(target,header);
      for (const [index,bytes] of media.entries()) {
        target.send(Buffer.concat([mediaTag,bytes]), {binary:true}, failure=>{
          if (failure) return target.terminate();
          if (index === media.length-1) {
            target.previewDeadline = 0;
            if (viewer === target && waitingAck !== null) waitingAck = clock();
          }
        });
      }
      return true;
    }
  }) : undefined;
  function forward(data) {
    if (!editor || editor.destroyed) return;
    if (editor.writableLength > 32768) return editor.destroy();
    editor.write(JSON.stringify(data)+'\n');
  }
  function setAudio(active) {
    if (audioActive === active) return;
    audioActive = active;
    forward({type:'audio',active});
  }
  function release() {
    viewer = undefined;
    captures?.reset();
    waitingAck = lastFrame = null;
    seen = false;
    setAudio(false);
    forward({type:'reset'});
    forward({type:'watch',active:!ended && warmup && !frameReady});
    const defaults = video.reset();
    if (defaults && !ended) forward({type:'quality',...defaults});
  }
  function end() {
    if (ended) return;
    ended = true;
    frameReady = false;
    send(viewer, {type:'status',state:'ended'});
    for (const ws of wss.clients) ws.close(1000);
    release();
  }
  const source = net.createServer(socket => {
    peers.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      peers.delete(socket);
      if (editor !== socket) return;
      editor = undefined;
      captures?.reset();
      waitingAck = lastFrame = null;
      seen = frameReady = audioActive = false;
      video.reset();
      notify();
    });
    parsePackets(socket, key, () => {
      if (ended || editor) return false;
      editor = socket;
      notify();
      forward({type:'watch',active:warmup || !!viewer});
      return true;
    }, jpeg => {
      if (ended || editor !== socket) return;
      if (!frameReady) {
        frameReady = true;
        if (warmup && !viewer) forward({type:'watch',active:false});
      }
      if (viewer?.readyState !== WebSocket.OPEN || waitingAck !== null || viewer.bufferedAmount > 0) return;
      waitingAck = lastFrame = clock();
      captures?.sent(jpeg);
      viewer.send(jpeg, {binary:true});
    }, pcm => {
      // Audio never takes the frame ACK slot. Drop it instead of growing a
      // delayed playback queue behind a blocked send or a stalled viewer.
      if (ended || editor !== socket || !seen || !audioActive ||
          viewer?.readyState !== WebSocket.OPEN || viewer.bufferedAmount > 0 ||
          (waitingAck !== null && clock()-waitingAck >= 250)) return;
      viewer.send(pcm, {binary:true});
      captures?.sound(pcm.subarray(audioTag.length));
    });
  });
  source.maxConnections = 6;
  wss.on('connection', ws => {
    const deadline = setTimeout(() => ws.terminate(), 4500);
    let alive = true, count = 0, captureCount = 0, window = Date.now();
    ws.on('pong', () => {alive = true;});
    ws.check = () => {
      // A ping sent behind a large MP4 cannot be answered until it drains.
      // Still bound the transfer lifetime if the viewer disappears mid-write.
      if (ws.previewDeadline) {
        if (clock() >= ws.previewDeadline) return ws.terminate();
        alive = true;
        return;
      }
      if (!alive || (viewer === ws && waitingAck !== null && clock()-waitingAck > 12000)) return ws.terminate();
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    };
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(deadline);
      if (ws !== viewer) return;
      release();
    });
    ws.on('message', (buf, binary) => {
      if (ended || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now()-window > 1000) { count = captureCount = 0; window = Date.now(); }
      if (binary || ++count > 1800) return ws.terminate();
      let m;
      try { m = JSON.parse(buf.toString()); } catch { return ws.terminate(); }
      if (!m || typeof m !== 'object') return ws.terminate();
      if (viewer !== ws) {
        const fail = m.type !== 'join' || !same(m.key,phoneKey) ? 'expired' : viewer ? 'busy' : '';
        if (fail) {
          send(ws, {type:'status',state:fail});
          ws.close(1008);
          return;
        }
        clearTimeout(deadline);
        viewer = ws;
        notify();
        forward({type:'watch',active:true});
        return;
      }
      if (m.type === 'ack' && waitingAck !== null) {
        const elapsed = clock() - waitingAck;
        waitingAck = null;
        const displayed = m.displayed === undefined || m.displayed === true;
        captures?.acknowledged(displayed);
        if (displayed) {
          seen = true;
          const profile = video.displayed(elapsed);
          if (profile) {
            forward({type:'quality',...profile});
            notify();
          }
        }
        return;
      }
      if (!editor || !seen) return;
      if (m.type === 'audio' && audioAllowed && typeof m.active === 'boolean') {
        setAudio(m.active);
        return;
      }
      if (mode === 'view') return;
      if (m.type === 'capture' && captures) {
        if (++captureCount > 24) return ws.terminate();
        captures.command(m,audioActive);
        return;
      }
      if (m.type === 'end' && typeof onEnd === 'function') {
        end();
        onEnd();
        return;
      }
      if (m.type === 'reset') {
        captures?.pointer({phase:'reset'});
        forward({type:'reset'});
        return;
      }
      if (m.type !== 'pointer' || !Number.isInteger(m.id) || m.id<1 || m.id>10 ||
          !['down','move','up','cancel'].includes(m.phase) ||
          ![m.x,m.y].every(v=>Number.isFinite(v) && v>=0 && v<=1)) return;
      const point = {id:m.id, phase:m.phase, x:m.x, y:m.y};
      forward({type:'pointer', ...point});
      captures?.pointer(point);
    });
  });

  let origin, authority;
  // Both the static player and its WebSocket upgrade use the same access policy.
  // Never use forwarded headers to derive the expected host, scheme or peer.
  function allowed(req) {
    if (ended || !authority || req.method !== 'GET' || req.headers.host !== authority ||
        req.headersDistinct.host.length !== 1 || req.headersDistinct.origin?.length > 1 ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) return false;
    try { return authorize === undefined || authorize(req) === true; }
    catch { return false; }
  }
  const phone = http.createServer({headersTimeout:10000, requestTimeout:15000}, (req, res) => {
    if (!allowed(req) || !page.has(req.url)) return reply(res,404);
    reply(res,200,...page.get(req.url),origin.replace(/^http/,'ws'));
  });
  phone.maxConnections = 40;
  phone.on('upgrade', (req, socket, head) => {
    if (!allowed(req) || req.url !== '/live' || req.headers.origin !== origin ||
        wss.clients.size >= 8) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection',ws));
  });

  const close = async () => {
    end();
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    for (const peer of peers) peer.destroy();
    await Promise.all([phone, source].filter(s=>s.listening).map(s=>new Promise(resolve=>{
      s.close(resolve);
      s.closeAllConnections?.();
    })));
    wss.close();
  };
  try {
    const editorPort = await listen(source,'127.0.0.1');
    const phonePort = await listen(phone,ip,port);
    origin = publicOrigin ?? 'http://'+ip+':'+phonePort;
    authority = new URL(origin).host;
    const url = origin+'/play/#'+phoneKey;
    timer = setInterval(()=>{for (const ws of wss.clients) ws.check();},5000);
    return {url, editorPort, phonePort, key, status, end, close};
  } catch (error) { await close(); throw error; }
}

'use strict';

const byId = id => document.getElementById(id);
const stage = byId('stage');
const canvas = byId('game');
const ctx = canvas.getContext('2d', { alpha: false });
const contacts = new Map();
let socket, reconnectTimer, panelTimer;
let state = '', mode = 'view', project = '', attempt = 0;
let generation = 0, decoding = -1, pending = null;
let frameCount = 0, fps = 0, measuringSince = 0;
let pageHidden = false, blurred = false, frozen = false, wasHidden = document.hidden;
const hidden = () => pageHidden || blurred || frozen || document.hidden || document.prerendering;

// The invitation lives only for this page's lifetime. A reload needs a fresh tap.
let invitation = location.hash.slice(1);
function clearAddress() {
  try {
    if (location.hash || history.state) history.replaceState(null, '', location.pathname);
    return true;
  } catch { return false; } // Prerendering can restrict history until activation.
}

function send(data, target = socket) {
  if (target && target.readyState === WebSocket.OPEN) target.send(JSON.stringify(data));
}

function resetInput() {
  if (state === 'playing' && mode === 'touch') send({ type: 'reset' });
  const keys = [...contacts.keys()];
  contacts.clear();
  for (const key of keys) {
    if (canvas.hasPointerCapture(key)) canvas.releasePointerCapture(key);
  }
}

const messages = {
  connecting: ['Connecting', 'Connecting to Unity', 'Looking for your PlayLink session…'],
  offline: ['Offline', 'Reconnecting', 'Check your connection. PlayLink will keep trying.'],
  waiting: ['Paired', 'Waiting for Unity', 'The Game View will appear here when it’s ready.'],
  playing: ['Paired', 'Starting Game View', 'Waiting for the first frame…'],
  busy: ['In use', 'Another device is connected', 'PlayLink will connect when that device leaves.'],
  expired: ['Expired', 'This link has expired', 'Ask the host for a fresh playtest link.'],
  missing: ['Unpaired', 'Open your playtest link', 'Use the full invitation link to join this session.'],
  restricted: ['Unpaired', 'Open in your browser', 'This window can’t remove the private link from your address bar.'],
  ending: ['Ending', 'Ending playtest', 'Waiting for confirmation…'],
  uncertain: ['Disconnected', 'Couldn’t confirm the end', 'Check with the host before joining again.'],
  ended: ['Ended', 'Playtest ended', 'You can close this tab.'],
  left: ['Disconnected', 'You left the session', 'Open your original invitation to watch again.']
};

function show(next) {
  if (next === state) return;
  if (state === 'playing') {
    // Remove even the last bitmap before the page can be cached or redisplayed.
    stage.hidden = true;
    capture?.reset();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    byId('lobby').hidden = false;
    stopAudio();
    sound.hidden = true;
    resetInput();
    ++generation;
    if (pending) acknowledge(pending);
    pending = null;
    setPanel(false);
  }
  state = next;
  const [label, headline, detail] = messages[next];
  byId('badge').dataset.state = next;
  byId('badge').textContent = label;
  byId('headline').textContent = headline;
  byId('detail').textContent = detail;
  byId('retry').hidden = !['offline', 'busy'].includes(next);
  if (next === 'playing') {
    fps = frameCount = 0;
    measuringSince = performance.now();
  }
}

function cancelRetry() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function disconnect() {
  cancelRetry();
  if (state === 'playing') show('connecting');
  const old = socket;
  socket = null;
  if (old) old.close();
}

function scheduleRetry() {
  cancelRetry();
  if (!invitation || hidden()) return;
  const delay = state === 'busy' ? 3200 : Math.min(500 * 2 ** attempt++, 5000);
  const retry = setTimeout(() => {
    if (retry === reconnectTimer && invitation && !hidden()) connect();
  }, delay);
  reconnectTimer = retry;
}

function connect() {
  disconnect();
  if (!clearAddress() && !hidden()) {
    invitation = '';
    return show('restricted');
  }
  if (!invitation) return show('missing');
  if (state !== 'busy' && state !== 'offline') show('connecting');
  if (hidden()) return;
  let connection;
  try {
    connection = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/live');
  } catch {
    show('offline');
    scheduleRetry();
    return;
  }
  socket = connection;
  let busy = false;
  connection.binaryType = 'arraybuffer';
  connection.onopen = () => {
    if (socket !== connection) return;
    if (hidden()) return disconnect();
    send({ type: 'join', key: invitation });
  };
  connection.onmessage = ({ data }) => {
    if (socket !== connection) return;
    if (typeof data !== 'string') {
      // Audio (PLA1) and previews (PLM1) never use the live JPEG ACK slot.
      const tag = data.byteLength >= 4 ? new DataView(data).getUint32(0) : 0;
      if (tag === 0x504c4d31) {
        capture?.media(new Uint8Array(data, 4));
        return;
      }
      if (tag === 0x504c4131) {
        if (data.byteLength === 644) playAudio(new DataView(data));
        return;
      }
      const frame = { connection, generation, data: new Blob([data], { type: 'image/jpeg' }) };
      if (state !== 'playing' || hidden()) return acknowledge(frame);
      if (pending) acknowledge(pending);
      pending = frame;
      if (decoding !== generation) drawNext();
      return;
    }
    let status;
    try { status = JSON.parse(data); } catch { return; }
    if (status?.type !== 'status') return capture?.message(status);
    if (status.state === 'ended' || status.state === 'expired') {
      invitation = '';
      show(status.state);
      disconnect();
      return;
    }
    if (state === 'ending' || !['waiting', 'playing', 'busy'].includes(status.state)) return;
    cancelRetry();
    attempt = 0;
    const nextMode = status.mode === 'touch' ? 'touch' : 'view';
    if (mode !== nextMode) {
      if (contacts.size) resetInput();
      mode = nextMode;
      setPanel(false);
    }
    byId('inputMode').textContent = mode === 'touch' ? 'Touch' : 'View only';
    project = status.project || '';
    byId('project').textContent = project;
    byId('title').textContent = project || 'PlayLink';
    show(status.state);
    sound.hidden = state !== 'playing' || status.audio !== true || !AudioEngine;
    if (sound.hidden) stopAudio();
    capture?.configure(status);
    updateStats();
    busy = state === 'busy';
    if (busy) scheduleRetry();
  };
  connection.onclose = () => {
    if (socket !== connection) return;
    socket = null;
    if (state === 'ending') return endUnconfirmed();
    if (!busy) show('offline');
    scheduleRetry();
  };
}

function acknowledge(frame, displayed = false) {
  send(displayed ? { type: 'ack' } : { type: 'ack', displayed: false }, frame.connection);
}

// Playback is opt-in on each connection. A muted or background page has no
// audio graph. Disconnecting the output also silences already scheduled audio.
const AudioEngine = window.AudioContext || window.webkitAudioContext;
const sound = byId('sound');
let player = null;
const canListen = () => !sound.hidden && !stage.hidden && !hidden() &&
  state === 'playing' && socket?.readyState === WebSocket.OPEN;

function stopAudio() {
  if (!player) return;
  const old = player;
  player = null;
  sound.setAttribute('aria-pressed', 'false');
  capture?.updateAudio();
  if (old.active) send({ type: 'audio', active: false });
  old.output?.disconnect();
  old.context.onstatechange = null;
  old.context.close().catch(() => {});
}

sound.onclick = async () => {
  setPanel(false);
  if (player) return stopAudio();
  if (!canListen()) return;
  let request;
  try {
    const context = new AudioEngine({ latencyHint: 'interactive' });
    request = player = { context, next: 0, active: false };
    request.output = context.createGain();
    request.output.connect(context.destination);
    await context.resume();
    if (player !== request) return; // Muted or disconnected during resume.
    if (!canListen() || context.state !== 'running') return stopAudio();
    context.onstatechange = () => {
      if (player === request && context.state !== 'running') stopAudio();
    };
    request.active = true;
    sound.setAttribute('aria-pressed', 'true');
    send({ type: 'audio', active: true });
    capture?.updateAudio();
  } catch {
    if (!request || request === player) {
      stopAudio();
      sound.hidden = true;
    }
  }
};

function playAudio(packet) {
  if (!player?.active || !canListen()) return;
  const { context, output } = player;
  const now = context.currentTime;
  // Start with two packets of headroom. Drop excess bursts instead of building
  // an ever-growing queue. At most 120 ms of mono PCM is scheduled ahead.
  if (context.state !== 'running' || player.next > now + 0.1) return;
  try {
    const audio = context.createBuffer(1, 320, 16000);
    const samples = audio.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = packet.getInt16(4 + 2 * i, true) / 32768;
    }
    const node = context.createBufferSource();
    node.buffer = audio;
    node.connect(output);
    const start = player.next > now ? player.next : now + 0.04;
    node.start(start);
    player.next = start + audio.duration;
  } catch { stopAudio(); }
}

async function decode(blob) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(blob); } catch { /* Try the browser's image decoder. */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// One decode in progress plus at most one waiting frame, even on a slow phone.
async function drawNext() {
  const stream = generation;
  decoding = stream;
  while (stream === generation && pending) {
    const frame = pending;
    pending = null;
    let image, displayed = false;
    try {
      image = await decode(frame.data);
      if (frame.connection !== socket || frame.generation !== generation || hidden()) continue;
      const changed = canvas.width !== image.width || canvas.height !== image.height;
      if (changed) {
        canvas.width = image.width;
        canvas.height = image.height;
      }
      ctx.drawImage(image, 0, 0);
      if (stage.hidden || changed) {
        stage.hidden = false;
        byId('lobby').hidden = true;
        fit();
      }
      frameCount++;
      displayed = true;
      const now = performance.now();
      if (now - measuringSince >= 1000) {
        fps = Math.round(1000 * frameCount / (now - measuringSince));
        measuringSince = now;
        frameCount = 0;
        updateStats();
      }
    } catch {
      if (frame.connection === socket && frame.generation === generation && state === 'playing' && stage.hidden) {
        byId('detail').textContent = 'Could not display that frame. Waiting for the next one…';
      }
    } finally {
      image?.close?.();
      acknowledge(frame, displayed);
    }
  }
  if (decoding === stream) decoding = -1;
}

function fit() {
  if (stage.hidden) return;
  const css = getComputedStyle(stage);
  const width = stage.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
  const height = stage.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
  const ratio = Math.min(width / canvas.width, height / canvas.height);
  canvas.style.width = (canvas.width * ratio) + 'px';
  canvas.style.height = (canvas.height * ratio) + 'px';
}

if ('ResizeObserver' in window) new ResizeObserver(fit).observe(stage);
window.addEventListener('resize', fit);

// Keep the IDs small and stable across drags. Ignore starts in the letterbox.
function pointer(event) {
  if (stage.hidden || mode !== 'touch' || state !== 'playing' || hidden() || capture?.open()) return;
  const phase = {
    pointerdown: 'down', pointermove: 'move', pointerup: 'up',
    pointercancel: 'cancel', lostpointercapture: 'cancel'
  }[event.type];
  const key = event.pointerId;
  let id = contacts.get(key);
  if (phase === 'down') {
    if (id || event.button !== 0 || contacts.size >= 10) return;
    id = 1;
    const used = new Set(contacts.values());
    while (used.has(id)) id++;
    try { canvas.setPointerCapture(key); } catch { return; }
    contacts.set(key, id);
  } else if (!id) return;
  if (event.cancelable) event.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const clamp = value => Math.max(0, Math.min(1, value));
  // The optional flip compensates for GPU readback order. Input always follows
  // the displayed game, measured from the top left of the visible image.
  send({ type: 'pointer', id, phase,
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height) });
  if (phase === 'up' || phase === 'cancel') contacts.delete(key);
}

for (const name of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(name, pointer);
}
canvas.addEventListener('contextmenu', event => event.preventDefault());

function updateStats() {
  byId('stats').textContent = canvas.width + '×' + canvas.height + ' · ' + (fps || '…') + ' fps';
}

function setPanel(open, confirming = false) {
  clearTimeout(panelTimer);
  byId('panel').hidden = !open;
  byId('leave').hidden = mode !== 'view';
  byId('end').hidden = mode !== 'touch' || confirming;
  byId('confirmation').hidden = mode !== 'touch' || !confirming;
  byId('toggle').setAttribute('aria-expanded', String(open));
  if (open) {
    updateStats();
    panelTimer = setTimeout(() => setPanel(false), 8000);
  }
}
byId('toggle').onclick = () => setPanel(byId('panel').hidden);
byId('leave').onclick = () => {
  if (mode !== 'view' || state !== 'playing' || stage.hidden || byId('panel').hidden) return;
  invitation = '';
  show('left');
  disconnect();
};
byId('end').onclick = () => {
  if (mode === 'touch' && !byId('panel').hidden && !stage.hidden) setPanel(true, true);
};
byId('cancelEnd').onclick = () => setPanel(true);
byId('confirmEnd').onclick = () => {
  if (mode !== 'touch' || state !== 'playing' || stage.hidden || hidden() || byId('confirmation').hidden ||
      socket?.readyState !== WebSocket.OPEN) return;
  show('ending');
  invitation = '';
  send({ type: 'end' });
  reconnectTimer = setTimeout(endUnconfirmed, 5000);
};
function endUnconfirmed() {
  if (state !== 'ending') return;
  disconnect();
  show('uncertain');
}
document.addEventListener('pointerdown', event => {
  if (!byId('controls').contains(event.target)) setPanel(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') setPanel(false);
});
byId('flip').onclick = () => {
  const flipped = canvas.classList.toggle('flipped');
  byId('flip').setAttribute('aria-pressed', String(flipped));
  setPanel(false);
};

const root = document.documentElement;
const fullscreen = () => document.fullscreenElement || document.webkitFullscreenElement;
byId('expand').hidden = !(document.fullscreenEnabled || document.webkitFullscreenEnabled);
byId('expand').onclick = async () => {
  setPanel(false);
  try {
    if (fullscreen()) await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else await (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
  } catch {
    byId('expand').hidden = true;
  }
};
for (const name of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(name, () => {
    byId('expandText').textContent = fullscreen() ? 'Exit full screen' : 'Full screen';
    fit();
  });
}

function joinWhenVisible() {
  if (invitation && !socket && !hidden()) connect();
}
function suspend() {
  if (state === 'ending') endUnconfirmed();
  else disconnect();
}
// A browser can keep visibilityState visible while a different tab or window
// has focus. Stay disconnected across network changes until the user returns.
window.addEventListener('blur', () => {
  blurred = true;
  suspend();
});
window.addEventListener('focus', () => {
  blurred = false;
  joinWhenVisible();
});
document.addEventListener('freeze', () => {
  frozen = true;
  suspend();
});
document.addEventListener('resume', () => {
  if (!frozen) return;
  frozen = false;
  blurred = false;
  joinWhenVisible();
});
document.addEventListener('visibilitychange', () => {
  if (wasHidden && !document.hidden) blurred = false;
  wasHidden = document.hidden;
  if (document.hidden) suspend();
  else joinWhenVisible();
});
document.addEventListener('prerenderingchange', joinWhenVisible);
window.addEventListener('pagehide', () => {
  pageHidden = true;
  suspend();
});
window.addEventListener('pageshow', event => {
  if (!pageHidden && !event.persisted) return;
  pageHidden = false;
  frozen = false;
  blurred = false;
  joinWhenVisible();
});
window.addEventListener('online', () => { if (state === 'offline') joinWhenVisible(); });
window.addEventListener('hashchange', () => {
  invitation = location.hash.slice(1);
  show('connecting');
  connect();
});
byId('retry').onclick = () => { show('connecting'); connect(); };
const capture = window.PlayLinkCapture?.({
  send,
  ready: () => !stage.hidden && !hidden() && mode === 'touch' && state === 'playing' &&
    socket?.readyState === WebSocket.OPEN,
  listening: () => player?.active === true,
  // The relay may still be buffering game audio for an armed replay.
  muteLive: muted => { if (player?.output?.gain) player.output.gain.value = muted ? 0 : 1; },
  flipped: () => canvas.classList.contains('flipped'),
  metrics: () => ({ width: canvas.width, height: canvas.height, fps }),
  opening: () => { setPanel(false); if (contacts.size) resetInput(); }
});
connect();

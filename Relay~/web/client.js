'use strict';

const byId = id => document.getElementById(id);
const stage = byId('stage');
const canvas = byId('game');
const ctx = canvas.getContext('2d', { alpha: false });
const contacts = new Map();
let socket, reconnectTimer, panelTimer;
let state = '', mode = 'view', project = '', attempt = 0;
let generation = 0, decoding = false, pending = null;
let frameCount = 0, fps = 0, measuringSince = 0;

// Strip the invitation from the address bar. Only this history entry needs
// the key for reconnects and reloads. Never put it in a request URL.
function remember(key) {
  try { history.replaceState(key ? { playLinkKey: key } : null, '', location.pathname); }
  catch { /* Some embedded browsers restrict history while prerendering. */ }
  return key;
}
let invitation = remember(location.hash.slice(1) || history.state?.playLinkKey || '');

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
  ending: ['Ending', 'Ending playtest', 'Waiting for confirmation…'],
  uncertain: ['Disconnected', 'Couldn’t confirm the end', 'Check with the host before joining again.'],
  ended: ['Ended', 'Playtest ended', 'You can close this tab.'],
  left: ['Disconnected', 'You left the session', 'Open your original invitation to watch again.']
};

function show(next) {
  if (next === state) return;
  if (state === 'playing') {
    resetInput();
    ++generation;
    if (pending) acknowledge(pending);
    pending = null;
    setPanel(false);
    stage.hidden = true;
    byId('lobby').hidden = false;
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

function disconnect() {
  clearTimeout(reconnectTimer);
  resetInput();
  const old = socket;
  socket = null;
  if (old) old.close();
}

function scheduleRetry() {
  clearTimeout(reconnectTimer);
  if (!invitation || document.hidden) return;
  const delay = state === 'busy' ? 3200 : Math.min(500 * 2 ** attempt++, 5000);
  reconnectTimer = setTimeout(connect, delay);
}

function connect() {
  disconnect();
  if (!invitation) return show('missing');
  if (state !== 'busy' && state !== 'offline') show('connecting');
  if (document.hidden || document.prerendering) return;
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
  connection.binaryType = 'blob';
  connection.onopen = () => {
    if (socket !== connection) return;
    if (document.hidden || document.prerendering) return disconnect();
    send({ type: 'join', key: invitation });
  };
  connection.onmessage = ({ data }) => {
    if (socket !== connection) return;
    if (typeof data !== 'string') {
      const frame = { connection, generation, data };
      if (state !== 'playing' || document.hidden) return acknowledge(frame);
      if (pending) acknowledge(pending);
      pending = frame;
      if (!decoding) drawNext();
      return;
    }
    let status;
    try { status = JSON.parse(data); } catch { return; }
    if (status?.type !== 'status') return;
    if (status.state === 'ended' || status.state === 'expired') {
      invitation = remember('');
      show(status.state);
      disconnect();
      return;
    }
    if (state === 'ending' || !['waiting', 'playing', 'busy'].includes(status.state)) return;
    clearTimeout(reconnectTimer);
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
  decoding = true;
  while (pending) {
    const frame = pending;
    pending = null;
    let image, displayed = false;
    try {
      image = await decode(frame.data);
      if (frame.connection !== socket || frame.generation !== generation || document.hidden) continue;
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
      if (frame.connection === socket && state === 'playing' && stage.hidden) {
        byId('detail').textContent = 'Could not display that frame. Waiting for the next one…';
      }
    } finally {
      image?.close?.();
      acknowledge(frame, displayed);
    }
  }
  decoding = false;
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
  if (stage.hidden || mode !== 'touch' || state !== 'playing' || document.hidden) return;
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
  invitation = remember('');
  show('left');
  disconnect();
};
byId('end').onclick = () => {
  if (mode === 'touch' && !byId('panel').hidden && !stage.hidden) setPanel(true, true);
};
byId('cancelEnd').onclick = () => setPanel(true);
byId('confirmEnd').onclick = () => {
  if (mode !== 'touch' || state !== 'playing' || stage.hidden || document.hidden || byId('confirmation').hidden ||
      socket?.readyState !== WebSocket.OPEN) return;
  show('ending');
  invitation = remember('');
  send({ type: 'end' });
  reconnectTimer = setTimeout(endUnconfirmed, 5000);
};
function endUnconfirmed() {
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

function loseFocus() {
  resetInput();
  setPanel(false);
}
window.addEventListener('blur', loseFocus);
function joinWhenVisible() {
  if (invitation && !socket && !document.hidden && !document.prerendering) connect();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) loseFocus();
  else joinWhenVisible();
});
document.addEventListener('prerenderingchange', joinWhenVisible);
window.addEventListener('pagehide', () => {
  if (state === 'ending') endUnconfirmed();
  else disconnect();
});
window.addEventListener('pageshow', event => { if (event.persisted) joinWhenVisible(); });
window.addEventListener('online', () => { if (state === 'offline') connect(); });
window.addEventListener('hashchange', () => {
  invitation = remember(location.hash.slice(1));
  show('connecting');
  connect();
});
byId('retry').onclick = () => { show('connecting'); connect(); };
connect();

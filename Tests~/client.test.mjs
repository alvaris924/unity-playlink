// Exercise the shipping script without a browser, network connection or Unity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as settle } from 'node:timers/promises';

const source = readFileSync(new URL('../Relay~/web/client.js', import.meta.url), 'utf8');
const markup = readFileSync(new URL('../Relay~/web/index.html', import.meta.url), 'utf8');

class Element {
  constructor() {
    this.style = {};
    this.dataset = {};
    this.listeners = {};
    this.captured = new Set();
  }
  addEventListener(event, callback) { this.listeners[event] = callback; }
  fire(type, fields = {}) { this.listeners[type]?.({ type, ...fields }); }
  setAttribute(key, value) { this[key] = value; }
  hasPointerCapture(id) { return this.captured.has(id); }
  setPointerCapture(id) { this.captured.add(id); }
  releasePointerCapture(id) { this.captured.delete(id); }
}

function phone(hash = '#example', { hidden = false, prerendering = false, historyState = null,
  AudioContext, decodeFrame } = {}) {
  const document = new Element();
  Object.assign(document, { hidden, prerendering });
  const window = new Element();
  window.AudioContext = AudioContext;
  const elements = {};
  for (const [tag, id] of markup.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    elements[id] = Object.assign(new Element(), { hidden: /\bhidden\b/.test(tag) });
  }
  document.getElementById = id => elements[id];
  document.documentElement = new Element();
  document.fullscreenEnabled = true;
  document.documentElement.requestFullscreen = async () => {
    document.fullscreenElement = document.documentElement;
    document.fire('fullscreenchange');
  };
  document.exitFullscreen = async () => {
    document.fullscreenElement = null;
    document.fire('fullscreenchange');
  };
  const { stage, game } = elements;
  const draws = [];
  const classes = new Set();
  game.classList = { toggle(name) {
    if (classes.delete(name)) return false;
    classes.add(name);
    return true;
  }};
  Object.assign(stage, { clientWidth: 390, clientHeight: 840 });
  game.getContext = () => ({
    drawImage(frame) {
      game.visibleFrame = frame.id;
      draws.push(frame.id);
    },
    clearRect(x, y, width, height) {
      assert.deepEqual([x, y, width, height], [0, 0, game.width, game.height]);
      game.visibleFrame = null;
    }
  });
  game.getBoundingClientRect = () => {
    const width = parseFloat(game.style.width), height = parseFloat(game.style.height);
    return { left: (stage.clientWidth - width) / 2, top: (stage.clientHeight - height) / 2, width, height };
  };

  const connections = [];
  class Socket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      connections.push(this);
    }
    open() { this.readyState = 1; this.onopen(); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; this.onclose(); }
    status(state, mode = 'touch', audio = false) {
      this.onmessage({ data: JSON.stringify({ type: 'status', state, mode, audio, project: 'Test project' }) });
    }
    frame(id, width = 720, height = 1440) {
      const data = Uint8Array.of(255, 216, 255, 217).buffer;
      this.onmessage({ data: Object.assign(data, { id, width, height }) });
    }
    get acks() { return this.sent.filter(message => message.type === 'ack').length; }
    get pointers() { return this.sent.filter(message => message.type === 'pointer'); }
  }

  const timers = new Map();
  const location = { protocol: 'https:', host: 'example.test:8101', pathname: '/play/', hash };
  const history = {
    state: historyState,
    replaceState(state, _, url) {
      assert.equal(url, '/play/');
      this.state = state;
      location.hash = '';
    }
  };
  runInNewContext(source, {
    document, window, location, history, performance, WebSocket: Socket,
    getComputedStyle: () => ({ paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0 }),
    setTimeout(callback, delay) { timers.set(callback, delay); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
    Blob: class { constructor([frame]) { Object.assign(this, frame); } },
    async createImageBitmap(frame) {
      if (decodeFrame) return decodeFrame(frame);
      if (frame.id === 'invalid') throw new Error('Bad JPEG');
      return frame;
    },
    URL: { createObjectURL() { return 'blob:invalid'; }, revokeObjectURL() {} },
    Image: class { async decode() { throw new Error('Bad JPEG'); } }
  });

  return {
    ...elements, window, document, location, history, draws, connections, timers,
    socket: connections[0],
    retryNow() {
      assert.equal(timers.size, 1);
      const callback = timers.keys().next().value;
      timers.delete(callback);
      callback();
      return connections.at(-1);
    },
    pointer(phase, pointerId = 44, clientX = 195, clientY = 420) {
      if (phase === 'lostpointercapture') game.releasePointerCapture(pointerId);
      game.fire(phase, { pointerId, button: 0, clientX, clientY, cancelable: true, preventDefault() {} });
    }
  };
}

test('join with fragment only, accept input after first frame and map portrait letterboxing', async () => {
  const p = phone(), s = p.socket;
  assert.equal(s.url, 'wss://example.test:8101/live');
  s.open();
  assert.deepEqual(s.sent, [{ type: 'join', key: 'example' }]);
  s.status('waiting');
  assert.equal(p.stage.hidden, true);
  assert.equal(p.project.textContent, 'Test project');
  s.status('playing');
  p.pointer('pointerdown');
  s.frame(1);
  assert.equal(s.acks, 0);
  await settle();
  assert.equal(p.stage.hidden, false);
  assert.equal(p.inputMode.textContent, 'Touch');
  assert.equal(p.leave.hidden, true);
  assert.equal(p.end.hidden, false);
  assert.equal(s.acks, 1);
  assert.equal(s.pointers.length, 0);
  assert.deepEqual(p.game.getBoundingClientRect(), { width: 390, height: 780, top: 30, left: 0 });
  p.pointer('pointerdown', 515, 97.5, 225);
  assert.equal(p.game.hasPointerCapture(515), true);
  p.pointer('pointermove', 515, 450, 5);
  p.pointer('pointerup', 515, 195, 810);
  p.pointer('lostpointercapture', 515);
  assert.deepEqual(s.pointers, [
    { type: 'pointer', id: 1, phase: 'down', x: 0.25, y: 0.25 },
    { type: 'pointer', id: 1, phase: 'move', x: 1, y: 0 },
    { type: 'pointer', id: 1, phase: 'up', x: 0.5, y: 1 }
  ]);

  Object.assign(p.stage, { clientWidth: 840, clientHeight: 390 });
  p.window.fire('resize');
  assert.deepEqual(p.game.getBoundingClientRect(), { width: 195, height: 390, top: 0, left: 322.5 });
  p.pointer('pointerdown', 516, 322.5, 195);
  assert.deepEqual(s.pointers.at(-1), { type: 'pointer', id: 1, phase: 'down', x: 0, y: 0.5 });
});

test('map ten contacts, cancel lost capture once and release all on blur', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  await settle();
  for (let i = 0; i < 11; i++) p.pointer('pointerdown', 600 + i);
  assert.deepEqual(s.pointers.map(m => m.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  p.pointer('lostpointercapture', 602);
  p.pointer('pointercancel', 602);
  assert.equal(s.pointers.length, 11);
  assert.equal(s.pointers.at(-1).phase, 'cancel');
  assert.equal(s.pointers.at(-1).id, 3);
  p.pointer('pointerdown', 640);
  assert.equal(s.pointers.at(-1).id, 3);
  p.window.fire('blur');
  p.pointer('pointermove', 600);
  assert.deepEqual(s.sent.at(-1), { type: 'reset' });
  p.pointer('pointerdown');
  assert.equal(p.game.captured.size, 0);
  assert.equal(s.pointers.length, 12);
  assert.equal(s.readyState, 3);
});

test('downgrading to view releases active contacts and cancels the end prompt', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing', 'touch');
  s.frame(1);
  await settle();
  p.pointer('pointerdown', 1);
  p.toggle.onclick();
  p.end.onclick();
  assert.equal(p.confirmation.hidden, false);
  assert.equal(s.pointers.length, 1);
  s.status('playing', 'view');
  assert.equal(p.confirmation.hidden, true);
  assert.equal(p.inputMode.textContent, 'View only');
  p.confirmEnd.onclick();
  assert.deepEqual(s.sent.at(-1), { type: 'reset' });
  p.pointer('pointerup', 1);
  p.pointer('pointerdown', 2);
  assert.equal(s.pointers.length, 1);
});

test('viewers can flip, use fullscreen and leave without sending control messages', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing', 'view');
  s.frame(1);
  await settle();
  assert.equal(p.inputMode.textContent, 'View only');
  p.toggle.onclick();
  assert.equal(p.end.hidden, true);
  assert.equal(p.leave.hidden, false);
  p.flip.onclick();
  assert.equal(p.flip['aria-pressed'], 'true');
  p.toggle.onclick();
  await p.expand.onclick();
  assert.equal(p.expandText.textContent, 'Exit full screen');
  p.toggle.onclick();
  await p.expand.onclick();
  assert.equal(p.expandText.textContent, 'Full screen');
  p.pointer('pointerdown');
  p.toggle.onclick();
  p.end.onclick();
  p.confirmEnd.onclick();
  assert.equal(p.confirmation.hidden, true);
  p.leave.onclick();
  assert.deepEqual(s.sent, [{ type: 'join', key: 'example' }, { type: 'ack' }]);
  assert.equal(p.badge.dataset.state, 'left');
  assert.equal(p.stage.hidden, true);
  assert.equal(s.readyState, 3);
  assert.equal(p.history.state, null);
  p.window.fire('blur');
  p.window.fire('focus');
  p.document.fire('freeze');
  p.document.fire('resume');
  p.window.fire('online');
  p.window.fire('pageshow', { persisted: true });
  p.document.fire('visibilitychange');
  assert.equal(p.connections.length, 1);
  assert.equal(p.timers.size, 0);
});

test('unknown modes fall back to view only', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing', 'unsupported');
  s.frame(1);
  await settle();
  p.pointer('pointerdown');
  p.toggle.onclick();
  assert.equal(p.inputMode.textContent, 'View only');
  assert.equal(p.end.hidden, true);
  assert.equal(s.pointers.length, 0);
});

test('acknowledge failed and skipped frames, drop stale decodes across Play Mode sessions', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame('invalid');
  await settle();
  assert.equal(p.stage.hidden, true);
  assert.equal(s.acks, 1);
  assert.deepEqual(s.sent.at(-1), { type: 'ack', displayed: false });
  s.frame(1);
  s.frame(2);
  s.frame(3);
  await settle();
  assert.deepEqual(p.draws, [1, 3]);
  assert.equal(s.acks, 4);
  assert.deepEqual(s.sent.at(-1), { type: 'ack' });
  s.frame(4);
  s.status('waiting');
  s.status('playing');
  await settle();
  assert.equal(s.acks, 5);
  assert.equal(p.stage.hidden, true);
  s.frame(5);
  await settle();
  assert.deepEqual(p.draws, [1, 3, 5]);
});

test('reset on leaving, retry after disconnect, and require a new frame after rejoining', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  await settle();
  p.pointer('pointerdown');
  s.close();
  assert.equal(p.stage.hidden, true);
  assert.equal(p.game.visibleFrame, null);
  assert.equal(p.game.hasPointerCapture(44), false);
  const next = p.retryNow();
  next.open();
  assert.deepEqual(next.sent, [{ type: 'join', key: 'example' }]);
  next.status('playing');
  s.frame(2);
  p.pointer('pointerdown');
  assert.equal(next.pointers.length, 0);
  next.frame(3);
  await settle();
  assert.deepEqual(p.draws, [1, 3]);
  p.pointer('pointerdown');
  assert.equal(next.pointers.length, 1);
  p.window.fire('pagehide');
  assert.deepEqual(next.sent.at(-1), { type: 'reset' });
  assert.equal(next.readyState, 3);
  assert.equal(p.stage.hidden, true);
  assert.equal(p.game.visibleFrame, null);
  assert.equal(p.timers.size, 0);
  p.window.fire('pageshow', { persisted: true });
  assert.equal(p.connections.length, 3);
  assert.equal(p.stage.hidden, true);
});

test('missing and expired keys wait for user action, busy sessions retry automatically', () => {
  const p = phone('');
  assert.equal(p.connections.length, 0);
  p.location.protocol = 'http:';
  p.location.hash = '#second';
  p.window.fire('hashchange');
  const socket = p.connections[0];
  assert.equal(socket.url, 'ws://example.test:8101/live');
  socket.open();
  socket.status('busy');
  socket.close();
  assert.equal(p.badge.dataset.state, 'busy');
  const offline = p.retryNow();
  offline.close();
  assert.equal(p.badge.dataset.state, 'offline');
  const next = p.retryNow();
  next.open();
  next.status('expired');
  assert.equal(p.timers.size, 0);
  assert.equal(p.stage.hidden, true);
});

test('wait until visible and keep the invitation only in memory across network changes', () => {
  const p = phone('#invite', { hidden: true, prerendering: true });
  assert.equal(p.connections.length, 0);
  assert.equal(p.location.hash, '');
  assert.equal(p.history.state, null);
  p.document.prerendering = false;
  p.document.fire('prerenderingchange');
  assert.equal(p.connections.length, 0);
  p.document.hidden = false;
  p.document.fire('visibilitychange');
  const first = p.connections[0];
  first.open();
  assert.deepEqual(first.sent, [{ type: 'join', key: 'invite' }]);
  first.close();
  p.window.fire('online');
  assert.equal(p.timers.size, 0);
  const second = p.connections[1];
  second.open();
  assert.deepEqual(second.sent, first.sent);
  const reload = phone('', { historyState: { playLinkKey: 'old-key' } });
  assert.equal(reload.connections.length, 0);
  assert.equal(reload.badge.dataset.state, 'missing');
  assert.equal(reload.history.state, null);
  second.status('expired');
  p.window.fire('pageshow', { persisted: true });
  assert.equal(p.connections.length, 2);
});

test('backgrounding clears pixels and releases input immediately, even with a pending decode', async () => {
  let finish;
  const p = phone('#test', { decodeFrame(frame) {
    if (frame.id !== 2) return frame;
    return new Promise(resolve => { finish = () => resolve(frame); });
  } });
  const s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  await settle();
  assert.equal(p.game.visibleFrame, 1);
  p.pointer('pointerdown');
  s.frame(2);
  s.frame(3);
  p.document.hidden = true;
  p.document.fire('visibilitychange');
  assert.equal(p.game.visibleFrame, null);
  assert.equal(p.stage.hidden, true);
  assert.equal(p.game.hasPointerCapture(44), false);
  assert.equal(s.readyState, 3);
  p.window.fire('online');
  assert.equal(p.connections.length, 1);
  p.document.hidden = false;
  p.document.fire('visibilitychange');
  const next = p.connections[1];
  next.open();
  assert.deepEqual(next.sent, [{ type: 'join', key: 'test' }]);
  next.status('playing');
  assert.equal(p.stage.hidden, true);
  next.frame(4);
  await settle();
  assert.equal(p.game.visibleFrame, 4);
  finish();
  await settle();
  assert.deepEqual(p.draws, [1, 4]);
  assert.equal(next.acks, 1);
  next.status('ended');
  assert.equal(p.game.visibleFrame, null);
  assert.equal(p.stage.hidden, true);
});

test('do not claim the viewer slot if a new tab is hidden before its socket opens', () => {
  const p = phone();
  p.document.hidden = true;
  p.socket.open();
  assert.equal(p.socket.sent.length, 0);
  assert.equal(p.socket.readyState, 3);
  p.document.hidden = false;
  p.document.fire('visibilitychange');
  p.connections[1].open();
  assert.deepEqual(p.connections[1].sent, [{ type: 'join', key: 'example' }]);
});

test('end requires a visible frame and explicit confirmation in the same open panel', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  p.end.onclick();
  p.confirmEnd.onclick();
  assert.equal(s.sent.length, 1);
  p.cancelEnd.onclick();
  p.toggle.onclick();
  s.frame(1);
  await settle();
  p.toggle.onclick();
  p.end.onclick();
  assert.equal(p.confirmation.hidden, false);
  p.cancelEnd.onclick();
  p.confirmEnd.onclick();
  assert.equal(p.confirmation.hidden, true);
  p.end.onclick();
  p.document.fire('keydown', { key: 'Escape' });
  assert.equal(p.confirmation.hidden, true);
  p.toggle.onclick();
  p.end.onclick();
  p.retryNow(); // menu closes after inactivity
  p.confirmEnd.onclick();
  assert.equal(s.sent.filter(m => m.type === 'end').length, 0);
  p.toggle.onclick();
  p.end.onclick();
  p.confirmEnd.onclick();
  p.confirmEnd.onclick();
  assert.equal(p.badge.dataset.state, 'ending');
  assert.deepEqual(s.sent.slice(-2), [{ type: 'reset' }, { type: 'end' }]);
  assert.equal(s.sent.filter(m => m.type === 'end').length, 1);
  s.status('ended');
  assert.equal(s.readyState, 3);
  assert.equal(p.stage.hidden, true);
  assert.equal(p.retry.hidden, true);
  assert.equal(p.badge.dataset.state, 'ended');
  assert.equal(p.history.state, null);
  p.window.fire('blur');
  p.window.fire('focus');
  p.document.fire('freeze');
  p.document.fire('resume');
  p.window.fire('online');
  p.window.fire('pagehide');
  p.window.fire('pageshow', { persisted: true });
  p.document.fire('visibilitychange');
  assert.equal(p.connections.length, 1);
  assert.equal(p.timers.size, 0);
});

test('relay-initiated end is terminal and never shows a stale frame', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  s.status('ended');
  await settle();
  assert.deepEqual(p.draws, []);
  assert.equal(p.badge.dataset.state, 'ended');
  assert.equal(p.timers.size, 0);
});

test('lost confirmation does not claim success or reconnect', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  await settle();
  p.toggle.onclick();
  p.end.onclick();
  p.confirmEnd.onclick();
  s.close();
  p.window.fire('online');
  assert.equal(p.badge.dataset.state, 'uncertain');
  assert.equal(p.connections.length, 1);
  assert.equal(p.timers.size, 0);
});

test('end confirmation times out if the socket stalls, then a fresh link can still join', async () => {
  const p = phone(), s = p.socket;
  s.open();
  s.status('playing');
  s.frame(1);
  await settle();
  p.toggle.onclick();
  p.end.onclick();
  p.confirmEnd.onclick();
  p.retryNow();
  assert.equal(s.readyState, 3);
  assert.equal(p.badge.dataset.state, 'uncertain');
  assert.equal(p.timers.size, 0);
  p.location.hash = '#fresh';
  p.window.fire('hashchange');
  p.connections[1].open();
  assert.deepEqual(p.connections[1].sent, [{ type: 'join', key: 'fresh' }]);
});

// Synthetic PCM and an in-memory scheduler. These tests never use sound devices.
function audioFixture(resume) {
  const contexts = [];
  class AudioContext {
    constructor() {
      contexts.push(this);
      this.state = 'suspended';
      this.currentTime = 1;
      this.sources = [];
      this.destination = {};
    }
    async resume() {
      if (resume) await resume();
      if (this.state !== 'closed') this.state = 'running';
    }
    async close() { this.state = 'closed'; }
    createGain() {
      return {
        connect: node => { this.connected = node === this.destination; },
        disconnect: () => { this.connected = false; }
      };
    }
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      return { channels, data, rate, duration: length / rate, getChannelData: () => data };
    }
    createBufferSource() {
      const node = { connect() {}, start: at => this.sources.push({ at, buffer: node.buffer }) };
      return node;
    }
  }
  return { ...phone('#example', { AudioContext }), contexts };
}

function audioPacket(length = 644) {
  const data = new ArrayBuffer(length);
  const packet = new DataView(data);
  packet.setUint32(0, 0x504c4131);
  packet.setInt16(4, -32768, true);
  packet.setInt16(6, 32767, true);
  return { data };
}

for (const mode of ['touch', 'view']) {
  test(mode + ' mode only plays opted-in audio after first frame, with bounded scheduling and no video ACKs', async () => {
    const p = audioFixture(), s = p.socket;
    s.open();
    s.status('playing', mode);
    assert.equal(p.sound.hidden, true);
    s.status('playing', mode, true);
    s.onmessage(audioPacket());
    await p.sound.onclick();
    assert.equal(p.contexts.length, 0);
    assert.equal(s.acks, 0);
    s.frame(1);
    await settle();
    assert.equal(p.sound.hidden, false);
    assert.equal(p.contexts.length, 0);
    assert.deepEqual(s.sent.at(-1), { type: 'ack' });
    await p.sound.onclick();
    assert.deepEqual(s.sent.at(-1), { type: 'audio', active: true });
    assert.equal(p.sound['aria-pressed'], 'true');
    const [ctx] = p.contexts;
    assert.equal(ctx.connected, true);
    s.onmessage(audioPacket(642));
    assert.equal(ctx.sources.length, 0);
    for (let i = 0; i < 50; i++) s.onmessage(audioPacket());
    assert.equal(s.acks, 1);
    const [{ buffer, at }, second] = ctx.sources;
    assert.deepEqual([buffer.channels, buffer.data.length, buffer.rate], [1, 320, 16000]);
    assert.deepEqual(Array.from(buffer.data.slice(0, 3)), [-1, 32767 / 32768, 0]);
    assert.equal(second.at, at + buffer.duration);
    assert.ok(ctx.sources.at(-1).at <= ctx.currentTime + 0.1);
    ctx.currentTime += 1;
    s.onmessage(audioPacket());
    assert.ok(ctx.sources.at(-1).at > ctx.currentTime);
    const count = ctx.sources.length;
    await p.sound.onclick();
    assert.equal(ctx.connected, false);
    assert.equal(ctx.state, 'closed');
    assert.equal(p.sound['aria-pressed'], 'false');
    assert.deepEqual(s.sent.at(-1), { type: 'audio', active: false });
    s.onmessage(audioPacket());
    assert.equal(ctx.sources.length, count);
    assert.equal(s.acks, 1);
  });
}

test('background, reconnect, host revocation and end silence audio without automatic replay', async () => {
  const p = audioFixture();
  async function listen(s) {
    s.open();
    s.status('playing', 'touch', true);
    s.frame(1);
    await settle();
    assert.ok(!s.sent.some(m => m.type === 'audio'));
    await p.sound.onclick();
  }
  await listen(p.socket);
  p.document.hidden = true;
  p.document.fire('visibilitychange');
  assert.equal(p.contexts[0].connected, false);
  assert.equal(p.contexts[0].state, 'closed');
  assert.equal(p.socket.readyState, 3);
  p.document.hidden = false;
  p.document.fire('visibilitychange');
  const s = p.connections[1];
  await listen(s);
  s.status('playing', 'touch', true);
  assert.equal(p.contexts[1].connected, true);
  s.status('playing', 'touch', false);
  assert.equal(p.sound.hidden, true);
  assert.equal(p.contexts[1].connected, false);
  s.status('playing', 'touch', true);
  await p.sound.onclick();
  s.status('ended');
  assert.equal(p.contexts[2].connected, false);
  assert.equal(p.contexts[2].state, 'closed');
});

test('a delayed audio unlock cannot subscribe after the page leaves', async () => {
  let unlock;
  const p = audioFixture(() => new Promise(resolve => { unlock = resolve; }));
  const s = p.socket;
  s.open();
  s.status('playing', 'view', true);
  s.frame(1);
  await settle();
  const action = p.sound.onclick();
  p.window.fire('pagehide');
  unlock();
  await action;
  assert.equal(p.contexts[0].connected, false);
  assert.equal(p.contexts[0].state, 'closed');
  assert.ok(!s.sent.some(m => m.type === 'audio'));
});

test('unsupported or blocked playback leaves the video usable', async () => {
  for (const p of [phone(), audioFixture(async () => { throw new Error('Playback blocked'); })]) {
    const s = p.socket;
    s.open();
    s.status('playing', 'touch', true);
    s.frame(1);
    await settle();
    if (!p.sound.hidden) await p.sound.onclick();
    assert.equal(p.sound.hidden, true);
    s.onmessage(audioPacket());
    s.frame(2);
    await settle();
    assert.deepEqual(p.draws, [1, 2]);
    assert.equal(s.acks, 2);
    assert.ok(!s.sent.some(m => m.type === 'audio'));
  }
});

for (const [target, away, back] of [['window', 'blur', 'focus'], ['document', 'freeze', 'resume']]) {
  test(away + ' suspends visible playback, ' + back + ' waits for a fresh frame and audio opt-in', async () => {
    const p = audioFixture(), s = p.socket;
    s.open();
    s.status('playing', 'touch', true);
    s.frame(1);
    await settle();
    await p.sound.onclick();
    p.pointer('pointerdown');
    p.toggle.onclick();
    p.end.onclick();
    assert.equal(p.confirmation.hidden, false);
    p[target].fire(away);
    assert.equal(p.document.hidden, false);
    assert.equal(p.game.visibleFrame, null);
    assert.equal(p.stage.hidden, true);
    assert.equal(p.game.captured.size, 0);
    assert.equal(p.contexts[0].connected, false);
    assert.equal(p.contexts[0].state, 'closed');
    assert.equal(p.confirmation.hidden, true);
    assert.equal(p.timers.size, 0);
    assert.equal(s.readyState, 3);
    p.window.fire('online');
    p.document.fire('visibilitychange');
    p.window.fire('pageshow', { persisted: false });
    if (away === 'freeze') p.window.fire('focus');
    assert.equal(p.connections.length, 1);
    p[target].fire(back);
    p[target].fire(back);
    assert.equal(p.connections.length, 2);
    const next = p.connections[1];
    next.open();
    next.status('playing', 'touch', true);
    s.frame(2);
    await settle();
    assert.equal(p.stage.hidden, true);
    assert.deepEqual(next.sent, [{ type: 'join', key: 'example' }]);
    next.frame(3);
    await settle();
    assert.deepEqual(p.draws, [1, 3]);
    assert.equal(p.sound['aria-pressed'], 'false');
  });
}

test('a stale retry and online events cannot bypass blur or replace a fresh socket', () => {
  const p = phone();
  p.socket.close();
  const queued = p.timers.keys().next().value;
  p.window.fire('blur');
  assert.equal(p.timers.size, 0);
  p.window.fire('online');
  queued();
  assert.equal(p.connections.length, 1);
  p.document.hidden = true;
  p.document.fire('visibilitychange');
  p.window.fire('focus');
  assert.equal(p.connections.length, 1);
  p.window.fire('blur');
  p.document.hidden = false;
  p.document.fire('visibilitychange');
  p.window.fire('online');
  queued();
  assert.equal(p.connections.length, 2);
  assert.equal(p.connections[1].readyState, 0);
});

test('focus and resume wait for page restoration and prerender activation', () => {
  const p = phone('#example', { prerendering: true });
  p.window.fire('blur');
  p.document.fire('freeze');
  p.window.fire('focus');
  p.document.fire('resume');
  assert.equal(p.connections.length, 0);
  p.document.prerendering = false;
  p.document.fire('prerenderingchange');
  p.window.fire('blur');
  p.window.fire('pagehide');
  p.document.fire('freeze');
  p.document.fire('resume');
  p.window.fire('focus');
  assert.equal(p.connections.length, 1);
  p.window.fire('pageshow', { persisted: true });
  assert.equal(p.connections.length, 2);
});

// Exercise the shipped review panel with fake media, a fake canvas and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../Relay~/web/share.js', import.meta.url), 'utf8');

function panel({ native = true, microphone, screenshot = false } = {}) {
  const sent = [], opened = [], drawn = [], labels = [], urls = new Map();
  const nodes = new Map();
  class Element {
    value = '';
    children = [];
    append(...items) { this.children.push(...items); }
    removeAttribute(key) { delete this[key]; }
    replaceChildren() { this.cleared = true; }
    decode() { return Promise.resolve(); }
    scrollIntoView() {}
    load() {}
    pause() {}
  }
  function $(selector) {
    if (!nodes.has(selector)) nodes.set(selector, new Element());
    return nodes.get(selector);
  }
  const root = new Element();
  root.querySelector = $;
  const canvas = $('canvas');
  canvas.getContext = () => ({
    canvas, fillRect() {}, measureText: s => ({width:s.length * 12}),
    drawImage: img => drawn.push(urls.get(img.src)), fillText: text => labels.push(text)
  });
  canvas.toBlob = (done, type) => done(new Blob(['rendered proof'], {type}));
  const navigator = {
    share: async payload => sent.push(payload), canShare: () => native,
    mediaDevices:{ getUserMedia:microphone }
  };
  const window = { open: (...args) => opened.push(args), isSecureContext:!!microphone, MediaRecorder:class {} };
  let counter = 0;
  runInNewContext(source, {
    window, navigator, Blob, File, setTimeout, clearTimeout,
    Image:class extends Element { naturalWidth = 360; naturalHeight = 720; },
    document:{ createElement: () => new Element() },
    URL:{
      createObjectURL(blob) { const url = 'blob:local-' + ++counter; urls.set(url, blob); return url; },
      revokeObjectURL(url) { urls.delete(url); }
    }
  });
  const frames = [new Blob(['first']), new Blob(['last'])];
  window.PlayLinkReview.show(root, screenshot ? {kind:'image',blob:frames[0]} : {
    kind:'video', blob:new Blob(['original recording']), frames, times:[0,29.9],
    audio:true, touches:true, fps:24, streamFps:14, seconds:30, project:'Excluded title'
  });
  $('.voice-note').open = true;
  const approve = $('.approval input');
  return {
    $, root, urls, drawn, labels, frames, sent, opened, canvas, note:$('textarea'),
    build:$('[data-build]').onclick, share:$('[data-share]').onclick, clear:window.PlayLinkReview.clear,
    allow() { approve.checked = true; approve.onchange(); }
  };
}

test('sensitive note patterns block rendering, approval and sending', async () => {
  const p = panel();
  for (const note of ['https://example.test/', '/play/#example', 'guest' + '@' + 'example.test',
    'player ID', 'pa\u200bssword', 'ＡＰＩ key', '/tmp/fixture']) {
    p.note.value = note;
    await p.build();
    assert.match(p.$('[role=status]').textContent, /private/i);
    assert.equal(p.$('[data-result]').hidden, true);
    assert.equal(p.$('.approval input').disabled, true);
    await p.share();
  }
  assert.equal(p.drawn.length, 0);
  assert.equal(p.sent.length, 0);
});

test('only the approved JPEG goes to the share sheet, with selected images and no original media or URL', async () => {
  const p = panel();
  p.note.value = 'The button stayed open.';
  const first = p.$('.film').children[0].children[1];
  first.checked = false;
  await p.build();
  assert.deepEqual(p.drawn, [p.frames[1]]);
  assert.ok(p.labels.includes(p.note.value));
  assert.ok(p.labels.includes('+29.9 s'));
  assert.ok(!p.labels.join(' ').includes('Excluded title'));
  assert.equal(p.$('[data-proof]').hidden, false);
  await p.share();
  assert.equal(p.sent.length, 0);
  p.allow();
  await p.share();
  assert.equal(p.sent.length, 1);
  const [payload] = p.sent;
  assert.deepEqual(Object.keys(payload), ['files']);
  assert.equal(payload.files.length, 1);
  const [file] = payload.files;
  assert.equal(file.name, 'Playtest-review.jpg');
  assert.equal(file.type, 'image/jpeg');
  assert.equal(file.lastModified, 0);
  assert.equal(await file.text(), 'rendered proof');
  assert.equal(await file.text(), await p.urls.get(p.$('[data-proof]').src).text());
  first.checked = true;
  first.onchange();
  assert.equal(p.$('.approval input').checked, false);
  assert.equal(p.$('[data-save]').href, undefined);
  await p.share();
  assert.equal(p.sent.length, 1);
});

test('manual fallback requires approval and opens only blank chats without query, fragment or referrer', async () => {
  const p = panel({native:false,screenshot:true});
  await p.build();
  assert.equal(p.$('[data-share]').hidden, true);
  assert.equal(p.$('[data-save]').hidden, true);
  p.$('[data-chat]').onclick();
  assert.equal(p.opened.length, 0);
  p.allow();
  assert.equal(p.$('[data-save]').href, p.$('[data-proof]').src);
  p.$('[data-chat]').onclick();
  p.$('[data-claude]').onclick();
  assert.deepEqual(p.opened, [
    ['https://chatgpt.com/', '_blank', 'noopener,noreferrer'],
    ['https://claude.ai/new', '_blank', 'noopener,noreferrer']
  ]);
  p.note.oninput();
  assert.equal(p.$('[data-save]').hidden, true);
  assert.equal(p.$('[data-proof]').src, undefined);
  assert.equal(p.sent.length, 0);
});

test('reset revokes media, drops notes and approval and prevents a queued send', async () => {
  const p = panel();
  p.note.value = 'A local note';
  await p.build();
  p.allow();
  p.clear();
  assert.equal(p.root.cleared, true);
  assert.equal(p.note.value, '');
  assert.equal(p.$('.approval input').checked, false);
  assert.equal(p.canvas.width, 0);
  assert.equal(p.urls.size, 0);
  await p.share();
  p.$('[data-chat]').onclick();
  assert.equal(p.sent.length + p.opened.length, 0);
});

test('a pending JPEG render cannot recreate a preview after the panel closes', async () => {
  const p = panel();
  const {promise, resolve} = Promise.withResolvers();
  p.canvas.toBlob = done => resolve(done);
  const pending = p.build();
  const finish = await promise;
  p.clear();
  finish(new Blob(['late proof'], {type:'image/jpeg'}));
  await pending;
  assert.equal(p.urls.size, 0);
  assert.equal(p.$('[data-proof]').src, undefined);
});

test('the microphone requires a tap and is released if permission arrives after reset', async () => {
  let request, grant, stopped = false;
  const p = panel({microphone: options => {
    request = structuredClone(options);
    return new Promise(resolve => { grant = resolve; });
  }});
  assert.equal(request, undefined);
  const pending = p.$('[data-voice]').onclick();
  assert.deepEqual(request, {audio:true,video:false});
  p.clear();
  grant({getTracks: () => [{stop: () => { stopped = true; }}]});
  await pending;
  assert.ok(stopped);
  assert.equal(p.urls.size, 0);
  assert.equal(p.sent.length, 0);
});

test('closing the voice section cancels permission even after it reopens', async () => {
  let grant, stopped = 0;
  const p = panel({microphone: () => new Promise(resolve => { grant = resolve; })});
  const pending = p.$('[data-voice]').onclick();
  const section = p.$('.voice-note');
  section.open = false;
  section.ontoggle();
  section.open = true;
  grant({getTracks: () => [{stop: () => stopped++}]});
  await pending;
  assert.equal(stopped,1);
  assert.equal(p.$('[data-mic-hint]').textContent, undefined);
});

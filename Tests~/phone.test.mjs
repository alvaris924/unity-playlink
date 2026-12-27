import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const web = asset => readFileSync(new URL('../Relay~/web/' + asset, import.meta.url), 'utf8');
const page = web('index.html');

function phone() {
  const elements = {};
  for (const [tag, id] of page.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    elements[id] = {
      hidden: /\bhidden\b/.test(tag), checked:false, dataset:{},
      setAttribute(key, value) { this[key] = value; },
      removeAttribute(key) { delete this[key]; },
      showModal() { this.open = true; }, close() { this.open = false; },
      pause() { this.paused = true; }, load() { this.loaded = true; }
    };
  }
  const sent = [], urls = new Set();
  const state = { ready: true, listening: false, flipped: false, media: null };
  const window = {
    PlayLinkReview:{
      show(root, media) { assert.equal(root, elements.review); state.media = media; },
      clear() { state.media = null; }
    }
  };
  runInNewContext(web('capture.js'), {
    window, document: {getElementById: id => elements[id]}, Blob,
    URL: {
      createObjectURL() { urls.add('blob:preview'); return 'blob:preview'; },
      revokeObjectURL(url) { assert.equal(urls.delete(url), true); }
    }
  });
  const api = window.PlayLinkCapture({
    ready: () => state.ready, listening: () => state.listening, flipped: () => state.flipped,
    send: data => sent.push(structuredClone(data)), muteLive: muted => { state.muted = muted; },
    metrics: () => ({ width:720, height:360, fps:24 }), opening() {}
  });
  const enable = (options = {}) => api.configure({
    state:'playing', mode:'touch', capture:true, recording:true, ...options
  });
  return { ...elements, api, enable, sent, urls, state };
}

test('only a ready touch viewer with permission can start recording, with separate audio consent', () => {
  const p = phone();
  for (const options of [{ mode:'view' }, { state:'waiting' }, { capture:false }]) {
    p.enable(options);
    p.captureToggle.onclick();
    p.recordNow.onclick();
    assert.equal(p.captureToggle.hidden, true);
    assert.equal(p.sent.length, 0);
  }
  p.enable({ recording:false });
  p.captureToggle.onclick();
  assert.equal(p.recordControls.hidden, true);
  p.armReplay.onclick();
  assert.equal(p.sent.length, 0);
  p.api.reset();
  p.state.ready = false;
  p.enable();
  p.recordNow.onclick();
  p.state.ready = true;
  p.captureToggle.onclick();
  assert.equal(p.includeAudio.disabled, true);
  p.state.listening = true;
  p.api.updateAudio();
  assert.equal(p.includeAudio.disabled, false);
  assert.equal(p.includeAudio.checked, false);
  p.includeAudio.checked = p.drawTouches.checked = p.state.flipped = true;
  p.recordNow.onclick();
  p.recordNow.onclick();
  assert.deepEqual(p.sent, [{type:'capture',action:'start',rolling:false,audio:true,touches:true,flipped:true}]);
  p.api.message({ type:'recorder', active:true, rolling:false, seconds:6 });
  assert.equal(p.capturePanel.open, false);
  assert.equal(p.quickText.textContent, 'Stop 0:06');
  p.captureQuick.onclick();
  assert.deepEqual(p.sent.at(-1), { type:'capture', action:'clip', flipped:true });
  p.api.reset();
  assert.equal(p.includeAudio.checked, false);
  assert.equal(p.drawTouches.checked, false);
  assert.equal(p.captureQuick.hidden, true);
});

test('one tap saves a replay for review, separate laptop save is idempotent, discard keeps replay armed', () => {
  const p = phone();
  p.enable();
  p.captureToggle.onclick();
  p.armReplay.onclick();
  assert.deepEqual(p.sent, [{type:'capture',action:'start',rolling:true,audio:false,touches:false,flipped:false}]);
  p.api.message({ type:'recorder', active:true, rolling:true, seconds:29.95 });
  assert.equal(p.quickText.textContent, 'Save 30s');
  p.captureQuick.onclick();
  p.api.message({ type:'preview', kind:'video', id:'sample', count:3, seconds:30, times:[0,30], fps:16 });
  p.api.media(Uint8Array.of(1));
  p.api.media(Uint8Array.of(2));
  assert.equal(p.state.media, null);
  p.api.media(Uint8Array.of(3));
  assert.equal(p.state.media.blob.type, 'video/mp4');
  assert.equal(p.state.media.frames.length, 2);
  assert.deepEqual(p.state.media.times, [0,30]);
  assert.equal(p.state.media.frames[0].type, 'image/jpeg');
  assert.equal(p.state.media.fps, 16);
  assert.equal(p.state.media.streamFps, 24);
  assert.equal(p.stillRecording.textContent.trim(), 'Replay continues.');
  assert.equal(p.state.muted, true);
  assert.equal(p.phoneDownload.href, 'blob:preview');
  assert.equal(p.phoneDownload.download, 'PlayLink-clip.mp4');
  assert.equal(p.sent.length, 2);
  p.saveLaptop.onclick();
  p.saveLaptop.onclick();
  assert.deepEqual(p.sent.at(-1), {type:'capture',action:'save',id:'sample'});
  p.api.message({ type:'saved', id:'sample' });
  p.saveLaptop.onclick();
  assert.equal(p.sent.length, 3);
  assert.equal(p.saveLaptop.disabled, true);
  p.discardPreview.onclick();
  assert.equal(p.stillRecording.textContent, '');
  assert.deepEqual(p.sent.at(-1), {type:'capture',action:'discard',id:'sample'});
  assert.equal(p.urls.size, 0);
  assert.equal(p.state.media, null);
  assert.equal(p.videoPreview.paused, true);
  assert.equal(p.videoPreview.src, undefined);
  assert.equal(p.state.muted, false);
  assert.equal(p.captureQuick.hidden, false);
  p.captureToggle.onclick();
  p.cancelCapture.onclick();
  assert.deepEqual(p.sent.at(-1), {type:'capture',action:'cancel'});
});

test('reset, expiry and permission revocation clear every screenshot reference', () => {
  for (const clear of [p=>p.api.reset(), p=>p.enable({mode:'view'}),
    p=>p.api.message({type:'discarded',id:'sample'})]) {
    const p = phone();
    p.enable({ recording:false });
    p.captureToggle.onclick();
    p.screenshot.onclick();
    p.api.message({ type:'preview', kind:'image', id:'sample', count:1 });
    p.api.media(Uint8Array.of(1));
    assert.equal(p.state.media.blob.type, 'image/jpeg');
    assert.equal(p.imagePreview.hidden, false);
    assert.equal(p.state.media.frames.length, 0);
    clear(p);
    assert.equal(p.phoneDownload.href, undefined);
    assert.equal(p.imagePreview.src, undefined);
    assert.equal(p.state.media, null);
    assert.equal(p.urls.size, 0);
    assert.equal(p.capturePreview.hidden, true);
  }
});

test('late media after interrupted preview cannot reappear on reconnect', () => {
  const p = phone();
  p.enable();
  p.captureToggle.onclick();
  p.armReplay.onclick();
  p.api.message({type:'recorder',active:true,rolling:true,seconds:7});
  p.captureQuick.onclick();
  p.api.message({type:'preview',kind:'video',id:'sample',count:2});
  p.api.media(Uint8Array.of(1));
  p.api.reset();
  p.enable();
  p.api.media(Uint8Array.of(2));
  assert.equal(p.urls.size, 0);
  assert.equal(p.state.media, null);
  assert.equal(p.capturePanel.open, false);
  assert.equal(p.captureQuick.hidden, true);
});

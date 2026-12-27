import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { createRecorder } from '../Relay~/lib/recorder.mjs';

const ffmpeg = process.env.PLAYLINK_FFMPEG;
const integration = {skip:!ffmpeg && 'Set PLAYLINK_FFMPEG to an absolute FFmpeg executable.'};
const idle = {active:false, rolling:false, seconds:0, full:false, audio:false, touches:false};
const down = {id:1, phase:'down', x:.25, y:.25};
// A short SOF header for testing accounting without a decoder.
const stub = Buffer.from('ffd8ffc0000b080040008001011100ffd9', 'hex');

function setup(t, executable = ffmpeg) {
  let now = 0;
  const recorder = createRecorder({clock:() => now, ffmpeg:executable});
  t.after(() => recorder.reset());
  return {recorder, at:ms => { now = ms; }};
}

test('nothing before opt-in or after reset is retained, and options require booleans', async t => {
  const {recorder, at} = setup(t);
  recorder.frame(stub);
  recorder.pointer(down);
  recorder.sound(Buffer.alloc(640));
  at(500);
  assert.deepEqual(recorder.status(), idle);
  recorder.start({rolling:'yes', audio:1, touches:{}});
  assert.deepEqual(recorder.status(), {...idle, active:true});
  assert.throws(() => recorder.start(), /progress/);
  await assert.rejects(recorder.clip(), /displayed/);
  recorder.frame(stub);
  recorder.reset();
  assert.deepEqual(recorder.status(), idle);
  await assert.rejects(recorder.clip(), /displayed/);
});

test('the rolling window forgets displayed frames once they are older than 30 seconds', async t => {
  const {recorder, at} = setup(t);
  recorder.start({rolling:true, audio:true, touches:true});
  for (let i = 0; i <= 40; i++) {
    at(i * 1000);
    recorder.frame(stub);
    recorder.sound(Buffer.alloc(640));
    recorder.pointer(down);
  }
  assert.deepEqual(recorder.status(), {active:true, rolling:true, seconds:30, full:false, audio:true, touches:true});
  at(70_001);
  assert.equal(recorder.status().seconds, 0);
  await assert.rejects(recorder.clip(), /displayed/);
});

test('manual recording freezes at its time or frame limit until explicitly saved or reset', t => {
  const {recorder, at} = setup(t);
  recorder.start({audio:true});
  recorder.frame(stub);
  at(119_000);
  assert.equal(recorder.status().full, false);
  at(127_000);
  recorder.frame(stub);
  assert.deepEqual(recorder.status(), {...idle, audio:true, active:true, seconds:120, full:true});
  recorder.reset();
  recorder.start();
  for (let i = 0; i < 3001; i++) recorder.frame(stub);
  assert.equal(recorder.status().full, true);
  assert.equal(recorder.status().active, true);
});

test('oversized or invalid images cannot reach the encoder', async t => {
  const {recorder} = setup(t);
  recorder.start();
  const huge = Buffer.from(stub);
  huge.writeUInt16BE(65535, 7);
  for (const frame of [null, {}, Buffer.alloc(0), Buffer.from('ffd8ffd9','hex'), huge,
    Buffer.concat([stub.subarray(0, -2), Buffer.alloc(1024*1024), stub.subarray(-2)])])
    recorder.frame(frame);
  await assert.rejects(recorder.clip(), /displayed/);
});

test('no PATH lookup and no executable name or private path in errors', async t => {
  const unsafe = setup(t, 'ffmpeg').recorder;
  unsafe.start();
  unsafe.frame(stub);
  await assert.rejects(unsafe.clip(), /local FFmpeg/);
  const missing = setup(t, resolve('nonexistent-private-location', 'ffmpeg.exe')).recorder;
  missing.start();
  missing.frame(stub);
  await assert.rejects(missing.clip(), {message:'Could not encode the clip with FFmpeg.'});
  assert.deepEqual(missing.status(), {...idle, active:true, full:true});
});

test('failed manual encoding preserves the frozen take for retry until discarded', async t => {
  const {recorder, at} = setup(t, resolve('missing-encoder', 'ffmpeg.exe'));
  recorder.start({audio:true, touches:true});
  recorder.frame(stub);
  recorder.sound(Buffer.alloc(640));
  recorder.pointer(down);
  at(1500);
  const frozen = {active:true, full:true, seconds:1.5, rolling:false, audio:true, touches:true};
  await assert.rejects(recorder.clip(), /encode/);
  assert.deepEqual(recorder.status(), frozen);
  at(130_000);
  recorder.frame(stub);
  recorder.sound(Buffer.alloc(640));
  recorder.pointer(down);
  await assert.rejects(recorder.clip(), /encode/);
  assert.deepEqual(recorder.status(), frozen);
  recorder.reset();
  assert.deepEqual(recorder.status(), idle);
  await assert.rejects(recorder.clip(), /displayed/);
});

test('a reset during manual encoding prevents late restoration with or without a new viewer', async t => {
  const {recorder} = setup(t, resolve('missing-encoder', 'ffmpeg.exe'));
  for (const reconnect of [false, true]) {
    recorder.start({audio:true, touches:true});
    recorder.frame(stub);
    const pending = recorder.clip();
    recorder.reset();
    if (reconnect) recorder.start();
    await assert.rejects(pending, /cancelled/);
    assert.deepEqual(recorder.status(), {...idle, active:reconnect});
    await assert.rejects(recorder.clip(), /displayed/);
  }
});

// Optional end-to-end checks. All fixtures, video, audio and screenshots stay in RAM.
function run(args, input) {
  const result = spawnSync(ffmpeg, ['-v', 'error', ...args, 'pipe:1'], {
    windowsHide:true, input, timeout:15_000, maxBuffer:4 * 1024 * 1024
  });
  assert.equal(result.status, 0, 'FFmpeg fixture or decode failed.');
  return result.stdout;
}

function jpeg(pattern) {
  return run(['-f', 'lavfi', '-i', pattern, '-frames:v', '1', '-f', 'mjpeg']);
}

function pixels(image) {
  return run(['-f', 'mjpeg', '-i', 'pipe:0', '-frames:v', '1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo'], image);
}

test('real MP4 export keeps wall-clock pacing, adaptive resolution and game PCM gaps', integration, async t => {
  const {recorder, at} = setup(t);
  const blue = jpeg('color=blue:size=96x48');
  const green = jpeg('color=lime:size=160x80');
  const red = jpeg('color=red:size=128x64');
  recorder.start({audio:true});
  recorder.frame(blue);
  recorder.pointer(down);
  const pcm = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) pcm.writeInt16LE(Math.round(14000*Math.sin(2*Math.PI*i/16)), i*2);
  for (let i = 1; i <= 100; i++) {
    at(i*20);
    if (i === 35) recorder.frame(green);
    if (i === 65) recorder.frame(red);
    if (i <= 20 || i > 75) recorder.sound(pcm);
  }
  const ready = recorder.clip();
  assert.deepEqual(recorder.status(), idle);
  await assert.rejects(recorder.clip(), /already/);
  const result = await ready;
  assert.equal(result.bytes.toString('ascii', 4, 8), 'ftyp');
  assert.equal(result.audio, true);
  assert.equal(result.touches, false);
  assert.equal(result.seconds, 2);
  assert.equal(result.fps, 24);
  assert.deepEqual([result.width, result.height], [160, 80]);
  assert.equal(result.frames.length, 5);
  assert.deepEqual(result.times.map(time => time * result.fps), [0, 12, 24, 35, 47]);
  const video = run(['-i', 'pipe:0', '-vf', 'scale=1:1', '-fps_mode', 'passthrough',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo'], result.bytes);
  assert.equal(video.length, 48*3);
  assert.ok(video[2] > 200 && video[24*3+1] > 200 && video[47*3] > 200);
  const audio = run(['-i', 'pipe:0', '-map', '0:a', '-f', 's16le', '-ar', '16000'], result.bytes);
  const peak = offset => {
    let value = 0;
    for (let i = offset; i < offset + 3200; i += 2) value = Math.max(value, Math.abs(audio.readInt16LE(i)));
    return value;
  };
  assert.ok(peak(6400) > 10000 && peak(32000) < 100 && peak(54400) > 10000);
});

test('flipped clips and JPEGs share visible, temporary tap rings and no unrequested audio', integration, async t => {
  const {recorder, at} = setup(t);
  const image = jpeg('color=black:size=160x96,drawbox=x=0:y=48:w=160:h=48:color=red:t=fill');
  recorder.start({rolling:true, touches:true});
  recorder.frame(image);
  recorder.sound(Buffer.alloc(640));
  recorder.pointer(down);
  at(20);
  recorder.pointer({...down, phase:'up'});
  at(1000);
  const ready = recorder.clip({flipped:true});
  assert.equal(recorder.status().active, true);
  at(1200);
  recorder.frame(jpeg('color=blue:size=160x96'));
  const clip = await ready;
  assert.equal(clip.audio, false);
  assert.equal(clip.touches, true);
  assert.equal(clip.seconds, 1);
  assert.ok(!clip.bytes.includes(Buffer.from('mp4a')));
  const first = pixels(clip.frames[0]), last = pixels(clip.frames.at(-1));
  const pos = (24*160+40)*3;
  assert.ok(first[pos+1] > 80 && last[pos+1] < 40, 'tap center disappears after release');
  assert.ok(last[pos] > 200 && last[(72*160+40)*3] < 40, 'top half is red after flip');
  const movie = run(['-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo'], clip.bytes);
  assert.ok(movie[pos+1] > 80, 'movie and stills use the same touch plane');
  const second = await recorder.clip();
  assert.equal(second.seconds, 29/24);
  assert.ok(pixels(second.frames.at(-1))[pos+2] > 200, 'the last displayed frame is included immediately');
});

test('reset aborts a running encode and the next viewer gets no samples from it', integration, async t => {
  const {recorder, at} = setup(t);
  const image = jpeg('color=black:size=160x96');
  recorder.start({rolling:true, touches:true, audio:true});
  recorder.frame(image);
  recorder.sound(Buffer.alloc(640));
  recorder.pointer(down);
  at(30_000);
  const encoding = recorder.clip();
  recorder.reset();
  assert.deepEqual(recorder.status(), idle);
  recorder.start();
  await assert.rejects(encoding, /cancelled/);
  await assert.rejects(recorder.clip(), /displayed/);
  recorder.frame(image);
  const clip = await recorder.clip();
  assert.equal(clip.frames.length, 3);
  assert.equal(clip.touches, false);
  assert.equal(clip.audio, false);
});

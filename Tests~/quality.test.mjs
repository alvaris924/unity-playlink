import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptiveQuality } from '../Relay~/lib/quality.mjs';

const high = {fps:24,maxEdge:960,quality:70};
const mobile = {fps:18,maxEdge:720,quality:60};
const low = {fps:12,maxEdge:540,quality:50};
function hold(video, ms, count) {
  for (let i=0; i<count; i++) assert.equal(video.displayed(ms),undefined);
}

test('a single slow frame and jitter near either boundary do not resize video',()=>{
  const video = adaptiveQuality();
  for (let i=0; i<60; i++) {
    hold(video,200,1);
    hold(video,80,1);
  }
  assert.deepEqual(video.profile,high);
  hold(video,81,2);
  assert.deepEqual(video.displayed(81),mobile);
  hold(video,48,60);
  hold(video,135,60);
  assert.deepEqual(video.profile,mobile);
});

test('back off one tier at a time and recover only after sustained fast delivery',()=>{
  const video = adaptiveQuality();
  hold(video,150,2);
  assert.deepEqual(video.displayed(150),mobile);
  hold(video,150,2);
  assert.deepEqual(video.displayed(150),low);
  hold(video,300,48);
  hold(video,84,47);
  hold(video,85,1);
  hold(video,84,47);
  assert.deepEqual(video.displayed(84),mobile);
  hold(video,40,47);
  assert.deepEqual(video.displayed(40),high);
  hold(video,10,100);
  assert.deepEqual(video.profile,high);
});

test('a new viewer inherits neither quality history nor a higher-than-host frame rate',()=>{
  const video = adaptiveQuality(15);
  hold(video,120,2);
  assert.equal(video.reset(),undefined);
  hold(video,120,2);
  assert.deepEqual(video.displayed(120),{...mobile,fps:15});
  assert.deepEqual(video.reset(),{...high,fps:15});
});

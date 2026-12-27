import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCapture } from '../Relay~/lib/capture.mjs';
import { startRelay } from '../Relay~/lib/relay.mjs';
import WebSocket from '../Relay~/vendor/ws/index.js';

const jpeg = n=>Buffer.from([255,216,n,255,217]);
function packet(bytes) {
  const size=Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size,Buffer.from(bytes)]);
}
async function until(check) {
  const limit=Date.now()+3000;
  while (Date.now()<limit) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for capture state.');
}
async function folder(t) {
  const temp=await realpath(tmpdir());
  const dir=await mkdtemp(join(temp,'playlink-preview-'));
  assert.equal(dirname(dir),temp);
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}

// Synthetic game connection and local WebSocket. No devices or encoder required.
async function session(t,options={}) {
  const relay=await startRelay({ip:'127.0.0.1',port:0,...options});
  t.after(()=>relay.close());
  const game=net.connect(relay.editorPort,'127.0.0.1');
  game.on('data',()=>{});
  game.write(packet(relay.key));
  await until(()=>relay.status().editor);
  const url=new URL(relay.url);
  const ws=new WebSocket('ws://'+url.host+'/live',{origin:url.origin});
  const queue=[];
  ws.on('message',(data,binary)=>queue.push(binary ? data : JSON.parse(data)));
  const send=data=>ws.send(JSON.stringify(data));
  async function next() {
    await until(()=>queue.length);
    return queue.shift();
  }
  await once(ws,'open');
  send({type:'join',key:url.hash.slice(1)});
  const status=await next();
  return {
    relay,queue,status,next,url,
    command:(action,fields={})=>send({type:'capture',action,...fields}),
    async frame(n,displayed=true) {
      game.write(packet(jpeg(n)));
      assert.deepEqual(await next(),jpeg(n));
      send({type:'ack',displayed});
    },
    async drain() {
      const done=once(ws,'pong');
      ws.ping();
      await done;
    }
  };
}

test('capture is opt-in, touch-only and has no private HTTP download endpoint',async t=>{
  for (const opts of [{},{capture:'true'},{mode:'view',capture:true,ffmpeg:process.execPath}]) {
    const s=await session(t,opts);
    assert.equal(s.status.capture,false);
    assert.equal(s.status.recording,false);
    await s.frame(1);
    for (const action of ['shot','start','clip','save','discard','cancel']) s.command(action);
    await s.drain();
    assert.equal(s.queue.length,0);
    await s.frame(2);
  }
  const s=await session(t,{capture:true,ffmpeg:'relative'});
  assert.equal(s.relay.status().capture,true);
  assert.equal(s.relay.status().recording,false);
  for (const path of ['/play/capture.js','/play/share.js','/play/share.css']) {
    const page=await fetch(s.url.origin+path);
    assert.equal(page.status,200);
    assert.match(page.headers.get('content-security-policy'),/media-src blob:;/);
  }
  for (const path of ['/play/captures/','/play/preview','/download','/save','/share'])
    assert.equal((await fetch(s.url.origin+path)).status,404);
});

test('screenshot is the last displayed JPEG and only one explicit host save writes the preview',async t=>{
  const saveDirectory=await folder(t);
  const s=await session(t,{capture:true,saveDirectory});
  s.command('shot');
  await s.frame(1,false);
  s.command('shot');
  await s.frame(2);
  await s.frame(3,false);
  s.command('start');
  assert.equal((await s.next()).type,'captureError');
  s.command('shot');
  const header=await s.next();
  assert.equal(header.type,'preview');
  assert.equal(header.kind,'image');
  assert.equal(header.count,1);
  assert.deepEqual(await s.next(),Buffer.concat([Buffer.from('PLM1'),jpeg(2)]));
  assert.deepEqual(await readdir(saveDirectory),[]);
  s.command('save',{id:'invalid'});
  assert.equal((await s.next()).type,'captureError');
  assert.deepEqual(await readdir(saveDirectory),[]);
  const fields={id:header.id,filename:'ignored.txt',path:'ignored',bytes:'ignored'};
  s.command('save',fields);
  s.command('save',fields);
  assert.deepEqual(await s.next(),{type:'saved',id:header.id});
  const files=await readdir(saveDirectory);
  assert.equal(files.length,1);
  assert.match(files[0],/^PlayLink-[a-zA-Z0-9-]+\.jpg$/);
  assert.deepEqual(await readFile(join(saveDirectory,files[0])),jpeg(2));
  await s.frame(4);
});

test('discard, replacement and expiry revoke the corresponding save capability',async t=>{
  const saveDirectory=await folder(t);
  let now=0;
  const s=await session(t,{capture:true,saveDirectory,clock:()=>now});
  await s.frame(1);
  async function shot() {
    s.command('shot');
    const {id}=await s.next();
    assert.ok(Buffer.isBuffer(await s.next()));
    return id;
  }
  const first=await shot(), second=await shot();
  assert.notEqual(first,second);
  s.command('save',{id:first});
  assert.equal((await s.next()).type,'captureError');
  s.command('discard',{id:second});
  s.command('save',{id:second});
  assert.equal((await s.next()).type,'captureError');
  const id=await shot();
  now=300000;
  s.command('save',{id});
  assert.deepEqual(await s.next(),{type:'discarded',id});
  assert.deepEqual(await readdir(saveDirectory),[]);
});

test('a queued preview outlives ordinary heartbeat checks but still has a hard deadline',async t=>{
  let now=0, transfer;
  const send=WebSocket.prototype.send;
  // Hold only the tagged media payload to simulate a slow mobile connection.
  t.mock.method(WebSocket.prototype,'send',function (data,...args) {
    if (Buffer.isBuffer(data) && data.toString('ascii',0,4)==='PLM1') {
      transfer=this;
      return;
    }
    return send.call(this,data,...args);
  });
  const s=await session(t,{capture:true,clock:()=>now});
  await s.frame(1);
  s.command('shot');
  assert.equal((await s.next()).type,'preview');
  for (now=5000; now<120000; now+=5000) {
    transfer.check();
    assert.equal(transfer.readyState,WebSocket.OPEN);
  }
  transfer.check();
  await until(()=>!s.relay.status().viewer);
});

test('only the host selects the encoder and requesting a muted stream cannot enable recording sound',async t=>{
  const s=await session(t,{capture:true,audio:true,ffmpeg:join(await folder(t),'fake-encoder')});
  assert.equal(s.status.recording,true);
  await s.frame(1);
  s.command('start',{rolling:true,audio:true,touches:true,ffmpeg:'ignored'});
  const active=await s.next();
  assert.equal(active.type,'recorder');
  assert.equal(active.active,true);
  assert.equal(active.rolling,true);
  assert.equal(active.touches,true);
  assert.equal(active.audio,false);
  s.command('cancel');
  assert.equal((await s.next()).active,false);
});

// Controlled encoder fixture for timing, cancellation and late completions.
function captureDriver(t,saveDirectory) {
  let finish, fail, state, clipOptions;
  const frames=[],sound=[],touches=[],messages=[],transfers=[];
  const recorder={
    status:()=>state,
    start:options=>{ state={active:true,...options}; },
    reset:()=>{ state={active:false}; },
    clip(options) {
      clipOptions=options;
      if (!state.rolling) recorder.reset();
      return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
    },
    frame:jpeg=>frames.push(jpeg),
    sound:pcm=>sound.push(pcm),
    pointer:point=>touches.push(point)
  };
  recorder.reset();
  const capture=createCapture({clock:()=>0,recorder,saveDirectory,
    send:message=>messages.push(message),
    deliver:(header,media)=>{transfers.push({header,media});return true;}
  });
  t.after(()=>capture.reset());
  const clip={bytes:Buffer.from('synthetic video'),frames:[jpeg(3),jpeg(4),jpeg(5)],
    seconds:2,fps:20,audio:true,touches:true,width:320,height:640,times:[0,1,2]};
  return {capture,recorder,frames,sound,touches,messages,transfers,clip,
    finish:()=>finish(clip),fail:()=>fail(Error('sensitive local diagnostic')),options:()=>clipOptions};
}

test('record only displayed post-start frames and explicitly permitted sound and touch data',t=>{
  const c=captureDriver(t);
  const pcm=Buffer.alloc(640), point={phase:'down',id:1,x:0.2,y:0.4};
  c.capture.sent(jpeg(1));
  c.capture.command({action:'start',audio:true,touches:'yes'},false);
  c.capture.acknowledged(true);
  c.capture.sent(jpeg(2));
  c.capture.acknowledged(false);
  c.capture.sent(jpeg(3));
  c.capture.acknowledged(true);
  c.capture.sound(pcm);
  c.capture.pointer(point);
  assert.deepEqual(c.frames,[jpeg(3)]);
  assert.equal(c.sound.length,0);
  assert.equal(c.touches.length,0);
  c.capture.command({action:'cancel'});
  c.capture.command({action:'start',audio:true,touches:true,flipped:true},true);
  assert.equal(c.recorder.status().flipped,true);
  c.capture.sound(pcm);
  c.capture.pointer(point);
  assert.deepEqual(c.sound,[pcm]);
  assert.deepEqual(c.touches,[point]);
});

test('rolling preview includes timing and keyframes but only the MP4 is saved',async t=>{
  const output=await folder(t);
  const c=captureDriver(t,output);
  c.capture.command({action:'start',rolling:true,audio:true,touches:true},true);
  c.capture.command({action:'clip',flipped:true});
  assert.deepEqual(c.options(),{flipped:true});
  assert.equal(c.messages.some(m=>m.type==='captureBusy'),true);
  c.finish();
  await until(()=>c.transfers.length);
  const {header,media}=c.transfers[0];
  assert.equal(header.kind,'video');
  assert.equal(header.count,4);
  assert.deepEqual(header.times,[0,1,2]);
  assert.deepEqual(media,[c.clip.bytes,...c.clip.frames]);
  assert.equal(c.recorder.status().active,true);
  assert.deepEqual(await readdir(output),[]);
  c.capture.command({action:'save',id:header.id});
  await until(()=>c.messages.some(m=>m.type==='saved'));
  const files=await readdir(output);
  assert.equal(files.length,1);
  assert.match(files[0],/\.mp4$/);
  assert.deepEqual(await readFile(join(output,files[0])),c.clip.bytes);
});

test('a cancelled or disconnected viewer cannot leak a late encode into a new connection',async t=>{
  const c=captureDriver(t);
  for (const action of ['cancel','disconnect']) {
    c.capture.command({action:'start'});
    c.capture.command({action:'clip'});
    if (action==='cancel') c.capture.command({action:'cancel'});
    else c.capture.reset();
    c.capture.command({action:'start'});
    const before=c.messages.length;
    c.finish();
    await delay(0);
    assert.equal(c.transfers.length,0);
    assert.equal(c.messages.length,before);
    c.capture.reset();
  }
});

test('encoder and host errors send no paths or diagnostics to the viewer',async t=>{
  const output=join(await folder(t),'private-directory');
  await writeFile(output,'occupied');
  const c=captureDriver(t,output);
  c.capture.command({action:'start'});
  c.capture.command({action:'clip'});
  c.fail();
  const failures=()=>c.messages.filter(m=>m.type==='captureError');
  await until(()=>failures().length);
  c.capture.sent(jpeg(1));
  c.capture.acknowledged(true);
  c.capture.command({action:'shot'});
  c.capture.command({action:'save',id:c.transfers[0].header.id});
  await until(()=>failures().length===2);
  assert.doesNotMatch(JSON.stringify(failures()),/private-directory|sensitive local diagnostic/);
});

test('host save refuses repository ancestors and redirected directories before creating files',async t=>{
  const root=await folder(t);
  const real=join(root,'destination');
  const alias=join(root,'redirect');
  await mkdir(real);
  await symlink(real,alias,process.platform==='win32' ? 'junction' : 'dir');
  const rejected=async output=>{
    const c=captureDriver(t,join(output,'new-folder','captures'));
    c.capture.sent(jpeg(1));
    c.capture.acknowledged(true);
    c.capture.command({action:'shot'});
    c.capture.command({action:'save',id:c.transfers[0].header.id});
    await until(()=>c.messages.some(m=>m.type==='captureError'));
  };
  await rejected(alias);
  assert.deepEqual(await readdir(real),[]);
  await writeFile(join(real,'.git'),'simulated worktree marker');
  await rejected(real);
  assert.deepEqual(await readdir(real),['.git']);
  const repo=join(root,'repository');
  await mkdir(join(repo,'.git'),{recursive:true});
  await rejected(repo);
  assert.deepEqual(await readdir(repo),['.git']);
});

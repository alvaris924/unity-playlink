import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { startRelay } from '../Relay~/lib/relay.mjs';
import WebSocket from '../Relay~/vendor/ws/index.js';

// Only loopback sockets are used. Other addresses and DNS names are synthetic
// fixtures for input validation and browser headers, never connection targets.

async function setup(t,mode='touch',options={}) {
  const s=await startRelay({ip:'127.0.0.1',port:0,mode,project:'Test 01',...options});
  t.after(()=>s.close());
  s.origin=new URL(s.url).origin;
  s.phoneKey=new URL(s.url).hash.slice(1);
  return s;
}
function queue(obj,event,decode) {
  const values=[],waiters=[];
  obj.on(event,(...v)=>{
    const value=decode(...v);
    if (waiters.length) waiters.shift()(value);
    else values.push(value);
  });
  return ()=>values.length ? Promise.resolve(values.shift()) : new Promise((ok,fail)=>{
    const timer=setTimeout(()=>fail(new Error('Timed out on '+event)),2000);
    waiters.push(v=>{clearTimeout(timer);ok(v);});
  });
}
async function phone(s,key=s.phoneKey) {
  const ws=new WebSocket(s.origin.replace('http','ws')+'/live',{origin:s.origin});
  ws.next=queue(ws,'message',(b,bin)=>bin?b:JSON.parse(b));
  ws.json=m=>ws.send(JSON.stringify(m));
  await once(ws,'open');
  ws.json({type:'join',key});
  return ws;
}
// Order two independent TCP streams before sending the next editor frame.
async function drainPhone(ws) {
  const pong=once(ws,'pong');
  ws.ping();
  await pong;
}
function packet(bytes) {
  const header=Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header,Buffer.from(bytes)]);
}
function editor(s,key=s.key) {
  const tcp=net.connect(s.editorPort,'127.0.0.1');
  const lines=createInterface({input:tcp});
  tcp.next=queue(lines,'line',JSON.parse);
  const auth=packet(key);
  tcp.write(auth.subarray(0,2));
  tcp.write(auth.subarray(2));
  return tcp;
}
const jpeg = n=>Buffer.from([255,216,n,255,217]);
// A single synthetic PCM packet with signed sample values at either end.
const pcm = Buffer.alloc(644);
pcm.write('PLA1');
pcm.writeInt16LE(-32768,4);
pcm.writeInt16LE(32767,642);

test('loading the player never reveals a session key or consumes the viewer slot',async t=>{
  const s=await setup(t);
  assert.match(s.phoneKey,/^[0-9a-f]{48}$/);
  for (const url of [s.url,s.origin+'/play/client.js',s.origin+'/play/style.css']) {
    const response=await fetch(url);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');
    const result=JSON.stringify([...response.headers])+await response.text();
    assert.ok(!result.includes(s.phoneKey) && !result.includes(s.key));
  }
  assert.equal(s.status().viewer,false);
});

test('the relay accepts one phone with the correct session token and a separate editor key',async t=>{
  const s=await setup(t);
  const expired=await phone(s,'wrong');
  assert.equal((await expired.next()).state,'expired');
  const swapped=await phone(s,s.key);
  assert.equal((await swapped.next()).state,'expired');
  const first=await phone(s);
  assert.equal((await first.next()).state,'waiting');
  const second=await phone(s);
  assert.equal((await second.next()).state,'busy');
  const bad=editor(s,'f'.repeat(64));
  await once(bad,'close');
  assert.equal(s.status().editor,false);
  const wrongOrigin=new WebSocket(s.origin.replace('http','ws')+'/live',{origin:'https://example.org'});
  await once(wrongOrigin,'error');
});

test('the host ending PlayLink releases game input and revokes the link without calling onEnd',async t=>{
  let stops=0;
  const s=await setup(t,'touch',{onEnd:()=>{stops++;}});
  const p=await phone(s);
  await p.next();
  const e=editor(s);
  assert.equal((await e.next()).active,true);
  assert.equal((await p.next()).state,'playing');
  e.write(packet(jpeg(1)));
  await p.next();
  p.json({type:'ack'});
  const tap={type:'pointer',phase:'down',x:0.1,y:0.5,id:1};
  p.json(tap);
  assert.deepEqual(await e.next(),tap);
  const closed=once(p,'close');
  s.end();
  s.end();
  assert.deepEqual(await p.next(),{type:'status',state:'ended'});
  assert.deepEqual(await e.next(),{type:'reset'});
  assert.deepEqual(await e.next(),{type:'watch',active:false});
  await closed;
  assert.equal(s.status().viewer,false);
  assert.equal(s.status().frameReady,false);
  assert.equal(stops,0);
  assert.equal((await fetch(s.url)).status,404);
  await assert.rejects(phone(s));
  const next=await setup(t);
  const stale=await phone(next,s.phoneKey);
  assert.equal((await stale.next()).state,'expired');
});

test('the relay resets touch authorization on an editor reconnect and drops excess frames',async t=>{
  const s=await setup(t);
  const p=await phone(s);
  assert.equal((await p.next()).state,'waiting');
  const e=editor(s);
  assert.deepEqual(await e.next(),{type:'watch',active:true});
  assert.equal((await p.next()).state,'playing');
  const pt={type:'pointer',id:3,phase:'down',x:0.15,y:0.85};
  p.json({...pt,id:8});
  const batch=Buffer.concat([packet(jpeg(1)),packet(jpeg(2))]);
  e.write(batch.subarray(0,5)); e.write(batch.subarray(5));
  assert.deepEqual(await p.next(),jpeg(1));
  p.json({type:'ack'});
  p.json({...pt,x:7}); p.json({...pt,id:11}); p.json({...pt,phase:'other'});
  p.json({type:'command',command:'stop'});
  p.json({...pt,extra:'unused'});
  assert.deepEqual(await e.next(),pt);
  e.write(packet(jpeg(3)));
  assert.deepEqual(await p.next(),jpeg(3));
  p.json({type:'ack'});
  e.end();
  assert.equal((await p.next()).state,'waiting');
  const e2=editor(s);
  assert.equal((await p.next()).state,'playing');
  assert.deepEqual(await e2.next(),{type:'watch',active:true});
  p.json(pt);
  await drainPhone(p);
  e2.write(packet(jpeg(4)));
  assert.deepEqual(await p.next(),jpeg(4));
  p.close();
  assert.deepEqual(await e2.next(),{type:'reset'});
  assert.deepEqual(await e2.next(),{type:'watch',active:false});
});

test('view mode forwards no pointer input and rejects oversized frame lengths',async t=>{
  const s=await setup(t,'view');
  const e=editor(s);
  assert.equal((await e.next()).active,false);
  const p=await phone(s);
  assert.equal((await p.next()).mode,'view');
  assert.equal((await e.next()).active,true);
  e.write(packet(jpeg(1)));
  await p.next();
  p.json({type:'ack'});
  p.json({type:'pointer',id:1,phase:'down',x:0.1,y:0.8});
  await delay(15);
  p.close();
  assert.deepEqual(await e.next(),{type:'reset'});
  assert.equal((await e.next()).active,false);
  e.write(Buffer.from([127,255,255,255]));
  await once(e,'close');
  assert.equal(s.status().editor,false);
});

test('only loopback or an explicitly authorized private endpoint can start',async ()=>{
  const authorize=()=>true;
  const publicOrigin='https://play.example.ts.net:8443';
  for (const ip of ['0.0.0.0','::','127.0.0.2','10.0.0.1','100.63.1.1','100.128.1.1','localhost'])
    await assert.rejects(startRelay({ip,port:0,authorize}), /loopback or a Tailscale/);
  for (const ip of ['100.64.0.1','100.127.255.254'])
    await assert.rejects(startRelay({ip,port:0}), /authorization/);
  await assert.rejects(startRelay({ip:'127.0.0.1',publicOrigin}), /authorization/);
  await assert.rejects(startRelay({ip:'127.0.0.1',mode:'mouse'}), /game touch or view only/);
  await assert.rejects(startRelay({ip:'100.64.0.1',publicOrigin,authorize}), /loopback listener/);
  for(const origin of ['http://host.example.invalid','https://host.example.invalid/path','https://user@host.example.invalid'])
    await assert.rejects(startRelay({ip:'127.0.0.1',publicOrigin:origin,authorize}), /HTTPS origin/);
});

test('startup errors omit addresses and any embedded credentials',async t=>{
  const s=await setup(t);
  await assert.rejects(startRelay({ip:'127.0.0.1',port:s.phonePort}),
    error=>/port is already in use/.test(error.message) && !error.message.includes('127.0.0.1'));
  await assert.rejects(startRelay({ip:'127.0.0.1',publicOrigin:'invalid secret example'}),
    error=>/HTTPS origin/.test(error.message) && !JSON.stringify(error).includes('secret'));
});

test('closing the supervisor with active sockets releases the viewer and the bound port',async t=>{
  const s=await setup(t);
  const p=await phone(s);
  await p.next();
  const closed=once(p,'close');
  await s.close();
  await closed;
  assert.equal(s.status().ended,true);
  assert.equal(s.status().viewer,false);
  const next=await setup(t,'touch',{port:s.phonePort});
  const stale=await phone(next,s.phoneKey);
  assert.equal((await stale.next()).state,'expired');
});

test('Serve requires the authorized identity, exact browser origin and host on the loopback proxy',async t=>{
  const publicOrigin='https://play.example.ts.net:8443';
  const host=new URL(publicOrigin).host;
  const s=await setup(t,'touch',{publicOrigin,authorize:req=>req.headers['tailscale-user-login']==='owner'});
  assert.equal(s.origin, publicOrigin);
  const base='127.0.0.1:'+s.phonePort;
  const approved={host,'tailscale-user-login':'owner'};
  const get=(path,headers)=>new Promise((resolve,reject)=>{
    http.get('http://'+base+path,{headers},res=>{
      res.resume();
      resolve(res);
    }).on('error',reject);
  });
  const ok=await get('/play/',approved);
  assert.equal(ok.statusCode,200);
  assert.ok(ok.headers['content-security-policy'].includes("connect-src 'self' wss://"+host+";"));
  for (const headers of [{host},{...approved,host:base,'x-forwarded-host':host},
    {host,'tailscale-user-login':'another','x-forwarded-for':'127.0.0.1'},
    {...approved,origin:'http://'+host}]) {
    assert.equal((await get('/play/',headers)).statusCode,404);
    const bad=new WebSocket('ws://'+base+'/live',{headers:{origin:publicOrigin,...headers}});
    await once(bad,'error');
  }
  for (const path of ['/','/live','/play/?key=secret','/play/../lib/relay.mjs','/status','/link',
    '/desktop','/application','/clipboard','/editor','/stop','/play/session.json']) {
    assert.equal((await get(path,approved)).statusCode,404);
  }
  for (const path of ['/desktop','/application','/editor','/live?target=desktop']) {
    const bad=new WebSocket('ws://'+base+path,{headers:approved,origin:publicOrigin});
    await once(bad,'error');
  }
  const missingOrigin=new WebSocket('ws://'+base+'/live',{headers:approved});
  await once(missingOrigin,'error');
  const ws=new WebSocket('ws://'+base+'/live',{headers:approved,origin:publicOrigin});
  await once(ws,'open');
  const joined=once(ws,'message');
  ws.send(JSON.stringify({type:'join',key:s.phoneKey}));
  assert.equal(JSON.parse((await joined)[0]).state,'waiting');
  const ended=once(ws,'message');
  s.end();
  assert.equal(JSON.parse((await ended)[0]).state,'ended');
  assert.equal((await get('/play/',approved)).statusCode,404);
});

test('readiness waits for a JPEG, stops idle capture, and resets with each editor connection',async t=>{
  const s=await setup(t,'touch',{warmup:true});
  assert.equal(s.status().frameReady,false);
  for (let i=0;i<2;++i) {
    const e=editor(s);
    assert.deepEqual(await e.next(),{type:'watch',active:true});
    assert.equal(s.status().frameReady,false);
    e.write(packet(jpeg(i)));
    assert.deepEqual(await e.next(),{type:'watch',active:false});
    assert.equal(s.status().frameReady,true);
    assert.equal(s.status().viewer,false);
    e.end();
    await once(e,'close');
    assert.equal(s.status().frameReady,false);
  }
});

test('only normalized game touches are forwarded, and only a displayed frame permits ending',async t=>{
  let stops=0;
  const s=await setup(t,'touch',{onEnd:()=>{stops++;}});
  const e=editor(s);
  assert.equal((await e.next()).active,false);
  const p=await phone(s);
  assert.equal((await p.next()).state,'playing');
  assert.equal((await e.next()).active,true);
  const tap={type:'pointer',phase:'down',x:0.4,y:0.2,id:1};
  p.json({type:'ack'});
  p.json({type:'end'});
  await drainPhone(p);
  e.write(packet(jpeg(1)));
  await p.next();
  p.json({type:'ack',displayed:false});
  p.json({type:'end'});
  p.json(tap);
  await drainPhone(p);
  assert.equal(stops,0);
  e.write(packet(jpeg(2)));
  await p.next();
  p.json({type:'ack'});
  for (const type of ['keyboard','mouse','shell','command','clipboard','desktop','application',
    'capture_screen','open_url','run_script','watch','editor_stop'])
    p.json({type,active:true,key:'A'});
  p.json({...tap,command:'never',button:'right'});
  assert.deepEqual(await e.next(),tap);
  assert.equal(stops,0);
  const closed=once(p,'close');
  p.json({type:'end'});
  p.json({type:'end'});
  p.json(tap);
  assert.deepEqual(await p.next(),{type:'status',state:'ended'});
  assert.deepEqual(await e.next(),{type:'reset'});
  assert.deepEqual(await e.next(),{type:'watch',active:false});
  await closed;
  assert.equal(s.status().ended,true);
  assert.equal(s.status().viewer,false);
  assert.equal(stops,1);
});

test('the default relay and non-boolean host settings never enable audio',async t=>{
  for (const settings of [{},{audio:'true'}]) {
    const s=await setup(t,'touch',settings);
    const p=await phone(s);
    assert.equal((await p.next()).audio,false);
    const e=editor(s);
    assert.deepEqual(await e.next(),{type:'watch',active:true});
    assert.equal((await p.next()).audio,false);
    e.write(packet(jpeg(1)));
    await p.next();
    p.json({type:'ack'});
    p.json({type:'audio',active:true});
    const tap={type:'pointer',phase:'down',x:0.4,y:0.2,id:1};
    p.json(tap);
    assert.deepEqual(await e.next(),tap);
    e.write(Buffer.concat([packet(pcm), packet(jpeg(2))]));
    assert.deepEqual(await p.next(),jpeg(2));
    assert.equal(s.status().audioActive,false);
  }
});

for (const mode of ['touch','view']) {
  test(mode+' audio requires host permission, a displayed frame and explicit opt-in per connection',async t=>{
    let stops=0;
    const s=await setup(t,mode,{audio:true,onEnd:()=>{stops++;}});
    const e=editor(s);
    assert.equal((await e.next()).active,false);
    const p=await phone(s);
    assert.equal((await p.next()).audio,true);
    assert.deepEqual(await e.next(),{type:'watch',active:true});
    const listen={type:'audio',active:true};
    const mute={type:'audio',active:false};
    p.json(listen);
    await drainPhone(p);
    e.write(Buffer.concat([packet(pcm),packet(jpeg(1))]));
    assert.deepEqual(await p.next(),jpeg(1));
    p.json({type:'ack',displayed:false});
    p.json(listen);
    await drainPhone(p);
    assert.equal(s.status().audioActive,false);
    e.write(packet(jpeg(2)));
    assert.deepEqual(await p.next(),jpeg(2));
    p.json({type:'ack'});
    p.json({type:'audio',active:'yes'});
    await drainPhone(p);
    assert.equal(s.status().audioActive,false);
    p.json({...listen,source:'untrusted'});
    assert.deepEqual(await e.next(),listen);
    if (mode==='view') {
      p.json({type:'end'});
      p.json({type:'reset'});
      p.json({type:'pointer',phase:'down',id:1,x:0.5,y:0.5});
    }
    p.json(listen);
    await drainPhone(p);
    assert.equal(stops,0);
    const payload=packet(pcm);
    e.write(payload.subarray(0,6));
    e.write(Buffer.concat([payload.subarray(6),packet(jpeg(3)),packet(pcm)]));
    assert.deepEqual(await p.next(),pcm);
    assert.deepEqual(await p.next(),jpeg(3));
    assert.deepEqual(await p.next(),pcm);
    p.json({type:'ack'});
    p.json(mute);
    assert.deepEqual(await e.next(),mute);
    e.write(Buffer.concat([packet(pcm),packet(jpeg(4))]));
    assert.deepEqual(await p.next(),jpeg(4));
    p.json({type:'ack'});
    p.json(listen);
    assert.deepEqual(await e.next(),listen);
    p.close();
    assert.deepEqual(await e.next(),mute);
    assert.deepEqual(await e.next(),{type:'reset'});
    assert.deepEqual(await e.next(),{type:'watch',active:false});
    assert.equal(s.status().audioActive,false);
    const next=await phone(s);
    assert.equal((await next.next()).audio,true);
    assert.deepEqual(await e.next(),{type:'watch',active:true});
    e.write(Buffer.concat([packet(pcm),packet(jpeg(5))]));
    assert.deepEqual(await next.next(),jpeg(5));
    next.json({type:'ack'});
    await drainPhone(next);
    e.write(Buffer.concat([packet(pcm),packet(jpeg(6))]));
    assert.deepEqual(await next.next(),jpeg(6));
  });
}

test('audio cannot satisfy warmup and malformed audio ends the editor stream',async t=>{
  const s=await setup(t,'touch',{warmup:true,audio:true});
  for (const invalid of [pcm.subarray(0,642),Buffer.concat([pcm,Buffer.alloc(2)]),Buffer.alloc(644)]) {
    const e=editor(s);
    assert.equal((await e.next()).active,true);
    const commands=[];
    e.on('data',chunk=>commands.push(chunk));
    const closed=once(e,'close');
    e.write(Buffer.concat([packet(pcm),packet(invalid)]));
    await closed;
    assert.equal(commands.length,0,'audio must not send a warmup-complete command');
    assert.equal(s.status().editor,false);
    assert.equal(s.status().frameReady,false);
  }
});

test('a stalled viewer drops PCM and an editor reconnect requires a new opt-in',async t=>{
  let now=0;
  const s=await setup(t,'view',{audio:true,clock:()=>now});
  const p=await phone(s);
  await p.next();
  const e=editor(s);
  await e.next();
  await p.next();
  e.write(packet(jpeg(1)));
  await p.next();
  p.json({type:'ack'});
  p.json({type:'audio',active:true});
  assert.equal((await e.next()).type,'audio');
  e.write(packet(jpeg(2)));
  await p.next();
  now+=250;
  e.end(packet(pcm));
  assert.equal((await p.next()).state,'waiting');
  assert.equal(s.status().audioActive,false);
  const next=editor(s);
  await next.next();
  assert.equal((await p.next()).state,'playing');
  next.write(Buffer.concat([packet(pcm),packet(jpeg(3))]));
  assert.deepEqual(await p.next(),jpeg(3));
});

test('only real displayed ACK timing controls the profile, which resets between viewers',async t=>{
  let now=0;
  const s=await setup(t,'view',{clock:()=>now});
  const e=editor(s);
  await e.next();
  const p=await phone(s);
  const initial=await p.next();
  assert.deepEqual(await e.next(),{type:'watch',active:true});
  const high={fps:24,maxEdge:960,quality:70};
  const mobile={fps:18,maxEdge:720,quality:60};
  const profile=({fps,maxEdge,quality})=>({fps,maxEdge,quality});
  assert.deepEqual(profile(initial),high);
  p.json({type:'quality',fps:1,maxEdge:1,quality:1});
  p.json({type:'ack',elapsed:5000});
  async function frame(displayed) {
    e.write(packet(jpeg(1)));
    assert.deepEqual(await p.next(),jpeg(1));
    now+=100;
    p.json({type:'ack',displayed,elapsed:0});
    await drainPhone(p);
  }
  for (let i=0;i<3;i++) await frame(false);
  await frame(true);
  await frame(true);
  assert.deepEqual(profile(s.status()),high);
  await frame(true);
  assert.deepEqual(await e.next(),{type:'quality',...mobile});
  assert.deepEqual(profile(await p.next()),mobile);
  assert.deepEqual(profile(s.status()),mobile);
  p.close();
  assert.deepEqual(await e.next(),{type:'reset'});
  assert.deepEqual(await e.next(),{type:'watch',active:false});
  assert.deepEqual(await e.next(),{type:'quality',...high});
  const next=await phone(s);
  assert.deepEqual(profile(await next.next()),high);
});

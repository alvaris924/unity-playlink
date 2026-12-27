import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { matches, prepare, read, shutdown, write } from '../Relay~/lib/session-files.mjs';

const id = () => randomBytes(16).toString('hex');
function folder(t) {
  const base = mkdtempSync(join(tmpdir(),'playlink-cleanup-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const dir = join(base,id());
  mkdirSync(dir);
  return {base,dir};
}
test('rename failure removes temporary credential file',t=>{
  const {dir} = folder(t);
  const target = join(dir,'invite.json');
  mkdirSync(target);
  assert.throws(()=>write(target,{url:'test'}));
  assert.deepEqual(readdirSync(dir),['invite.json']);
});
test('secrets are gone before both network shutdown operations even when each fails',async t=>{
  const {dir} = folder(t);
  for (const name of ['invite.json','bridge.json','status.json','invite.json.123.tmp'])
    write(join(dir,name),{sample:true});
  const attempts = [];
  const fail = async name => {
    attempts.push([name,readdirSync(dir)]);
    throw Error('simulated failure');
  };
  const ok = await shutdown(dir,{end(){throw Error();}, close:()=>fail('relay')},()=>fail('serve'),'closed');
  assert.equal(ok,false);
  assert.deepEqual(attempts,[['serve',[]],['relay',[]]]);
  assert.deepEqual(read(join(dir,'ended.json')),{code:'closed'});
});
test('a failed deletion does not prevent removal of other credentials',async t=>{
  const {dir} = folder(t);
  mkdirSync(join(dir,'invite.json'));
  write(join(dir,'bridge.json'),{});
  write(join(dir,'status.json'),{});
  assert.equal(await shutdown(dir,null,null,'closed'),false);
  assert.equal(existsSync(join(dir,'bridge.json')),false);
  assert.equal(existsSync(join(dir,'status.json')),false);
  assert.equal(read(join(dir,'ended.json')).code,'cleanup');
});
test('startup recovers only stale session secrets, preserving active and unrelated files',t=>{
  const {dir,base} = folder(t);
  const old = join(base,id()), next = id();
  mkdirSync(old);
  mkdirSync(join(base,next));
  write(join(dir,'status.json'),{pid:process.pid});
  write(join(dir,'invite.json'),{});
  write(join(old,'ended.json'),{});
  write(join(old,'bridge.json'),{});
  write(join(old,'keep'),{});
  prepare(base,next);
  assert.ok(existsSync(join(dir,'invite.json')));
  assert.ok(existsSync(join(old,'keep')));
  assert.ok(!existsSync(join(old,'bridge.json')));
});
test('missing permission data never means view only',()=>{
  const state = {id:id(),mode:'view',transport:'local',audio:false,capture:false,recording:false};
  assert.equal(matches(state,state,state.id),true);
  assert.equal(matches({...state,audio:undefined},state,state.id),false);
  assert.equal(matches({...state,mode:''},state,state.id),false);
  assert.equal(matches({...state,capture:undefined},state,state.id),false);
  for (const change of [{capture:true},{recording:true}]) {
    const invalid = {...state,...change};
    assert.equal(matches(invalid,invalid,state.id),false);
  }
});

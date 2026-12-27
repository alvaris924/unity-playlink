import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../Relay~/lib/local.mjs';

// Exercise real launcher -> helper IPC and child termination. Substitute only
// the helper's CLI import in a disposable fixture, so no actual Serve can run.
async function fixture(t) {
  const temp=fs.realpathSync(tmpdir());
  const dir=fs.realpathSync(fs.mkdtempSync(join(temp,'PlayLink Serve ')));
  assert.equal(dirname(dir),temp);
  const write=(file,data)=>fs.writeFileSync(join(dir,file),data);
  const source=file=>fs.readFileSync(new URL('../Relay~/lib/'+file,import.meta.url),'utf8');
  const helper=source('serve.mjs').replace('node:child_process','./fake-cli.mjs');
  assert.ok(helper.includes('./fake-cli.mjs') && !helper.includes('node:child_process'));
  write('local.mjs',source('local.mjs'));
  write('serve.mjs',helper);
  write('owner.mjs',`
    import {serve} from './local.mjs';
    const route={kind:'https',options:{publicOrigin:'https://play.example.ts.net:8443'}};
    const close=await serve(route,52739,()=>process.send('lost'));
    process.once('message',async()=>{ await close(); await close(); process.disconnect(); });
    process.send('ready');
  `);
  write('fake-cli.mjs',`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {spawn as run} from 'node:child_process';
    export function spawn(name,args,options) {
      fs.writeFileSync('helper',String(process.pid));
      assert.equal(name,process.platform==='win32'?'tailscale.exe':'tailscale');
      assert.deepEqual(args,['serve','--https=8443','http://127.0.0.1:52739']);
      return run(process.execPath,['fake-service.mjs'],options);
    }
  `);
  write('fake-service.mjs',`
    import fs from 'node:fs';
    fs.writeFileSync('pid',String(process.pid));
    console.log('https://play.example.ts.net:8443');
    console.log('proxy http://127.0.0.1:52739');
    setInterval(()=>{ if (fs.existsSync('quit')) process.exit(1); },50);
    setTimeout(()=>process.exit(2),10000);
  `);
  const owner=fork(join(dir,'owner.mjs'),[],{cwd:dir,execArgv:[],windowsHide:true,silent:true});
  const exited=once(owner,'exit');
  t.after(async()=>{
    if (owner.exitCode===null && owner.signalCode===null) owner.kill('SIGKILL');
    await exited;
    // Windows can briefly retain a terminated child process's working directory.
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const message=()=>Promise.race([once(owner,'message'),exited]).then(([value])=>value);
  assert.equal(await message(),'ready');
  const processes=['pid','helper'].map(name=>Number(fs.readFileSync(join(dir,name),'utf8')));
  const alive=pid=>{
    try { process.kill(pid,0); return true; }
    catch(e) { if(e.code==='ESRCH') return false; throw e; }
  };
  assert.ok(processes.every(alive));
  async function verifyClosed() {
    const deadline=Date.now()+4000;
    while (processes.some(alive) && Date.now()<deadline) await delay(50);
    assert.equal(processes.some(alive),false,'Serve and its helper must stop with the launcher');
  }
  return {owner,exited,message,verifyClosed,fail:()=>write('quit','')};
}

test('direct and loopback sessions do not create a Serve helper',async()=>{
  for (const kind of ['local','direct']) assert.equal(await serve({kind},52739),undefined);
});

test('normal cleanup closes only the owned foreground Serve process',async t=>{
  const {owner,exited,verifyClosed}=await fixture(t);
  owner.send('stop');
  assert.equal((await exited)[0],0);
  await verifyClosed();
});

test('a forcibly terminated launcher cannot leave its foreground proxy running',async t=>{
  const {owner,exited,verifyClosed}=await fixture(t);
  owner.kill('SIGKILL');
  await exited;
  await verifyClosed();
});

test('unexpected foreground Serve exit notifies the launcher',async t=>{
  const {owner,message,fail,verifyClosed}=await fixture(t);
  fail();
  assert.equal(await message(),'lost');
  owner.send('stop');
  await verifyClosed();
});

// This helper sees neither the game session keys nor Unity's control port.
// No --bg, global reset or public Funnel. Stopping this exact foreground CLI
// removes only its own Serve registration.
import { spawn } from 'node:child_process';

const port=Number(process.argv[2]);
const origin=process.argv[3];
if (!process.connected || !Number.isInteger(port) || port<1 || port>65535 ||
    !/^https:\/\/[a-z0-9.-]+\.ts\.net:8443$/.test(origin)) process.exit(1);

const target='http://127.0.0.1:'+port;
const cli=process.platform==='win32' ? 'tailscale.exe' : 'tailscale';
const child=spawn(cli,['serve','--https=8443',target],
  {windowsHide:true,stdio:['ignore','pipe','pipe']});
let stopping=false,ready=false,output='',force;
function stop() {
  if (stopping) return;
  stopping=true;
  if (child.exitCode!==null || child.signalCode!==null) return;
  child.kill();
  force=setTimeout(()=>child.kill('SIGKILL'),2000);
}
process.once('disconnect',stop);
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
child.once('error',stop);
child.once('close',()=>{
  clearTimeout(force);
  if (process.connected) process.disconnect();
});

// Drain both pipes but only communicate readiness over the private channel.
for (const stream of [child.stdout,child.stderr]) {
  stream.on('data',data=>{
    if (ready || stopping || !process.connected) return;
    output=(output+data).slice(-5000);
    if (output.includes(origin) && output.includes(target)) {
      ready=true;
      process.send('ready',error=>{ if (error) stop(); });
    }
  });
}

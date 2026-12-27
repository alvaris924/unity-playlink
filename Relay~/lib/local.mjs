// Only the Game View HTTP/WebSocket listener is reachable through Tailscale.
// Never route the Unity CLI, Editor stream or a filesystem path.
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { isIPv4, isIPv6 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const run = promisify(execFile);
const cli = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
const httpsPort = 8443;
const tail4 = ip => isIPv4(ip) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
const tail6 = ip => isIPv6(ip) && ip.startsWith('fd7a:115c:a1e0:');

async function query(...args) {
  try {
    const {stdout} = await run(cli,[...args,'--json'],{windowsHide:true,timeout:6000,maxBuffer:4*1024*1024});
    // Avoid rounding two large account numbers to the same JS number.
    return JSON.parse(stdout,(key,value,context) => {
      if (key !== 'UserID' || typeof value !== 'number' || Number.isSafeInteger(value)) return value;
      if (!context?.source) throw Error('Unsupported account identifier.');
      return context.source;
    });
  } catch {
    throw Error('Cannot read Tailscale status. Check that Tailscale is running and the launcher can access it.');
  }
}

export function routeFor(state, transport='auto') {
  if (!['auto','direct','https'].includes(transport)) throw Error('Transport must be auto, https or direct.');
  const self = state?.Self;
  const ip = self?.TailscaleIPs?.find(tail4);
  if (state?.BackendState !== 'Running' || self?.Online !== true || !self.UserID || self.Expired || self.Tags?.length || !ip)
    throw Error('Connect this PC to Tailscale before starting PlayLink.');
  // OS is only a device filter. Identity comes from the local daemon's peer
  // ownership and address map plus the separate per-session invitation.
  const peers = Object.values(state.Peer || {});
  const phones = peers.filter(p =>
    p?.UserID === self.UserID && !p.Expired && !p.ShareeNode && !p.Tags?.length &&
    typeof p.OS === 'string' && /^(ios|android)$/i.test(p.OS));
  const addresses = new Set(self.TailscaleIPs);
  const ambiguous = new Set();
  for (const peer of peers) {
    for (const addr of peer?.TailscaleIPs || []) {
      if (addresses.has(addr)) ambiguous.add(addr);
      addresses.add(addr);
    }
  }
  const allowed = new Set(phones.flatMap(p => p.TailscaleIPs || [])
    .filter(a=>!ambiguous.has(a) && (tail4(a)||tail6(a))));
  if (![...allowed].some(tail4)) throw Error('Pair your phone with the same Tailscale account as this PC first.');
  const dns = self.DNSName?.replace(/\.$/,'').toLowerCase();
  const login = state.User?.[self.UserID]?.LoginName;
  const cert = dns && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(dns) &&
    state.CurrentTailnet?.MagicDNSEnabled && state.CertDomains?.some(d => d.replace(/\.$/,'').toLowerCase() === dns);
  if (transport === 'https' && !cert) throw Error('HTTPS is unavailable on this tailnet. Check MagicDNS and HTTPS certificates.');
  const online = phones.some(p=>p.Online && p.TailscaleIPs?.some(a=>allowed.has(a)));
  if (transport === 'direct' || !cert) {
    return {kind:'direct',online,options:{ip,port:4817,
      authorize:req => allowed.has(req.socket.remoteAddress)}};
  }
  if (!login) throw Error('Cannot verify the Tailscale user for Serve.');
  return {kind:'https',online,options:{
    ip:'127.0.0.1',port:0,publicOrigin:'https://'+dns+':'+httpsPort,
    authorize:req => req.socket.remoteAddress === '127.0.0.1' &&
      req.headers['tailscale-user-login'] === login && !Object.hasOwn(req.headers,'tailscale-funnel-request') &&
      req.headers['x-forwarded-proto'] === 'https' && allowed.has(req.headers['x-forwarded-for'])
  }};
}

export async function chooseRoute(transport) {
  if (transport === 'local') return {kind:'local',options:{ip:'127.0.0.1',port:0}};
  const route=routeFor(await query('status'),transport);
  if(route.kind==='https'){
    const cfg=await query('serve','status');
    if (cfg?.TCP?.[httpsPort] || Object.keys(cfg?.Web||{}).some(k=>k.endsWith(':'+httpsPort)) ||
        Object.entries(cfg?.AllowFunnel||{}).some(([k,v])=>v && k.endsWith(':'+httpsPort)))
      throw Error('Tailscale port 8443 is already in use. Nothing was changed.');
  }
  return route;
}

// The helper owns only this session's foreground Serve child. Its IPC channel
// closes on normal cleanup and also when this launcher is abruptly terminated.
export async function serve(route, localPort, onLost) {
  if (route.kind !== 'https') return;
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535)
    throw Error('Invalid loopback relay port.');
  const child=fork(new URL('./serve.mjs',import.meta.url),[String(localPort),route.options.publicOrigin],
    {windowsHide:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
  let ready=false,dead=false,closing=false;
  const stopped=new Promise(resolve=>child.once('close',()=>{
    dead=true;
    if (ready && !closing) onLost();
    resolve();
  }));
  child.once('error',()=>{dead=true;});
  child.once('message',message=>{ready=message==='ready';});
  const close=async()=>{
    closing=true;
    if (child.connected) child.disconnect();
    await stopped;
  };
  const deadline=Date.now()+12000;
  while (!dead && Date.now()<deadline) {
    if (ready) return close;
    await delay(150);
  }
  await close();
  throw Error('Private HTTPS did not start. Verify Tailscale Serve is available and port 8443 is free.');
}

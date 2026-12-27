import test from 'node:test';
import assert from 'node:assert/strict';
import { routeFor } from '../Relay~/lib/local.mjs';

// Artificial peers and addresses in Tailscale's private ranges.
// Tests pass a fixed status object and never contact an actual network.
const state = {
  BackendState:'Running', CurrentTailnet:{MagicDNSEnabled:true},
  Self:{Online:true, UserID:1, DNSName:'test.example.ts.net.',TailscaleIPs:['100.100.1.1']},
  User:{1:{LoginName:'test@example.invalid'}},
  Peer:{
    a:{OS:'iOS', UserID:1, Online:false, TailscaleIPs:['100.100.1.2','fd7a:115c:a1e0::2']},
    b:{OS:'Android', UserID:2, Online:true, TailscaleIPs:['100.100.1.3']},
    c:{OS:'windows', UserID:1, Online:true, TailscaleIPs:['100.100.1.4']},
    d:{OS:'android', UserID:1, Expired:true, TailscaleIPs:['100.100.1.5']}
  }
};
const from = (remoteAddress,headers={})=>({socket:{remoteAddress},headers});

test('direct Tailscale binds this PC only and rejects spoofed peer headers',()=>{
  const {kind,options,online}=routeFor(state);
  assert.equal(kind,'direct');
  assert.equal(online,false);
  assert.equal(options.ip,'100.100.1.1');
  assert.equal(options.authorize(from('100.100.1.2')),true);
  for (const ip of ['127.0.0.1','192.168.0.1','100.100.1.3','100.100.1.4','100.100.1.5'])
    assert.equal(options.authorize(from(ip,{'x-forwarded-for':'100.100.1.2'})),false);
});

test('platform claims, shared devices and duplicate addresses cannot grant phone access',()=>{
  const fakeMobile={'user-agent':'Android','tailscale-user-login':'test@example.invalid',
    'x-forwarded-for':'100.100.1.2','sec-ch-ua-platform':'iOS'};
  const {options}=routeFor(state);
  assert.equal(options.authorize(from('100.100.1.4',fakeMobile)),false);
  for (const override of [{Tags:['tag:example']},{ShareeNode:true},{OS:['iOS']},
    {OS:'desktop'},{UserID:2},{Expired:true},{TailscaleIPs:['100.100.1.1']}]) {
    assert.throws(()=>routeFor({...state,Peer:{a:{...state.Peer.a,...override}}}),/Pair your phone/);
  }
  const duplicate={...state.Peer,b:{...state.Peer.b,TailscaleIPs:['100.100.1.2']}};
  assert.throws(()=>routeFor({...state,Peer:duplicate}),/Pair your phone/);
});

test('HTTPS proxy accepts only a paired mobile peer through loopback Serve',()=>{
  const {options,kind}=routeFor({...state,CertDomains:['test.example.ts.net']});
  assert.equal(kind,'https');
  assert.equal(options.ip,'127.0.0.1');
  assert.equal(options.publicOrigin,'https://test.example.ts.net:8443');
  const good={'tailscale-user-login':'test@example.invalid','x-forwarded-for':'100.100.1.2','x-forwarded-proto':'https'};
  assert.equal(options.authorize(from('127.0.0.1',good)),true);
  assert.equal(options.authorize(from('100.100.1.2',good)),false);
  for (const change of [{'tailscale-user-login':''},{'x-forwarded-for':'100.100.1.3'},
    {'x-forwarded-for':'100.100.1.2, 100.100.1.3'},{'tailscale-funnel-request':'?1'},
    {'tailscale-funnel-request':''},{'x-forwarded-proto':'http'}])
    assert.equal(options.authorize(from('127.0.0.1',{...good,...change})),false);
});

test('offline, missing phone, public addresses and strict HTTPS without a cert are rejected',()=>{
  assert.throws(()=>routeFor(state,'https'));
  assert.throws(()=>routeFor(state,'lan'));
  assert.throws(()=>routeFor({...state,Peer:{}}));
  assert.throws(()=>routeFor({...state,BackendState:'Stopped'}));
  for (const ip of ['0.0.0.0','127.0.0.1','100.63.0.1','100.128.0.1','192.168.1.2'])
    assert.throws(()=>routeFor({...state,Self:{...state.Self,TailscaleIPs:[ip]}}));
});

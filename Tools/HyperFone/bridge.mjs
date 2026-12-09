// HyperFone scrcpy 5.0.1 browser bridge. Local/private by default.
// scrcpy is Apache-2.0 (Genymobile); this adapter is original PlainApp code.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, writeFile, mkdir, chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
const DEVICE = process.env.HYPERFONE_DEVICE || '10.1.1.104:5555';
const SERVER = process.env.HYPERFONE_SERVER || '/home/god/.local/opt/scrcpy-linux-x86_64-v5.0.1/scrcpy-server';
const ADB = process.env.HYPERFONE_ADB || '/usr/bin/adb';
const PORT = Number(process.env.HYPERFONE_PORT || 8783);
const BIND = process.env.HYPERFONE_BIND || '127.0.0.1';
const FORWARD_PORT = Number(process.env.HYPERFONE_ADB_PORT || 27184);
const TOKEN_FILE = process.env.HYPERFONE_TOKEN_FILE || path.join(os.homedir(), '.config/HyperFone/access-token');
const ORIGINS = new Set(['https://plain.hyperintelligence.infrastructure', 'http://127.0.0.1:' + PORT, 'http://localhost:' + PORT]);
for (const origin of (process.env.HYPERFONE_ORIGINS || '').split(',')) if (origin.trim()) ORIGINS.add(origin.trim());
const clients = new Set();
let secret, androidServer = null, video = null, control = null, rx = Buffer.alloc(0), codecReady = false;
let size = {width:0, height:0}, config = null, frameId = 0, mode = '', connecting = Promise.resolve(), oldRotation = null;
const TIMEOUT = 9000;

async function adb(args, timeout = TIMEOUT) {
  const out = await exec(ADB, ['-s', DEVICE, ...args], {timeout, maxBuffer: 1024 * 1024});
  return out.stdout.trim();
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function tcpConnect(port, expectDummy = false) {
  // adb forward can accept a local TCP connection before Android's abstract socket
  // exists. scrcpy's official dummy-byte handshake distinguishes a real session.
  for (let i = 0; i < 30; i++) {
    let socket;
    try {
      socket = await new Promise((resolve, reject) => {
        const s = net.connect({host:'127.0.0.1', port});
        s.once('connect', () => {s.off('error', reject); resolve(s);});
        s.once('error', reject);
      });
      if (expectDummy) {
        const remainder = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {clear(); reject(Error('scrcpy dummy handshake timed out'));}, 750);
          function clear() {clearTimeout(timer);socket.off('data', onData);socket.off('close', onClose);socket.off('error', onError);}
          function onData(data) {clear();if (data[0] !== 0) reject(Error('Unexpected scrcpy forward handshake'));else resolve(data.subarray(1));}
          function onClose() {clear();reject(Error('ADB forward closed before scrcpy server was ready'));}
          function onError(error) {clear();reject(error);}
          socket.once('data',onData);socket.once('close',onClose);socket.once('error',onError);
        });
        socket.pause();
        socket.initialVideo = remainder;
      }
      return socket;
    } catch(error) {
      socket?.destroy();
      if (i === 29) throw error;
      await sleep(150);
    }
  }
}

function sendWs(socket, value, opcode) {
  if (socket.destroyed || socket.writableLength > 2_000_000) return;
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const length = payload.length, header = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
  header[0] = 0x80 | (opcode || (Buffer.isBuffer(value) ? 2 : 1));
  if (length < 126) header[1] = length;
  else if (length < 65536) {header[1] = 126; header.writeUInt16BE(length, 2);}
  else {header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2);}
  socket.write(Buffer.concat([header, payload]));
}
function send(client, msg) {if (client.authorized) sendWs(client.socket, msg);}
function broadcast(msg) {for(const c of clients) send(c, msg);}
function broadcastVideo(buf) {for(const c of clients) if (c.authorized) sendWs(c.socket, buf, 2);}
function currentStatus() {return {type:'status', mode:mode||'stopped', streaming:!!(video && control && config && size.width && size.height), width:size.width, height:size.height};}
function parseVideo(chunk) {
  rx = Buffer.concat([rx, chunk]);
  if (rx.length > 12_000_000) throw Error('Video packet buffer exceeded limit');
  while (rx.length >= 4) {
    if (!codecReady) {
      if (rx.length < 4) return;
      const codec = rx.toString('ascii',0,4);
      if (codec !== 'h264') throw Error('Unsupported scrcpy stream codec ' + codec);
      codecReady = true; rx = rx.subarray(4);
      continue;
    }
    if (rx.length < 12) return;
    if (rx[0] & 0x80) {
      for (const client of clients) releaseTouch(client);
      size = {width:rx.readUInt32BE(4), height:rx.readUInt32BE(8)};
      rx = rx.subarray(12); config = null;
      broadcast({type:'layout',...size});
      broadcast(currentStatus());
      continue;
    }
    const flags = rx.readBigUInt64BE(0);
    const length = rx.readUInt32BE(8);
    if (length > 4_000_000) throw Error('scrcpy packet too large');
    if (rx.length < 12 + length) return;
    const data = rx.subarray(12,12+length);
    rx = rx.subarray(12+length);
    const isConfig = !!(flags & (1n << 62n));
    const isKeyFrame = !!(flags & (1n << 61n));
    if (isConfig) {
      config = Buffer.from(data);
      broadcast({type:'config', annexB:config.toString('base64')});
      broadcast(currentStatus());
    } else {
      const frame = Buffer.allocUnsafe(14 + data.length);
      frame[0]=0x56; frame[1]=isKeyFrame ? 1 : 0;
      frame.writeUInt32BE((++frameId) >>> 0,2);
      frame.writeBigUInt64BE(flags & ((1n << 61n)-1n),6);
      data.copy(frame,14);
      broadcastVideo(frame);
    }
  }
}
function controlWrite(buf) {if (!control || control.destroyed || !config || !size.width || !size.height) return false; control.write(buf); return true;}
function sendTouch(client, message) {
  const map = {down:0, up:1, move:2};
  if (!Object.hasOwn(map,message.phase) || message.pointer !== 0 || !control || !config || !size.width || !size.height) return;
  if (message.width !== size.width || message.height !== size.height) return;
  if (message.phase === 'down' ? client.touch || [...clients].some(other=>other!==client && other.touch) : !client.touch) return;
  const x = Math.round(Math.max(0,Math.min(1,Number(message.x))) * (size.width-1));
  const y = Math.round(Math.max(0,Math.min(1,Number(message.y))) * (size.height-1));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const buf = Buffer.alloc(32);
  buf.writeUInt8(2,0); buf.writeUInt8(map[message.phase],1); buf.writeBigUInt64BE(BigInt(message.pointer),2);
  buf.writeInt32BE(x,10); buf.writeInt32BE(y,14);
  buf.writeUInt16BE(size.width,18); buf.writeUInt16BE(size.height,20);
  buf.writeUInt16BE(message.phase==='up'?0:65535,22);
  if (controlWrite(buf)) client.touch = message.phase === 'up' ? null : {x:message.x,y:message.y,width:size.width,height:size.height};
}
function releaseTouch(client) {
  if (client.touch) sendTouch(client,{type:'touch',phase:'up',pointer:0,...client.touch});
  client.touch = null;
}
function sendKey(code) {
  if (!Number.isInteger(code) || code < 0 || code > 300) return;
  for (const action of [0,1]) {
    const buf=Buffer.alloc(14);
    buf[0]=0; buf[1]=action; buf.writeUInt32BE(code,2);
    controlWrite(buf);
  }
}
function sendText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 300) return;
  const body=Buffer.from(text,'utf8'); const buf=Buffer.alloc(5+body.length);
  buf[0]=1; buf.writeUInt32BE(body.length,1); body.copy(buf,5);
  controlWrite(buf);
}
function sendScroll(message) {
  const x=Math.round(Math.max(0,Math.min(1,Number(message.x)))*(size.width-1));
  const y=Math.round(Math.max(0,Math.min(1,Number(message.y)))*(size.height-1));
  const dy=Math.max(-16,Math.min(16,Number(message.deltaY)||0));
  if (!Number.isFinite(x)||!Number.isFinite(y)) return;
  const buf=Buffer.alloc(21); buf[0]=3;
  buf.writeInt32BE(x,1); buf.writeInt32BE(y,5);
  buf.writeUInt16BE(size.width,9); buf.writeUInt16BE(size.height,11);
  buf.writeInt16BE(0,13); buf.writeInt16BE(Math.round(dy/16*32767),15);
  controlWrite(buf);
}
async function restoreRotation() {
  if (!oldRotation) return;
  const previous = oldRotation;
  await adb(['shell','cmd','window','fixed-to-user-rotation',previous.fixed]);
  await adb(['shell','settings','put','system','accelerometer_rotation',previous.auto]);
  await adb(['shell','settings','put','system','user_rotation',previous.user]);
  if (previous.auto === '1') await adb(['shell','cmd','window','user-rotation','free']);
  else await adb(['shell','cmd','window','user-rotation','lock',previous.user]);
  oldRotation = null;
}
async function waitForRotation(expected) {
  const deadline = Date.now() + 4500;
  do {
    const input = await adb(['shell','dumpsys','input']);
    const match = input.match(/Viewport INTERNAL:[^\n]*orientation=(\d)/);
    if (match && Number(match[1]) === expected) return;
    await sleep(250);
  } while (Date.now() < deadline);
  throw Error('A16 did not acknowledge physical display rotation '+expected);
}
async function stopServer() {
  for (const client of clients) releaseTouch(client);
  const previousVideo = video, previousControl = control;
  video = null; control = null; codecReady = false; config=null; rx=Buffer.alloc(0); frameId=0; size={width:0,height:0}; mode='';
  previousVideo?.destroy(); previousControl?.destroy();
  if (androidServer) {androidServer.kill('SIGTERM'); androidServer = null;}
  await adb(['forward','--remove','tcp:'+FORWARD_PORT]).catch(()=>{});
  broadcast(currentStatus());
}
async function startMode(requested) {
  if (!['portrait','landscape','virtual','auto'].includes(requested)) throw Error('Invalid display mode');
  await stopServer();
  if (!oldRotation && requested !== 'virtual') {
    const previous = {auto:await adb(['shell','settings','get','system','accelerometer_rotation']),
      user:await adb(['shell','settings','get','system','user_rotation']),
      fixed:await adb(['shell','cmd','window','fixed-to-user-rotation'])};
    if (!/^[01]$/.test(previous.auto) || !/^[0-3]$/.test(previous.user) ||
        !['default','enabled','disabled','enabled_if_no_auto_rotation'].includes(previous.fixed)) {
      throw Error('Cannot safely capture existing Android rotation policy');
    }
    oldRotation = previous;
  }
  if (requested==='portrait'||requested==='landscape') {
    const orientation=requested==='landscape'?'1':'0';
    // Samsung Android 16 requires the persistent rotation settings as well as
    // the WindowManager lock. cmd window alone can leave the viewport unchanged.
    await adb(['shell','cmd','window','fixed-to-user-rotation','enabled']);
    await adb(['shell','settings','put','system','accelerometer_rotation','0']);
    await adb(['shell','settings','put','system','user_rotation',orientation]);
    await adb(['shell','cmd','window','user-rotation','lock',orientation]);
    await waitForRotation(Number(orientation));
  } else if (requested==='auto') {
    await adb(['shell','cmd','window','fixed-to-user-rotation','disabled']);
    await adb(['shell','settings','put','system','accelerometer_rotation','1']);
    await adb(['shell','cmd','window','user-rotation','free']);
  } else {
    // A separate Android virtual display must not reorient the physical phone.
    await restoreRotation();
  }
  await adb(['push',SERVER,'/data/local/tmp/hyperfone-scrcpy-server.jar'],30000);
  // scrcpy's scid is a signed Java int parsed in radix 16; keep it 31-bit.
  const scid=(crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8,'0');
  await adb(['forward','tcp:'+FORWARD_PORT,'localabstract:scrcpy_'+scid]);
  const args=['-s',DEVICE,'shell','CLASSPATH=/data/local/tmp/hyperfone-scrcpy-server.jar','app_process','/',
    'com.genymobile.scrcpy.Server','5.0.1','scid='+scid,'tunnel_forward=true','audio=false','control=true',
    'send_device_meta=false','send_dummy_byte=true','max_fps=60','video_bit_rate=8000000'];
  if (requested==='virtual') args.push('new_display=1920x1080/200');
  androidServer=spawn(ADB,args,{stdio:['ignore','pipe','pipe']});
  androidServer.stderr.on('data',d=>process.stderr.write('[scrcpy] '+d.toString()));
  androidServer.stdout.on('data',d=>process.stdout.write('[scrcpy] '+d.toString()));
  androidServer.on('error',e=>broadcast({type:'error',message:'scrcpy server: '+e.message}));
  try {
    const stream=await tcpConnect(FORWARD_PORT,true);
    video=stream;
    stream.on('data',chunk=>{if(video!==stream)return;try {parseVideo(chunk);} catch(e){broadcast({type:'error',message:e.message});stream.destroy();}});
    stream.on('error',e=>{if(video===stream)broadcast({type:'error',message:e.message});});
    stream.on('close',()=>{if(video===stream){video=null;broadcast(currentStatus());}});
    const controls=await tcpConnect(FORWARD_PORT);
    control=controls;
    controls.on('data',()=>{}); // consume device clipboard/control messages
    controls.on('error',e=>{if(control===controls)broadcast({type:'error',message:e.message});});
    controls.on('close',()=>{if(control===controls){control=null;broadcast(currentStatus());}});
    mode=requested; broadcast(currentStatus());
    if (stream.initialVideo?.length) parseVideo(stream.initialVideo);
    stream.resume();
  } catch(error) {await stopServer();throw error;}
}
function enqueue(operation) {
  const request = connecting.then(operation);
  connecting = request.catch(()=>{});
  return request;
}
function switchMode(next) {
  if (!['portrait','landscape','virtual','auto'].includes(next)) return Promise.reject(Error('Invalid display mode'));
  return enqueue(async()=>{
    try {await startMode(next);}
    catch(error) {
      await stopServer();
      await restoreRotation();
      throw error;
    }
  });
}
function applyCommand(client, message) {
  if (!client.authorized) {
    if (message.type!=='auth'||typeof message.token!=='string') return client.socket.destroy();
    const provided=Buffer.from(message.token,'utf8'), expected=Buffer.from(secret,'utf8');
    if (provided.length!==expected.length||!crypto.timingSafeEqual(provided,expected)) return client.socket.destroy();
    client.authorized=true; send(client,currentStatus());
    if (config) send(client,{type:'config',annexB:config.toString('base64')});
    return;
  }
  if (message.type==='mode') {
    switchMode(message.value).catch(e=>send(client,{type:'error',message:e.message}));
  } else if (message.type==='touch') sendTouch(client,message);
  else if (message.type==='key') sendKey(message.code);
  else if (message.type==='text') sendText(message.value);
  else if (message.type==='scroll') sendScroll(message);
  else if (message.type==='stop') {
    enqueue(async()=>{await stopServer();await restoreRotation();}).catch(e=>send(client,{type:'error',message:e.message}));
  }
}
function feedWs(client, chunk) {
  client.input=Buffer.concat([client.input,chunk]);
  if (client.input.length>65536) return client.socket.destroy();
  while(client.input.length>=2) {
    const b=client.input, opcode=b[0]&15;
    if (!(b[1]&0x80)) return client.socket.destroy();
    let length=b[1]&127, pos=2;
    if (length===126) {if(b.length<4)return;length=b.readUInt16BE(2);pos=4;}
    else if (length===127) return client.socket.destroy();
    if (length>8192) return client.socket.destroy();
    if(b.length<pos+4+length)return;
    const mask=b.subarray(pos,pos+4),payload=Buffer.from(b.subarray(pos+4,pos+4+length));
    for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];
    client.input=b.subarray(pos+4+length);
    if (opcode===8) return client.socket.end();
    if (opcode===9) {sendWs(client.socket,payload,10);continue;}
    if (opcode!==1) continue;
    try {applyCommand(client,JSON.parse(payload.toString('utf8')));}
    catch(e){send(client,{type:'error',message:e.message});}
  }
}
async function main() {
  await mkdir(path.dirname(TOKEN_FILE),{recursive:true,mode:0o700});
  try {secret=(await readFile(TOKEN_FILE,'utf8')).trim();}
  catch {secret=crypto.randomBytes(32).toString('hex');await writeFile(TOKEN_FILE,secret+'\n',{mode:0o600,flag:'wx'});}
  await chmod(TOKEN_FILE,0o600);
  if (secret.length<32) throw Error('HyperFone authentication token too short');
  const server=http.createServer((req,res)=>{
    if (req.url==='/health') {res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({ok:true,streaming:!!video}));}
    else {res.writeHead(404);res.end();}
  });
  server.on('upgrade',(req,socket)=>{
    const origin=req.headers.origin;
    if (req.url!=='/ws'||!ORIGINS.has(origin)||req.headers.upgrade?.toLowerCase()!=='websocket'||req.headers['sec-websocket-version']!=='13') return socket.destroy();
    const key=req.headers['sec-websocket-key'];
    if(typeof key!=='string') return socket.destroy();
    const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    const client={socket,authorized:false,input:Buffer.alloc(0),touch:null};clients.add(client);
    socket.on('data',c=>feedWs(client,c));
    socket.on('close',()=>{releaseTouch(client);clients.delete(client);});
    socket.on('error',()=>{releaseTouch(client);clients.delete(client);});
  });
  server.listen(PORT,BIND,()=>console.info('HyperFone scrcpy bridge listening on '+BIND+':'+PORT));
  process.on('SIGTERM',async()=>{await stopServer();await restoreRotation();server.close();process.exit(0);});
  process.on('SIGINT',async()=>{await stopServer();await restoreRotation();server.close();process.exit(0);});
}
main().catch(e=>{console.error(e);process.exitCode=1;});

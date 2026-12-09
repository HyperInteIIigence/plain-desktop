// One bounded, real-device acceptance for HyperFone on MetaVerse.
// No synthetic fixture, no repeated retries after a failed acceptance.
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import net from 'node:net';
import crypto from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const exec = promisify(execFile);
const DEVICE=process.env.HYPERFONE_DEVICE||'10.1.1.104:5555';
const PORT=Number(process.env.HYPERFONE_PORT||8783);
const tokenFile=process.env.HYPERFONE_TOKEN_FILE||path.join(os.homedir(),'.config/HyperFone/access-token');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let socket, child, buffer=Buffer.alloc(0), upgraded=false, serverText='';
let authenticated=false, state={mode:'',width:0,height:0}, configCount=0, frames=0, keyframes=0, failed=false;
function fail(message){throw Error(message);}
function wsSend(msg) {
  const data=Buffer.from(JSON.stringify(msg)), mask=crypto.randomBytes(4);
  const header=Buffer.alloc(data.length<126?6:8);header[0]=0x81;
  if(data.length<126){header[1]=0x80|data.length;mask.copy(header,2);}
  else {header[1]=0x80|126;header.writeUInt16BE(data.length,2);mask.copy(header,4);}
  const payload=Buffer.from(data);for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];
  socket.write(Buffer.concat([header,payload]));
}
function receive(chunk){
  buffer=Buffer.concat([buffer,chunk]);
  if(!upgraded) {
    const end=buffer.indexOf('\r\n\r\n');if(end<0)return;
    const head=buffer.subarray(0,end).toString();
    if(!head.startsWith('HTTP/1.1 101'))fail('WebSocket HTTP upgrade failed: '+head.split('\r\n')[0]);
    upgraded=true;buffer=buffer.subarray(end+4);
  }
  while(buffer.length>=2){
    const opcode=buffer[0]&0x0f;let length=buffer[1]&0x7f,pos=2;
    if(length===126){if(buffer.length<4)return;length=buffer.readUInt16BE(2);pos=4;}
    else if(length===127){if(buffer.length<10)return;length=Number(buffer.readBigUInt64BE(2));pos=10;}
    if(buffer.length<pos+length)return;
    const payload=buffer.subarray(pos,pos+length);buffer=buffer.subarray(pos+length);
    if(opcode===1) {
      const message=JSON.parse(payload.toString());
      if(message.type==='error') {failed=true;serverText+=' [BRIDGE ERROR] '+message.message;}
      if(message.type==='status') {authenticated=true;state={...state,...message};}
      if(message.type==='layout')state={...state,...message};
      if(message.type==='config')configCount++;
    } else if(opcode===2 && payload.length>14 && payload[0]===0x56) {
      frames++;if(payload[1]&1)keyframes++;
    }
  }
}
async function awaitState(label,predicate,limit=13000){
  const until=Date.now()+limit;
  while(Date.now()<until) {
    if(failed)fail('Bridge reported an error: '+serverText.slice(-900));
    if(predicate())return;
    await sleep(100);
  }
  fail('Timed out at '+label+'; state='+JSON.stringify(state)+' cfg='+configCount+' frames='+frames+' IDR='+keyframes+' server='+serverText.slice(-900));
}
async function orientation() {
  const {stdout}=await exec('/usr/bin/adb',['-s',DEVICE,'shell','dumpsys','input'],{timeout:8000});
  const match=stdout.match(/Viewport INTERNAL:[^\n]*orientation=(\d)/);
  return match?Number(match[1]):-1;
}
async function main() {
  // The bridge creates the token on first startup; read it only after its listener is ready.
  const device=(await exec('/usr/bin/adb',['-s',DEVICE,'get-state'],{timeout:7000})).stdout.trim();
  if(device!=='device')fail('A16 is not ADB-authorized');
  console.log('HOST=MetaVerse.hyperit.net.au DEVICE='+DEVICE+' ADB=device');
  child=spawn(process.execPath,[path.join(import.meta.dirname,'bridge.mjs')],{stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>{serverText+=chunk.toString();});
  child.stderr.on('data',chunk=>{serverText+=chunk.toString();});
  await awaitState('bridge listener',()=>serverText.includes('listening on'),4500);
  const token=(await readFile(tokenFile,'utf8')).trim();
  if(token.length<32)fail('Missing HyperFone token');
  socket=net.createConnection({host:'127.0.0.1',port:PORT});
  socket.on('data',chunk=>{try{receive(chunk)}catch(e){failed=true;serverText+=' [WS ERROR] '+e.message;}});
  socket.on('error',e=>{failed=true;serverText+=' [SOCKET ERROR] '+e.message;});
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});
  const key=crypto.randomBytes(16).toString('base64');
  socket.write('GET /ws HTTP/1.1\r\nHost:127.0.0.1:'+PORT+'\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version:13\r\nSec-WebSocket-Key:'+key+'\r\nOrigin: https://plain.hyperintelligence.infrastructure\r\n\r\n');
  await awaitState('WebSocket upgrade',()=>upgraded,2000);
  wsSend({type:'auth',token});
  await awaitState('authenticated',()=>authenticated,2000);
  console.log('BRIDGE_AUTH=OK');
  wsSend({type:'mode',value:'landscape'});
  await awaitState('landscape H264',()=>state.mode==='landscape'&&state.streaming===true&&configCount>0&&frames>=2&&keyframes>0,15000);
  const landscapePhysical=await orientation();
  console.log('LANDSCAPE='+state.width+'x'+state.height+' ORIENTATION='+landscapePhysical+' CONFIG='+configCount+' FRAMES='+frames+' IDR='+keyframes);
  if(landscapePhysical!==1||state.width<=state.height)fail('A16 real landscape verification failed');
  configCount=0;frames=0;keyframes=0;
  wsSend({type:'mode',value:'portrait'});
  await awaitState('portrait H264',()=>state.mode==='portrait'&&state.streaming===true&&configCount>0&&frames>=2&&keyframes>0,15000);
  const portraitPhysical=await orientation();
  console.log('PORTRAIT='+state.width+'x'+state.height+' ORIENTATION='+portraitPhysical+' CONFIG='+configCount+' FRAMES='+frames+' IDR='+keyframes);
  if(portraitPhysical!==0||state.width>=state.height)fail('A16 real portrait verification failed');
  wsSend({type:'key',code:3}); // Home key through scrcpy control channel
  console.log('SCRCPY_HOME_KEY_SENT=YES (injection not independently observed)');
  wsSend({type:'stop'});
  await sleep(750);
  console.log('ACCEPTANCE=PASS: ADB auth, private WS auth, scrcpy H264, landscape, portrait');
}
try {await main();}
catch(error){console.error('ACCEPTANCE=FAIL '+error.message);process.exitCode=1;}
finally {
  socket?.destroy();
  if(child) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(r=>child.once('exit',r)),sleep(5000)]);
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
  }
}

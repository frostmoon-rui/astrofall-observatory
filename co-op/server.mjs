import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {WebSocketServer, WebSocket} from 'ws';
import {createArena, getRoomCapacity, TICK} from './arena.mjs';

const files = new Map(Object.entries({
  '/': ['index.html','text/html; charset=utf-8'],
  '/co-op/': ['co-op/index.html','text/html; charset=utf-8'],
  '/co-op/client.mjs': ['co-op/client.mjs','text/javascript; charset=utf-8'],
  '/co-op/motion.mjs': ['co-op/motion.mjs','text/javascript; charset=utf-8'],
  ...Object.fromEntries(['legacy-arena','legacy-platform-levels','legacy-render','expansion-arena','expansion-maps','expansion-render'].map(name=>
    ['/co-op/'+name+'.mjs',['co-op/'+name+'.mjs','text/javascript; charset=utf-8']])),
  '/co-op/arena.mjs': ['co-op/arena.mjs','text/javascript; charset=utf-8'],
  '/co-op/style.css': ['co-op/style.css','text/css; charset=utf-8'],
  '/assets/exploration/game.css': ['assets/exploration/game.css','text/css; charset=utf-8'],
  '/assets/exploration/game.js': ['assets/exploration/game.js','text/javascript; charset=utf-8'],
  '/assets/exploration/world.js': ['assets/exploration/world.js','text/javascript; charset=utf-8'],
  '/assets/exploration/labels.js': ['assets/exploration/labels.js','text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest','application/manifest+json'],
  '/sw.js': ['sw.js','text/javascript; charset=utf-8'],
  ...Object.fromEntries(['favicon-32','apple-touch-icon','icon-192','icon-512'].map(name =>
    ['/assets/icons/'+name+'.png',['assets/icons/'+name+'.png','image/png']])),
}));
const root = new URL('../',import.meta.url);
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
const FORBIDDEN_KEYS = new Set(['__proto__','constructor','prototype']);

function isPlainInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
  }
  return true;
}

export function createGameServer() {
  const rooms = new Map();
  const sockets = new WebSocketServer({noServer:true,maxPayload:256,perMessageDeflate:false});
  const http = createServer(async (request,response) => {
    const rawUrl = typeof request.url === 'string' ? request.url : '/';
    const qIndex = rawUrl.indexOf('?');
    const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
    const asset = files.get(pathname);
    if (!asset || !['GET','HEAD'].includes(request.method)) {
      response.writeHead(asset ? 405 : 404).end();
      return;
    }
    try {
      const body=await readFile(new URL(asset[0],root));
      response.writeHead(200,{
        'Content-Type':asset[1],
        'X-Content-Type-Options':'nosniff',
        'X-Frame-Options':'DENY',
        'Content-Security-Policy':CSP,
        'Cache-Control':'no-cache',
        'Referrer-Policy':'no-referrer',
      }).end(request.method==='HEAD'?undefined:body);
    } catch {
      response.writeHead(500).end();
    }
  });
  http.on('upgrade',(request,socket,head) => {
    socket.on('error', () => socket.destroy());
    const rawUrl = typeof request.url === 'string' ? request.url : '';
    if (rawUrl.length > 512) {
      socket.end('HTTP/1.1 414 URI Too Long\r\nConnection: close\r\n\r\n');
      return;
    }
    const qIndex = rawUrl.indexOf('?');
    const pathPart = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
    const queryPart = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
    const target = /^\/co-op\/socket\/(relay|runner|jump|platform|gravity|tanks|brawl|comets)\/([a-z0-9-]{3,24})$/.exec(pathPart);
    const host = request.headers.host;
    const hostValid = typeof host === 'string' && /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host);
    const origin = request.headers.origin;
    if (!target || !hostValid || (origin !== undefined && origin !== 'https://'+host && origin !== 'http://'+host)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const [,mode,code] = target;
    if (FORBIDDEN_KEYS.has(code)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const query=new URLSearchParams(queryPart);
    const region=query.get('region');
    if((region!==null && region!=='apac') || query.getAll('region').length > 1 || [...query.keys()].some(k => k !== 'region')){
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = (region==='apac'?'apac-ne/':'')+mode+'/'+code;
    const existing=rooms.get(key);
    if ((!existing && rooms.size>=40) || existing?.arena.size>=getRoomCapacity(mode)) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request,socket,head,ws => {
      // Only successful WebSocket handshakes may allocate a room.
      let room = rooms.get(key);
      if (!room) {
        if (rooms.size >= 40) { ws.close(1013); return; }
        room={arena:createArena(mode),peers:new Set()};
        rooms.set(key,room);
      }
      const id=randomUUID();
      if (!room.arena.join(id)) {
        if (!room.peers.size) rooms.delete(key);
        ws.close(1013);
        return;
      }
      room.peers.add(ws);
      ws.alive=true;
      let closed=false, windowUntil=0, count=0;
      const cleanup = () => {
        if (room.peers.delete(ws)) {
          room.arena.leave(id);
          if (!room.peers.size) rooms.delete(key);
        }
      };
      ws.on('pong',()=>{ws.alive=true;});
      ws.on('error',()=>{closed=true;cleanup();ws.terminate();});
      ws.send(JSON.stringify({type:'welcome',id}));
      ws.on('message', (raw,isBinary) => {
        if (closed || ws.readyState !== WebSocket.OPEN) return;
        const now=Date.now();
        if (now>=windowUntil) {windowUntil=now+1000;count=0;}
        if (++count>40) {
          closed=true;
          ws.close(1008);
          if (count>48) ws.terminate();
          return;
        }
        if (isBinary) {closed=true;ws.close(1003);return;}
        let state;
        try {state=JSON.parse(raw.toString());} catch {return;}
        if (isPlainInput(state)) room.arena.input(id,state);
      });
      ws.on('close',()=>{
        closed=true;
        cleanup();
      });
    });
  });
  let frame=0;
  const heartbeat=setInterval(()=>{
    for (const ws of sockets.clients) {
      if (!ws.alive) ws.terminate();
      else {ws.alive=false;ws.ping();}
    }
  },15000);
  const timer=setInterval(()=>{
    frame++;
    for (const [key,{arena,peers}] of rooms.entries()) {
      if (!peers.size) {rooms.delete(key);continue;}
      arena.step(TICK);
      if (frame%2) continue;
      const payload=JSON.stringify(arena.snapshot());
      for (const ws of peers) if (ws.readyState===WebSocket.OPEN && ws.bufferedAmount<32768) ws.send(payload);
    }
  },1000*TICK);
  http.on('close',()=>{clearInterval(timer);clearInterval(heartbeat);sockets.close();rooms.clear();});
  return http;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port=Number(process.env.PORT || 8789);
  createGameServer().listen(port,process.env.GAME_HOST || '127.0.0.1',
    ()=>console.log('Observatory playtest listening on port '+port));
}

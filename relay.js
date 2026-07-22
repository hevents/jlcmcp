// jlcmcp WebSocket relay (gateway)
// 在 MCP Server 与 jlc-bridge 扩展之间转发消息，替代官方 README 里的 "OpenClaw gateway"。
// 监听 127.0.0.1:18800，路径 /ws/bridge。
//   - bridge 连接首帧: { type:'hello', name, version }  -> 标记为 bridge
//   - mcp    连接首帧: { type:'command', ... }           -> 标记为 mcp
// 随后把消息双向转发（mcp<->bridge），对端未连时缓冲。
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 18800);
const PATH = '/ws/bridge';

const wss = new WebSocketServer({ port: PORT, path: PATH });

const peers = { bridge: null, mcp: null };
const pending = { bridge: [], mcp: [] }; // 等待对端连上后再投递的消息

function classify(raw) {
  try {
    const msg = JSON.parse(raw);
    if (msg && msg.type === 'hello') return 'bridge';
  } catch (_) { /* ignore */ }
  return 'mcp';
}

function deliver(toRole, raw) {
  const target = toRole === 'bridge' ? peers.mcp : peers.bridge;
  if (target && target.readyState === target.OPEN) {
    target.send(raw);
  } else {
    pending[toRole].push(raw);
  }
}

wss.on('connection', (ws) => {
  let role = null;

  ws.on('message', (data) => {
    const raw = data.toString();
    if (!role) {
      role = classify(raw);
      peers[role] = ws;
      console.log(`role=${role} connected`);
      // 对端若已连上，先把缓冲给它的消息投递出去
      const q = pending[role];
      while (q.length) {
        const m = q.shift();
        if (ws.readyState === ws.OPEN) ws.send(m);
      }
      // 'hello' 只是注册帧，无需转发给 mcp
      if (role === 'bridge') return;
    }
    const other = role === 'bridge' ? 'mcp' : 'bridge';
    deliver(other, raw);
    const preview = raw.length > 90 ? raw.slice(0, 90) + '…' : raw;
    console.log(`${role} -> ${other}: ${preview}`);
  });

  ws.on('close', () => {
    if (role && peers[role] === ws) {
      peers[role] = null;
      console.log(`role=${role} disconnected`);
    }
  });

  ws.on('error', () => { /* 忽略单连接错误，保持 relay 运行 */ });
});

console.log(`relay listening on ws://127.0.0.1:${PORT}${PATH}`);
console.log('classifies by first msg: bridge=hello, mcp=command');

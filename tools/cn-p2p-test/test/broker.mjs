// A tiny MQTT-over-WebSocket broker on 127.0.0.1, for the tests.
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mqttPacket, mqttParser, mqttPublished } from '../lib/mqtt.js';

function wsFrame(payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x82, n]) : n < 65536 ? Buffer.from([0x82, 126, n >> 8, n & 255]) : null;
  return Buffer.concat([head, payload]);
}

/** `seen` collects every published message, like an eavesdropper would. */
export async function startBroker({ refuse = 0 } = {}) {
  const clients = new Set();
  const seen = [];
  const server = http.createServer((_, res) => res.writeHead(400).end());
  const deliver = (topic, text) => {
    for (const c of clients) if (c.topics.has(topic)) {
      const t = Buffer.from(topic);
      c.send(mqttPacket(0x30, [t.length >> 8, t.length & 255], t, Buffer.from(text)));
    }
  };
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: mqtt\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = { topics: new Set(), send: (bytes) => socket.write(wsFrame(Buffer.from(bytes))), socket };
    clients.add(client);
    socket.on('close', () => clients.delete(client));
    socket.on('error', () => {});
    const parse = mqttParser((head, body) => {
      const type = head >> 4;
      if (type === 1) client.send(mqttPacket(0x20, [0, refuse]));
      else if (type === 8) {
        const n = (body[2] << 8) | body[3];
        client.topics.add(Buffer.from(body.slice(4, 4 + n)).toString());
        client.send(mqttPacket(0x90, [body[0], body[1], 0]));
      } else if (type === 3) {
        const m = mqttPublished(head, body);
        seen.push({ ...m, origin: req.headers.origin });
        deliver(m.topic, m.text);
      } else if (type === 12) client.send(mqttPacket(0xd0));
      else if (type === 14) socket.end();
    });
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let n = buf[1] & 127, at = 2;
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
        if (buf.length < at + 4 + n) return;
        const mask = buf.subarray(at, at + 4);
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i & 3]);
        const op = buf[0] & 15;
        buf = buf.subarray(at + 4 + n);
        if (op === 8) { socket.end(); return; }
        if (op === 2) parse(data);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/mqtt`, seen, deliver,
    close() { for (const c of clients) c.socket.destroy(); server.close(); },
  };
}

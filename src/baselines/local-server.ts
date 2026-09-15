// Local echo server for the `transports` suite: one HTTP endpoint and one
// WebSocket endpoint, both echoing the request body back unchanged.
//
// Run as a child process so the server does not share an event loop with the
// client being timed — a server in-process would make the loopback arms look
// worse for a reason that has nothing to do with the transport.
//
// The WebSocket half implements RFC 6455 directly rather than pulling in a
// dependency. It handles exactly what this benchmark sends: single unfragmented
// frames, no extensions, no permessage-deflate. That is the *fast* path, so if
// anything this flatters WebSocket relative to a full server — the conservative
// direction for a benchmark whose other arm is the thing being promoted.
//
// Prints `http_port=<n>` and `ws_port=<n>` on stdout once both are listening.

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// ── HTTP echo ────────────────────────────────────────────────────────────────

const httpServer = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(body.byteLength),
    });
    response.end(body);
  });
});

// ── WebSocket echo ───────────────────────────────────────────────────────────

/** Server-to-client frames are never masked; length uses the shortest form. */
const encodeFrame = (opcode: number, payload: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> => {
  const length = payload.byteLength;
  let header: Buffer<ArrayBufferLike>;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
};

const wsServer = createServer();

wsServer.on("upgrade", (request: IncomingMessage, socket: Socket) => {
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay(true);

  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  socket.on("data", (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

    // A single chunk may hold several frames, or part of one.
    for (;;) {
      if (buffered.length < 2) return;
      const first = buffered[0]!;
      const second = buffered[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (length === 126) {
        if (buffered.length < offset + 2) return;
        length = buffered.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffered.length < offset + 8) return;
        length = Number(buffered.readBigUInt64BE(offset));
        offset += 8;
      }

      let mask: Buffer | undefined;
      if (masked) {
        if (buffered.length < offset + 4) return;
        mask = buffered.subarray(offset, offset + 4);
        offset += 4;
      }

      if (buffered.length < offset + length) return;
      const payload = Buffer.from(buffered.subarray(offset, offset + length));
      buffered = buffered.subarray(offset + length);

      if (mask) {
        for (let index = 0; index < payload.length; index++) {
          payload[index] = payload[index]! ^ mask[index % 4]!;
        }
      }

      if (opcode === 0x8) { // close
        socket.end(encodeFrame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) { // ping
        socket.write(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        socket.write(encodeFrame(opcode, payload));
      }
    }
  });

  socket.on("error", () => socket.destroy());
});

// ── Startup ──────────────────────────────────────────────────────────────────

const listen = (server: ReturnType<typeof createServer>): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("server did not report a port"));
    });
  });

const [httpPort, wsPort] = await Promise.all([listen(httpServer), listen(wsServer)]);
console.log(`http_port=${httpPort}`);
console.log(`ws_port=${wsPort}`);

const shutdown = () => {
  httpServer.close();
  wsServer.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const EventEmitter = require("node:events");
const Module = require("node:module");
const net = require("node:net");
const crypto = require("node:crypto");

let realWs = null;
try {
  realWs = require("ws");
} catch {}

// 当本地未安装 node_modules（例如仅通过 Docker 构建部署）时，用轻量桩模块加载 MilkyAdapter 测试核心心跳与清理逻辑
function loadAdapterModule() {
  if (realWs) {
    return { ...require("../src/milky/adapter"), WebSocket: realWs.WebSocket, isMock: false };
  }

  class MockWebSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = MockWebSocket.OPEN;
      this.pingCount = 0;
      this.terminated = false;
      this.sent = [];
      this.autoPong = true;
      this.sendError = null;
    }
    ping() {
      this.pingCount++;
      if (this.autoPong) {
        queueMicrotask(() => this.emit("pong"));
      }
    }
    send(payload, cb) {
      this.sent.push(payload);
      if (typeof cb === "function") {
        cb(this.sendError || undefined);
      }
    }
    terminate() {
      this.terminated = true;
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", 1006, Buffer.alloc(0));
    }
    close(code = 1000, reason = "") {
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", code, Buffer.from(reason));
    }
  }
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSED = 3;

  class MockWebSocketServer extends EventEmitter {
    constructor() {
      super();
    }
    handleUpgrade(req, _socket, _head, cb) {
      cb(new MockWebSocket(), req);
    }
    close() {}
  }

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "ws") {
      return { WebSocketServer: MockWebSocketServer, WebSocket: MockWebSocket };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const adapterPath = require.resolve("../src/milky/adapter");
    delete require.cache[adapterPath];
    const mod = require(adapterPath);
    return { ...mod, WebSocket: MockWebSocket, isMock: true };
  } finally {
    Module._load = origLoad;
  }
}

const { MilkyAdapter, WebSocket, isMock } = loadAdapterModule();

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function createTestAdapter(wsPingInterval) {
  const port = await getFreePort();
  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "测试机器人" },
  };
  return new MilkyAdapter(
    { port, host: "127.0.0.1", token: "", wsPingInterval },
    bridge
  );
}

test("Milky WebSocket upgrade 开启 TCP KeepAlive 与 NoDelay，心跳正常保活且清理不回 pong 的僵死连接", async () => {
  const adapter = await createTestAdapter(50);
  await adapter.start();

  try {
    if (isMock) {
      let keepAliveArgs = null;
      let noDelayArg = null;
      const fakeSocket = {
        remoteAddress: "192.168.5.100",
        setKeepAlive(enable, delay) { keepAliveArgs = [enable, delay]; },
        setNoDelay(enable) { noDelayArg = enable; },
        write() {},
        destroy() {},
      };

      // 连接两个客户端：一个正常回 pong，一个模拟半开连接不回 pong
      adapter.httpServer.emit("upgrade", { url: "/event", headers: { host: "127.0.0.1" }, socket: fakeSocket }, fakeSocket, Buffer.alloc(0));
      adapter.httpServer.emit("upgrade", { url: "/event", headers: { host: "127.0.0.1" }, socket: fakeSocket }, fakeSocket, Buffer.alloc(0));

      assert.deepStrictEqual(keepAliveArgs, [true, 50]);
      assert.strictEqual(noDelayArg, true);
      assert.strictEqual(adapter.wsClients.size, 2);

      const [healthyWs, zombieWs] = Array.from(adapter.wsClients);
      zombieWs.autoPong = false;

      // 等待超过 3 个心跳周期：healthyWs 持续收到 ping 并存活，zombieWs 超时被 terminate 并移出集合
      await new Promise((r) => setTimeout(r, 180));

      assert.ok(healthyWs.pingCount >= 2, `期望健康客户端收到至少 2 次 ping，实际为 ${healthyWs.pingCount}`);
      assert.strictEqual(healthyWs.terminated, false);
      assert.strictEqual(zombieWs.terminated, true);
      assert.strictEqual(adapter.wsClients.size, 1);
      assert.strictEqual(adapter.wsClients.has(healthyWs), true);

      // 测试广播发送失败时自动清理并断开
      healthyWs.sendError = new Error("broken pipe");
      adapter._broadcast({ event_type: "message_receive", time: 1, self_id: 487657862, data: {} });
      assert.strictEqual(healthyWs.terminated, true);
      assert.strictEqual(adapter.wsClients.size, 0);
      return;
    }

    const { port } = adapter.httpServer.address();

    // 真实 ws 客户端：自动回复 pong，持续在线并接收事件
    const ws = new WebSocket(`ws://127.0.0.1:${port}/event`);
    let pingCount = 0;
    const received = [];
    ws.on("ping", () => { pingCount++; });
    ws.on("message", (raw) => { received.push(JSON.parse(raw.toString())); });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    // 模拟半开僵死客户端：原始 TCP 完成握手但不回复 pong
    const key = crypto.randomBytes(16).toString("base64");
    const zombieSock = net.createConnection({ host: "127.0.0.1", port });
    await new Promise((resolve, reject) => {
      let buf = "";
      zombieSock.once("error", reject);
      zombieSock.once("connect", () => {
        zombieSock.write(
          `GET /event HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      zombieSock.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        if (buf.includes("\r\n\r\n")) resolve();
      });
    });

    const zombieClosed = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 500);
      zombieSock.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    assert.strictEqual(await zombieClosed, true, "僵死连接应在心跳超时后被服务端主动断开");
    assert.ok(pingCount >= 2, `期望收到至少 2 次服务端 ping，实际为 ${pingCount}`);
    assert.strictEqual(ws.readyState, WebSocket.OPEN);
    assert.strictEqual(adapter.wsClients.size, 1);

    adapter._broadcast({ event_type: "message_receive", time: 1, self_id: 487657862, data: {} });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].event_type, "message_receive");

    ws.close();
    await new Promise((r) => ws.once("close", r));
  } finally {
    await adapter.stop();
  }
});

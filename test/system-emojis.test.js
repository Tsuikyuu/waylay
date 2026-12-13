"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const Module = require("node:module");
const { SystemEmojiExporter } = require("../src/system-emojis");

function loadHttpModules() {
  try {
    require.resolve("ws");
    return {
      ...require("../src/server"),
      ...require("../src/milky/adapter"),
    };
  } catch {}

  class MockWebSocket extends EventEmitter {
    close() {}
    terminate() {}
  }
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSED = 3;

  class MockWebSocketServer extends EventEmitter {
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
    const serverPath = require.resolve("../src/server");
    const adapterPath = require.resolve("../src/milky/adapter");
    delete require.cache[serverPath];
    delete require.cache[adapterPath];
    return {
      ...require(serverPath),
      ...require(adapterPath),
    };
  } finally {
    Module._load = origLoad;
  }
}

const { BridgeServer, MilkyAdapter } = loadHttpModules();

function createMockBridge(emojiTable, { loggedIn = true } = {}) {
  let calls = 0;
  const bridge = {
    packageJSON: { version: "3.2.31-45758" },
    selfInfo: loggedIn ? { uin: "10001", uid: "u_bot", nickName: "Bot" } : { uin: "", uid: "", nickName: "" },
    session: loggedIn
      ? {
          getBaseEmojiService() {
            return {
              async downloadBaseEmojiById({ emojiId }) {
                calls++;
                const found = emojiTable[String(emojiId)];
                if (!found) {
                  return { result: 11000, errMsg: "not found" };
                }
                return found;
              },
            };
          },
        }
      : null,
  };
  const exporter = new SystemEmojiExporter(bridge);
  bridge.exportSystemEmojis = (opts) => exporter.exportSystemEmojis(opts);
  return { bridge, exporter, getCalls: () => calls };
}

test("SystemEmojiExporter 按批扫描、保留非零 result 的有效 rsp、合并并发请求并支持 refresh 刷新缓存", async () => {
  const table = {
    "0": {
      result: 0,
      rsp: {
        emojiId: "0",
        describe: "/惊讶",
        qzoneCode: "114",
        associateWords: ["jingya"],
        downloadInfo: { baseResDownloadUrl: "https://cdn.example/0.zip", advancedResDownloadUrl: "" },
      },
    },
    // 模拟 NTQQ 对 148 等表情返回非 0 result 但 rsp 仍完整
    "14": {
      result: 8,
      rsp: {
        emojiId: "14",
        describe: "/微笑",
        qzoneCode: "100",
        associateWords: [],
      },
    },
  };

  const { bridge, getCalls } = createMockBridge(table);

  // 并发发起两次导出应共享同一次扫描
  const [first, second] = await Promise.all([
    bridge.exportSystemEmojis({ min_max_id: 15, batch_size: 10, pause_ms: 0 }),
    bridge.exportSystemEmojis({ min_max_id: 15, batch_size: 10, pause_ms: 0 }),
  ]);

  assert.equal(first, second);
  assert.equal(first.count, 2);
  assert.equal(first.qqVersion, "3.2.31-45758");
  assert.equal(first.emojis["0"].describe, "/惊讶");
  assert.equal(first.emojis["14"].describe, "/微笑");
  const firstRoundCalls = getCalls();
  assert.equal(firstRoundCalls, 30); // [0..9], [10..19] 命中, [20..29] start>=15 且全空后停止

  // 默认命中内存缓存，不重复请求内核
  const cached = await bridge.exportSystemEmojis({ min_max_id: 15, batch_size: 10, pause_ms: 0 });
  assert.equal(cached.syncedAt, first.syncedAt);
  assert.equal(getCalls(), firstRoundCalls);

  // 传入 refresh=true 时重新扫描并纳入新表情
  table["18"] = {
    result: 0,
    rsp: { emojiId: "18", describe: "/抓狂", associateWords: ["zk"] },
  };
  const refreshed = await bridge.exportSystemEmojis({ refresh: true, min_max_id: 15, batch_size: 10, pause_ms: 0 });
  assert.equal(refreshed.count, 3);
  assert.equal(refreshed.emojis["18"].describe, "/抓狂");
  assert.ok(getCalls() > firstRoundCalls);
});

test("BridgeServer (/api/emojis/system) 与 MilkyAdapter (/emojis/system) 暴露一手导出接口并处理未就绪与鉴权", async () => {
  const unready = createMockBridge({}, { loggedIn: false });
  const unreadyServer = new BridgeServer(0, "127.0.0.1", unready.bridge);
  await unreadyServer.start();
  const unreadyPort = unreadyServer.httpServer.address().port;
  try {
    const res503 = await fetch(`http://127.0.0.1:${unreadyPort}/api/emojis/system`);
    assert.equal(res503.status, 503);
  } finally {
    unreadyServer.wss.close();
    await new Promise((r) => unreadyServer.httpServer.close(r));
  }

  const ready = createMockBridge({
    "179": { result: 0, rsp: { emojiId: "179", describe: "/doge", associateWords: ["doge"] } },
    "514": { result: 0, rsp: { emojiId: "514", describe: "/王者连招", associateWords: [] } },
  });

  const bridgeServer = new BridgeServer(0, "127.0.0.1", ready.bridge);
  await bridgeServer.start();
  const bridgePort = bridgeServer.httpServer.address().port;

  const milkyAdapter = new MilkyAdapter({ host: "127.0.0.1", port: 18982, token: "secret-token" }, ready.bridge);
  await milkyAdapter.start();

  try {
    const bridgeRes = await fetch(
      `http://127.0.0.1:${bridgePort}/api/emojis/system?min_max_id=520&batch_size=100&pause_ms=0`
    );
    assert.equal(bridgeRes.status, 200);
    const bridgeJson = await bridgeRes.json();
    assert.equal(bridgeJson.count, 2);
    assert.equal(bridgeJson.emojis["514"].describe, "/王者连招");

    const unauthRes = await fetch("http://127.0.0.1:18982/emojis/system");
    assert.equal(unauthRes.status, 401);

    const milkyRes = await fetch("http://127.0.0.1:18982/emojis/system", {
      headers: { Authorization: "Bearer secret-token" },
    });
    assert.equal(milkyRes.status, 200);
    const milkyJson = await milkyRes.json();
    assert.equal(milkyJson.count, 2);
    assert.equal(milkyJson.emojis["179"].describe, "/doge");
  } finally {
    await milkyAdapter.stop();
    bridgeServer.wss.close();
    await new Promise((r) => bridgeServer.httpServer.close(r));
  }
});

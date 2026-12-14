"use strict";

const http = require("http");
const os = require("os");
const path = require("path");
const fs = require("fs");
const EventEmitter = require("node:events");
const Module = require("node:module");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  encodeForwardId,
  decodeForwardId,
  resolveForwardId,
  clearForwardRefCache,
  getMediaDownload,
} = require("../src/milky/id");
const { resolveOriginImageUrl } = require("../src/milky/message");
const {
  NtV2RkeyManager,
  classifyRkeyToken,
  parseScannableHeapRegions,
  scanProcessMemoryForRkeys,
} = require("../src/milky/ntv2-rkey");
const { handlers } = require("../src/milky/actions");
const { MilkyEventTranslator } = require("../src/milky/events");

function loadMilkyAdapter() {
  try {
    require.resolve("ws");
    return require("../src/milky/adapter").MilkyAdapter;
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
    const adapterPath = require.resolve("../src/milky/adapter");
    delete require.cache[adapterPath];
    return require(adapterPath).MilkyAdapter;
  } finally {
    Module._load = origLoad;
  }
}

const MilkyAdapter = loadMilkyAdapter();

test("encodeForwardId / decodeForwardId 紧凑无状态编解码、XML 安全且兼容重启后与缓存回退", () => {
  clearForwardRefCache();

  // 单层合并转发（parentMsgId === rootMsgId）
  const singleId = encodeForwardId({
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857162938",
  });
  assert.ok(singleId.startsWith("wf1."));
  assert.ok(singleId.length < 120, `expected compact forward_id, got len=${singleId.length}`);
  assert.match(singleId, /^[A-Za-z0-9._-]+$/, "forward_id 应仅含 XML/URL 安全字符");

  // 多层嵌套子合并转发（parentMsgId !== rootMsgId，含特殊字符 peerUid）
  const nestedId = encodeForwardId({
    chatType: 1,
    peerUid: "u_AbCdEf1234567890_xyz-99",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857163111",
  });
  assert.ok(nestedId.startsWith("wf1."));
  assert.ok(nestedId.length < 200);
  assert.match(nestedId, /^[A-Za-z0-9._-]+$/);

  // 内存缓存回退支持按裸 msgId 反查
  assert.deepEqual(resolveForwardId("7481920394857162938"), {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857162938",
  });

  // 清空全部内存缓存（模拟桥接进程/容器重启），自包含 forward_id 仍能无状态精确解码
  clearForwardRefCache();
  assert.equal(resolveForwardId("7481920394857162938"), null);

  assert.deepEqual(decodeForwardId(singleId), {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857162938",
  });
  assert.deepEqual(resolveForwardId(nestedId), {
    chatType: 1,
    peerUid: "u_AbCdEf1234567890_xyz-99",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857163111",
  });

  // 非法或损坏的令牌必须拒绝
  assert.equal(decodeForwardId(""), null);
  assert.equal(decodeForwardId("wf1."), null);
  assert.equal(decodeForwardId("wf1.invalid$$$"), null);
  assert.equal(decodeForwardId("wf1." + Buffer.from('{"not":"tuple"}').toString("base64url")), null);
  assert.equal(encodeForwardId({ chatType: 0, peerUid: "721800134", rootMsgId: "123" }), "");

  // 极端超长 peerUid 仍严格控制在 500 字符上限以内并可通过缓存解析
  const hugePeerUid = "u_" + "x".repeat(600);
  const cappedId = encodeForwardId({
    chatType: 1,
    peerUid: hugePeerUid,
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857162938",
  });
  assert.ok(cappedId.length < 500);
  assert.equal(resolveForwardId(cappedId).peerUid, hugePeerUid);
});

test("get_forwarded_messages 完整转换内部消息段、图片令牌/直链兜底、内部回复及三层嵌套转发", async () => {
  clearForwardRefCache();

  const multiMsgCalls = [];
  const multiMsgTable = new Map();

  // 第 1 层（顶层合并转发：root=8800001, parent=8800001）
  multiMsgTable.set("2:721800134:8800001:8800001", [
    // 灰条应被自动过滤
    { msgId: "8800100", msgType: 5, elements: [] },
    // 节点 1：文本 + QQ 表情 + 商城表情 + 携带 elementId 的图片（走 /media/<token> 代理令牌）
    {
      msgId: "8800101",
      msgSeq: "301",
      msgType: 2,
      senderUin: "10001",
      senderUid: "u_alice",
      sendNickName: "Alice",
      sendMemberName: "群友Alice",
      msgTime: "1795063001",
      // 模拟 getMultiMsg 子节点缺失 chatType / peerUid
      chatType: 0,
      peerUid: "",
      elements: [
        {
          elementType: 1,
          elementId: "1",
          textElement: { content: "看这张截图", atType: 0 },
        },
        {
          elementType: 6,
          elementId: "2",
          faceElement: { faceIndex: 14, faceType: 1 },
        },
        {
          elementType: 11,
          elementId: "3",
          marketFaceElement: {
            emojiPackageId: "245132",
            emojiId: "8eac45f33860b2bf4f7e2e78d714801a",
            key: "4befa2a09a66107f",
            faceName: "[吃瓜]",
          },
        },
        {
          elementType: 2,
          elementId: "4",
          picElement: {
            md5HexStr: "aabbccddeeff00112233445566778899",
            picWidth: 800,
            picHeight: 600,
            summary: "[截图]",
            picSubType: 0,
            originImageUrl: "/download?appid=1407&fileid=abc",
          },
        },
      ],
    },
    // 节点 2：引用回复节点 1 + 提及 + 无 elementId 图片（走 originImageUrl 直链兜底）+ 嵌套第 2 层子合并转发
    {
      msgId: "8800102",
      msgSeq: "302",
      msgType: 9,
      // 故意携带来源私聊的 chatType=1 与 peerUid="u_other"，验证嵌套 forward_id 仍继承顶层群 peer！
      chatType: 1,
      peerUid: "u_other_session",
      senderUin: "10002",
      senderUid: "u_bob",
      sendNickName: "Bob",
      msgTime: "1795063005",
      elements: [
        {
          elementType: 7,
          elementId: "10",
          replyElement: {
            replayMsgId: "8800101",
            replayMsgSeq: "301",
          },
        },
        {
          elementType: 1,
          elementId: "11",
          textElement: {
            content: "@Alice",
            atType: 2,
            atUid: "10001",
            atNtUid: "u_alice",
          },
        },
        {
          elementType: 2,
          elementId: "0",
          picElement: {
            md5HexStr: "11223344556677889900aabbccddeeff",
            picWidth: 300,
            picHeight: 300,
            summary: "[梗图]",
            picSubType: 1,
            originImageUrl: "/gchatpic_new/10002/123-456/0",
          },
        },
        {
          elementType: 16,
          elementId: "12",
          multiForwardMsgElement: {
            xmlContent:
              "<msg><item><title>嵌套的聊天记录</title><title>Carol: 内层第一句</title><summary>查看1条转发消息</summary></item></msg>",
          },
        },
      ],
    },
  ]);

  // 第 2 层（嵌套子合并转发：root=8800001, parent=8800102）
  multiMsgTable.set("2:721800134:8800001:8800102", [
    {
      msgId: "8800201",
      msgSeq: "0",
      msgType: 2,
      senderUin: "10003",
      sendNickName: "Carol",
      msgTime: "1795063010",
      elements: [
        {
          elementType: 1,
          elementId: "21",
          textElement: { content: "内层第一句", atType: 0 },
        },
        {
          elementType: 10,
          elementId: "22",
          arkElement: {
            bytesData: JSON.stringify({
              app: "com.tencent.multimsg",
              meta: {
                detail: {
                  source: "第三层聊天记录",
                  news: [{ text: "Dave: 最深层消息" }],
                  summary: "查看1条转发消息",
                },
              },
            }),
          },
        },
      ],
    },
  ]);

  // 第 3 层（孙级合并转发：root=8800001, parent=8800201）
  multiMsgTable.set("2:721800134:8800001:8800201", [
    {
      msgId: "8800301",
      msgSeq: "901",
      msgType: 2,
      senderUin: "10004",
      sendNickName: "Dave",
      msgTime: "1795063020",
      elements: [
        {
          elementType: 1,
          elementId: "31",
          textElement: { content: "最深层消息", atType: 0 },
        },
      ],
    },
  ]);

  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "小追求" },
    session: {
      getMsgService() {
        return {
          async getMultiMsg(peer, rootMsgId, parentMsgId) {
            multiMsgCalls.push({ peer, rootMsgId, parentMsgId });
            const key = `${peer.chatType}:${peer.peerUid}:${rootMsgId}:${parentMsgId}`;
            return { result: 0, msgList: multiMsgTable.get(key) || [] };
          },
        };
      },
    },
  };

  const translator = new MilkyEventTranslator(bridge, (token) => `http://127.0.0.1:8082/media/${token}`);

  // 顶层入站合并转发消息
  const inbound = translator.toIncomingMessage({
    msgId: "8800001",
    msgSeq: "200",
    chatType: 2,
    msgType: 11,
    senderUin: "10001",
    senderUid: "u_alice",
    peerUid: "721800134",
    peerUin: "721800134",
    peerName: "测试群",
    sendNickName: "Alice",
    msgTime: "1795063000",
    recallTime: "0",
    elements: [
      {
        elementType: 16,
        elementId: "1",
        multiForwardMsgElement: {
          xmlContent:
            "<msg><item><title>群聊的聊天记录</title><title>Alice: 看这张截图</title><summary>查看2条转发消息</summary></item></msg>",
        },
      },
    ],
  });

  const rootForwardSeg = inbound.segments[0];
  assert.equal(rootForwardSeg.type, "forward");
  assert.equal(rootForwardSeg.data.title, "群聊的聊天记录");
  assert.deepEqual(rootForwardSeg.data.preview, ["Alice: 看这张截图"]);
  assert.equal(rootForwardSeg.data.summary, "查看2条转发消息");

  // 读取第 1 层合并转发
  const level1 = await handlers.get_forwarded_messages(
    { forward_id: rootForwardSeg.data.forward_id },
    bridge,
    translator
  );
  assert.equal(level1.messages.length, 2);
  assert.deepEqual(multiMsgCalls[0], {
    peer: { chatType: 2, peerUid: "721800134", guildId: "" },
    rootMsgId: "8800001",
    parentMsgId: "8800001",
  });

  // 严格校验 IncomingForwardedMessage 字段集合
  for (const m of level1.messages) {
    assert.deepEqual(Object.keys(m).sort(), ["avatar_url", "message_seq", "segments", "sender_name", "time"]);
  }

  const m0 = level1.messages[0];
  assert.equal(m0.message_seq, 301);
  assert.equal(m0.sender_name, "群友Alice");
  assert.equal(m0.avatar_url, "https://q.qlogo.cn/headimg_dl?dst_uin=10001&spec=640");
  assert.equal(m0.time, 1795063001);
  assert.equal(m0.segments[0].type, "text");
  assert.equal(m0.segments[1].type, "face");
  assert.equal(m0.segments[1].data.face_id, "14");
  assert.equal(m0.segments[2].type, "market_face");
  assert.equal(m0.segments[2].data.summary, "[吃瓜]");
  assert.equal(m0.segments[3].type, "image");
  assert.match(m0.segments[3].data.temp_url, /^http:\/\/127\.0\.0\.1:8082\/media\/([0-9a-f]{32})$/);
  const mediaToken = m0.segments[3].data.temp_url.split("/media/")[1];
  const mediaEntry = getMediaDownload(mediaToken);
  assert.equal(mediaEntry.chatType, 2);
  assert.equal(mediaEntry.peerUid, "721800134");
  assert.equal(mediaEntry.msgId, "8800101");
  assert.equal(mediaEntry.elementId, "4");

  const m1 = level1.messages[1];
  assert.equal(m1.message_seq, 302);
  assert.equal(m1.sender_name, "Bob");
  // 校验内部 reply 段自动关联同批次节点 1
  assert.equal(m1.segments[0].type, "reply");
  assert.equal(m1.segments[0].data.message_seq, 301);
  assert.equal(m1.segments[0].data.sender_id, 10001);
  assert.equal(m1.segments[0].data.sender_name, "群友Alice");
  assert.equal(m1.segments[0].data.time, 1795063001);
  assert.equal(m1.segments[0].data.segments[0].data.text, "看这张截图");
  // 校验 mention 段包含 user_id 与 name
  assert.deepEqual(m1.segments[1], {
    type: "mention",
    data: { user_id: 10001, name: "Alice" },
  });
  // 校验 elementId="0" 的图片自动回退至直链 temp_url
  assert.equal(m1.segments[2].type, "image");
  assert.equal(m1.segments[2].data.sub_type, "sticker");
  assert.equal(m1.segments[2].data.temp_url, "https://gchat.qpic.cn/gchatpic_new/10002/123-456/0");

  // 校验第 2 层嵌套 forward 段元数据与寻址继承
  const nestedSeg2 = m1.segments[3];
  assert.equal(nestedSeg2.type, "forward");
  assert.equal(nestedSeg2.data.title, "嵌套的聊天记录");
  assert.deepEqual(nestedSeg2.data.preview, ["Carol: 内层第一句"]);
  assert.equal(nestedSeg2.data.summary, "查看1条转发消息");
  assert.deepEqual(decodeForwardId(nestedSeg2.data.forward_id), {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "8800001",
    parentMsgId: "8800102",
  });

  // 展开第 2 层合并转发
  const level2 = await handlers.get_forwarded_messages(
    { forward_id: nestedSeg2.data.forward_id },
    bridge,
    translator
  );
  assert.equal(level2.messages.length, 1);
  assert.equal(level2.messages[0].message_seq, 1); // msgSeq="0" 时回退 1-based 序号
  assert.equal(level2.messages[0].sender_name, "Carol");

  // 模拟进程重启清空内存缓存，使用全新的 MilkyEventTranslator 展开第 3 层孙级合并转发
  const nestedSeg3 = level2.messages[0].segments[1];
  assert.equal(nestedSeg3.type, "forward");
  assert.equal(nestedSeg3.data.title, "第三层聊天记录");
  clearForwardRefCache();
  const freshTranslator = new MilkyEventTranslator(bridge);
  const level3 = await handlers.get_forwarded_messages(
    { forward_id: nestedSeg3.data.forward_id },
    bridge,
    freshTranslator
  );
  assert.equal(level3.messages.length, 1);
  assert.equal(level3.messages[0].message_seq, 901);
  assert.equal(level3.messages[0].sender_name, "Dave");
  assert.equal(level3.messages[0].segments[0].data.text, "最深层消息");
  assert.deepEqual(multiMsgCalls[2], {
    peer: { chatType: 2, peerUid: "721800134", guildId: "" },
    rootMsgId: "8800001",
    parentMsgId: "8800201",
  });
});

test("get_history_messages 拉取的历史合并转发在重启后无状态读取，并兼容旧版裸 msgId 回退", async () => {
  clearForwardRefCache();

  const historyForwardMsg = {
    msgId: "9900555",
    msgSeq: "88",
    chatType: 1,
    msgType: 11,
    senderUin: "10009",
    senderUid: "u_friend9",
    peerUid: "u_friend9",
    peerUin: "10009",
    sendNickName: "老朋友",
    msgTime: "1795060000",
    recallTime: "0",
    elements: [
      {
        elementType: 16,
        elementId: "1",
        multiForwardMsgElement: {
          xmlContent:
            "<msg><item><title>私聊的聊天记录</title><title>老朋友: 历史记录</title><summary>查看1条转发消息</summary></item></msg>",
        },
      },
    ],
  };

  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "小追求" },
    session: {
      getMsgService() {
        return {
          async getMsgsIncludeSelf() {
            return { result: 0, msgList: [historyForwardMsg] };
          },
          async getMultiMsg(peer, rootMsgId, parentMsgId) {
            assert.deepEqual(peer, { chatType: 1, peerUid: "u_friend9", guildId: "" });
            assert.equal(rootMsgId, "9900555");
            assert.equal(parentMsgId, "9900555");
            return {
              result: 0,
              msgList: [
                {
                  msgId: "9900556",
                  msgSeq: "1",
                  msgType: 2,
                  senderUin: "10009",
                  sendNickName: "老朋友",
                  msgTime: "1795059999",
                  elements: [
                    {
                      elementType: 1,
                      elementId: "1",
                      textElement: { content: "历史记录正文", atType: 0 },
                    },
                  ],
                },
              ],
            };
          },
        };
      },
    },
  };

  const translator1 = new MilkyEventTranslator(bridge);
  translator1.recordUinUid("10009", "u_friend9");

  const hist = await handlers.get_history_messages(
    { message_scene: "friend", peer_id: 10009, limit: 10 },
    bridge,
    translator1
  );
  assert.equal(hist.messages.length, 1);
  const forwardSeg = hist.messages[0].segments[0];
  assert.equal(forwardSeg.type, "forward");
  assert.equal(forwardSeg.data.title, "私聊的聊天记录");
  assert.deepEqual(forwardSeg.data.preview, ["老朋友: 历史记录"]);

  // 兼容旧版裸 msgId（通过 forwardRefCache 或 translator1 缓存回退）
  clearForwardRefCache();
  const viaTranslatorFallback = await handlers.get_forwarded_messages(
    { forward_id: "9900555" },
    bridge,
    translator1
  );
  assert.equal(viaTranslatorFallback.messages.length, 1);
  assert.equal(viaTranslatorFallback.messages[0].segments[0].data.text, "历史记录正文");

  // 模拟重启（清空缓存 + 全新转换器），通过历史消息中的自包含 forward_id 无状态读取
  clearForwardRefCache();
  const translator2 = new MilkyEventTranslator(bridge);
  const afterRestart = await handlers.get_forwarded_messages(
    { forward_id: forwardSeg.data.forward_id },
    bridge,
    translator2
  );
  assert.equal(afterRestart.messages.length, 1);
  assert.equal(afterRestart.messages[0].segments[0].data.text, "历史记录正文");

  // 错误参数与未知 forward_id 校验
  await assert.rejects(() => handlers.get_forwarded_messages({ forward_id: "" }, bridge, translator2), /Invalid forward_id/);
  await assert.rejects(
    () => handlers.get_forwarded_messages({ forward_id: "unknown_bare_id" }, bridge, translator2),
    /Invalid or unknown forward_id/
  );
});

test("顶层回复消息在 msg.records 中引用早期合并转发时，quoted forward_id 的 rootMsgId 与 parentMsgId 均为被引用记录自身 msgId", async () => {
  clearForwardRefCache();

  const multiMsgCalls = [];
  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "小追求" },
    session: {
      getMsgService() {
        return {
          async getMultiMsg(peer, rootMsgId, parentMsgId) {
            multiMsgCalls.push({ peer, rootMsgId, parentMsgId });
            return {
              result: 0,
              msgList: [
                {
                  msgId: "9100010",
                  msgSeq: "1",
                  msgType: 2,
                  senderUin: "10001",
                  sendNickName: "Alice",
                  msgTime: "1795070000",
                  elements: [{ elementType: 1, elementId: "1", textElement: { content: "早期转发里的内容", atType: 0 } }],
                },
              ],
            };
          },
        };
      },
    },
  };

  const translator = new MilkyEventTranslator(bridge);

  // 群友发送消息 9002 引用早期（未缓存、且内嵌 record 缺失 chatType/peerUid）的合并转发消息 9001
  const replyIncoming = translator.toIncomingMessage({
    msgId: "9002",
    msgSeq: "502",
    chatType: 2,
    msgType: 9,
    senderUin: "10002",
    senderUid: "u_bob",
    peerUid: "721800134",
    peerUin: "721800134",
    peerName: "测试群",
    sendNickName: "Bob",
    msgTime: "1795070100",
    recallTime: "0",
    elements: [
      {
        elementType: 7,
        elementId: "1",
        replyElement: {
          replayMsgId: "0",
          replayMsgSeq: "401",
          sourceMsgIdInRecords: "9001",
        },
      },
      {
        elementType: 1,
        elementId: "2",
        textElement: { content: "帮我看看这条转发", atType: 0 },
      },
    ],
    records: [
      {
        msgId: "9001",
        msgSeq: "401",
        // 故意缺失 chatType 与 peerUid，验证从宿主消息补齐且不污染 rootMsgId
        chatType: 0,
        peerUid: "",
        msgType: 11,
        senderUin: "10001",
        sendNickName: "Alice",
        msgTime: "1795070000",
        elements: [
          {
            elementType: 16,
            elementId: "10",
            multiForwardMsgElement: {
              xmlContent:
                "<msg><item><title>群聊的聊天记录</title><title>Alice: 早期转发里的内容</title><summary>查看1条转发消息</summary></item></msg>",
            },
          },
        ],
      },
    ],
  });

  const replySeg = replyIncoming.segments[0];
  assert.equal(replySeg.type, "reply");
  assert.ok(replySeg.data.message_seq > 0);
  assert.equal(replySeg.data.segments.length, 1);
  assert.equal(replySeg.data.segments[0].type, "forward");

  // 1) reply.data.segments 兜底路径中的 forward_id 必须指向 9001（而非引用者 9002）
  const inlineQuotedFwdId = replySeg.data.segments[0].data.forward_id;
  assert.deepEqual(decodeForwardId(inlineQuotedFwdId), {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "9001",
    parentMsgId: "9001",
  });

  // 2) get_message 缓存路径中的被引用消息同样拥有指向 9001 的自包含 forward_id
  const cachedQuoted = await handlers.get_message({ message_seq: replySeg.data.message_seq }, bridge, translator);
  assert.deepEqual(decodeForwardId(cachedQuoted.message.segments[0].data.forward_id), {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "9001",
    parentMsgId: "9001",
  });

  // 3) 调用 get_forwarded_messages 时以 rootMsgId="9001", parentMsgId="9001" 查询 getMultiMsg
  const expanded = await handlers.get_forwarded_messages({ forward_id: inlineQuotedFwdId }, bridge, translator);
  assert.equal(expanded.messages.length, 1);
  assert.equal(expanded.messages[0].segments[0].data.text, "早期转发里的内容");
  assert.deepEqual(multiMsgCalls[0], {
    peer: { chatType: 2, peerUid: "721800134", guildId: "" },
    rootMsgId: "9001",
    parentMsgId: "9001",
  });
});

test("resolveOriginImageUrl 区分 NTv2 /download 域名，且 /media/:token 在 downloadRichMedia 报错或超时后回退 originUrl", async () => {
  // 1) 校验 NTv2 /download?... 与传统 /gchatpic_new/... 的 CDN 域名解析
  assert.equal(
    resolveOriginImageUrl({ originImageUrl: "/download?appid=1407&fileid=abc&rkey=xyz" }),
    "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=xyz"
  );
  assert.equal(
    resolveOriginImageUrl({ originImageUrl: "/gchatpic_new/10001/123-456/0" }),
    "https://gchat.qpic.cn/gchatpic_new/10001/123-456/0"
  );
  assert.equal(
    resolveOriginImageUrl({ originImageUrl: "https://example.com/custom.png" }),
    "https://example.com/custom.png"
  );

  // 构造最小合法 PNG 魔数字节（1x1 PNG 头特征）
  const samplePng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  let originHits = 0;

  const originServer = http.createServer((req, res) => {
    originHits++;
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": samplePng.length });
    res.end(samplePng);
  });
  await new Promise((resolve) => originServer.listen(0, "127.0.0.1", resolve));
  const originPort = originServer.address().port;

  // 找一个可用临时端口启动 MilkyAdapter，并将内核下载超时设为 60ms 以加速验证超时回退
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const milkyPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const tempMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-fwd-media-"));
  let kernelMode = "error"; // "error" | "hang"
  let adapter = null;

  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "小追求" },
    session: {
      getMsgService() {
        return {
          async getMultiMsg() {
            const imgIdx = kernelMode === "error" ? "1" : "2";
            return {
              result: 0,
              msgList: [
                {
                  msgId: `950000${imgIdx}`,
                  msgSeq: imgIdx,
                  msgType: 2,
                  senderUin: "10001",
                  sendNickName: "Alice",
                  msgTime: "1795080000",
                  elements: [
                    {
                      elementType: 2,
                      elementId: `40${imgIdx}`,
                      picElement: {
                        md5HexStr: `deadbeef00000000000000000000000${imgIdx}`,
                        sourcePath: path.join(tempMediaDir, `missing_${imgIdx}.png`),
                        picWidth: 100,
                        picHeight: 100,
                        summary: "[转发截图]",
                        picSubType: 0,
                        originImageUrl: `http://127.0.0.1:${originPort}/img_${imgIdx}.png`,
                      },
                    },
                  ],
                },
              ],
            };
          },
          downloadRichMedia(req) {
            if (kernelMode === "error") {
              setImmediate(() => {
                adapter.pushEvent("nodeIKernelMsgListener", "onRichMediaDownloadComplete", {
                  msgId: req.msgId,
                  msgElementId: req.elementId,
                  fileErrCode: "2001",
                  fileErrMsg: "multiMsg child not in local db",
                });
              });
            }
            // kernelMode === "hang" 时故意不触发回调以模拟内核挂起超时
          },
        };
      },
    },
  };

  adapter = new MilkyAdapter(
    {
      host: "127.0.0.1",
      port: milkyPort,
      mediaKernelTimeoutMs: 60,
      mediaOriginTimeoutMs: 2000,
    },
    bridge
  );
  await adapter.start();

  try {
    const fwdId = encodeForwardId({
      chatType: 2,
      peerUid: "721800134",
      rootMsgId: "9500000",
      parentMsgId: "9500000",
    });

    // 场景 A：downloadRichMedia 返回错误码 -> /media/:token 自动回退拉取 originUrl
    kernelMode = "error";
    const resA = await handlers.get_forwarded_messages({ forward_id: fwdId }, bridge, adapter.eventTranslator);
    const tempUrlA = resA.messages[0].segments[0].data.temp_url;
    assert.match(tempUrlA, /^http:\/\/127\.0\.0\.1:\d+\/media\/[0-9a-f]{32}$/);

    const mediaRespA = await fetch(tempUrlA);
    assert.equal(mediaRespA.status, 200);
    assert.equal(mediaRespA.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await mediaRespA.arrayBuffer()), samplePng);
    assert.equal(originHits, 1);

    // 场景 B：downloadRichMedia 挂起超时 -> 命中短超时上限后回退拉取 originUrl
    kernelMode = "hang";
    const resB = await handlers.get_forwarded_messages({ forward_id: fwdId }, bridge, adapter.eventTranslator);
    const tempUrlB = resB.messages[0].segments[0].data.temp_url;
    const mediaRespB = await fetch(tempUrlB);
    assert.equal(mediaRespB.status, 200);
    assert.equal(mediaRespB.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await mediaRespB.arrayBuffer()), samplePng);
    assert.equal(originHits, 2);
  } finally {
    await adapter.stop();
    await new Promise((resolve) => originServer.close(resolve));
    try {
      fs.rmSync(tempMediaDir, { recursive: true, force: true });
    } catch {}
  }
});

function makeSyntheticRkey(kindByte, seedChar) {
  const payload = Buffer.alloc(52);
  payload[0] = 0x08;
  payload[1] = kindByte;
  payload[2] = 0x12;
  payload[3] = 0x30;
  payload.fill(seedChar.charCodeAt(0), 4);
  return payload.toString("base64url");
}

test("scanProcessMemoryForRkeys 仅扫描匿名 rw-p 堆段并正确分类群聊/私聊 NTv2 RKey", async () => {
  const groupRkey = makeSyntheticRkey(1, "G"); // CAES... (appid=1407)
  const c2cRkey = makeSyntheticRkey(3, "C"); // CAMS... (appid=1406)
  const ignoredFileRkey = makeSyntheticRkey(1, "F");
  assert.equal(classifyRkeyToken(groupRkey), 1);
  assert.equal(classifyRkeyToken(c2cRkey), 3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-rkey-mem-"));
  const memPath = path.join(tmpDir, "mock.mem");
  const mapsPath = path.join(tmpDir, "mock.maps");

  try {
    // 构造 3 段模拟虚拟内存：[0..512) 匿名堆、[512..1024) 文件映射段（应跳过）、[1024..1536) [anon:ntqq]
    const memBuf = Buffer.alloc(1536, 0x20);
    Buffer.from(`noise&rkey=${groupRkey}\0`, "latin1").copy(memBuf, 64);
    Buffer.from(`file&rkey=${ignoredFileRkey}\0`, "latin1").copy(memBuf, 600);
    Buffer.from(`anon&rkey=${c2cRkey}\0`, "latin1").copy(memBuf, 1100);
    fs.writeFileSync(memPath, memBuf);

    const mapsText = [
      "00000000-00000200 rw-p 00000000 00:00 0                          [heap]",
      "00000200-00000400 rw-p 00000000 08:01 12345                      /opt/QQ/resources/app/wrapper.node",
      "00000400-00000600 rw-p 00000000 00:00 0                          [anon:nt_rkey]",
      "00000600-00000800 r-xp 00000000 00:00 0",
      "00000800-00000a00 rw-p 00000000 00:00 0                          [stack]",
    ].join("\n");
    fs.writeFileSync(mapsPath, mapsText, "utf8");

    const regions = parseScannableHeapRegions(mapsText);
    assert.deepEqual(regions, [
      { start: 0, size: 512 },
      { start: 1024, size: 512 },
    ]);

    const rkeys = await scanProcessMemoryForRkeys({ mapsPath, memPath });
    assert.deepEqual(rkeys, [groupRkey, c2cRkey]);

    const mgr = new NtV2RkeyManager({ mapsPath, memPath });
    const cand1407 = await mgr.getCandidateRkeys("1407");
    assert.equal(cand1407[0], groupRkey);
    const cand1406 = await mgr.getCandidateRkeys("1406");
    assert.equal(cand1406[0], c2cRkey);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("合并转发 NTv2 无 rkey 图片直连补齐 rkey、超大图自动降级 spec=720、过期自动刷新，并处理 1094950020 掩码头像", async () => {
  clearForwardRefCache();

  const samplePng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const sampleJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

  let activeGroupRkey = makeSyntheticRkey(1, "A");
  const rotatedGroupRkey = makeSyntheticRkey(1, "B");
  const audioCamsRkey = makeSyntheticRkey(3, "X"); // 非图片 CAMS 令牌，1406 请求会返回 400
  const validC2cRkey = makeSyntheticRkey(3, "P"); // 真正的 1406 私聊图片令牌

  let currentScannerKeys = [audioCamsRkey, validC2cRkey, activeGroupRkey];
  let refreshNudges = 0;
  const cdnRequests = [];

  const cdnServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const appid = u.searchParams.get("appid");
    const fileid = u.searchParams.get("fileid");
    const spec = u.searchParams.get("spec");
    const rkey = u.searchParams.get("rkey");
    cdnRequests.push({ appid, fileid, spec, rkey });

    if (!rkey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end('{"retcode":-5503010,"msg":"missing rkey"}');
      return;
    }

    if (appid === "1407") {
      if (rkey !== activeGroupRkey) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"retcode":-5503011,"msg":"invalid or expired group rkey"}');
        return;
      }
      // 模拟未知 fileSize 但实际响应头 Content-Length=18MB 的原图，验证自动切换 spec=720
      if (fileid === "fid_unknown_huge" && spec === "0") {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": "18780792" });
        res.end(samplePng);
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": samplePng.length });
      res.end(samplePng);
      return;
    }

    if (appid === "1406") {
      if (rkey !== validC2cRkey) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"retcode":-5503012,"msg":"wrong c2c rkey"}');
        return;
      }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": sampleJpg.length });
      res.end(sampleJpg);
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cdnServer.listen(0, "127.0.0.1", resolve));
  const cdnPort = cdnServer.address().port;

  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const milkyPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const tempMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-ntv2-fwd-"));
  let downloadRichMediaCalls = 0;

  const bridge = {
    selfInfo: { uin: "487657862", uid: "u_bot", nickName: "小追求" },
    session: {
      getRichMediaService() {
        return {
          async downloadFileByUrlList() {
            refreshNudges++;
            // 模拟内核刷新后 rkey_mgr 写入了新的群聊 RKey
            currentScannerKeys = [audioCamsRkey, validC2cRkey, rotatedGroupRkey];
            return { result: 0, return_list: ["1"] };
          },
        };
      },
      getMsgService() {
        return {
          downloadRichMedia() {
            // 故意挂起不回调：验证合并转发图片走 origin-first 快速路径，绝不空等 4s！
            downloadRichMediaCalls++;
          },
          async getMultiMsg() {
            return {
              result: 0,
              msgList: [
                // 1) 18.78MB 群转发大图（无 &rkey=，且 senderUin=1094950020 携带 multiTransInfo.fromFaceUrl）
                {
                  msgId: "7719164285273006211",
                  msgSeq: "2626649",
                  msgType: 2,
                  chatType: 2,
                  peerUid: "284840486",
                  senderUin: "1094950020",
                  sendNickName: "白珀",
                  msgTime: "1797252742",
                  multiTransInfo: {
                    fromFaceUrl: "http://qh.qlogo.cn/g?b=oidb&ek=REAL_MASKED_AVATAR&s=0",
                  },
                  elements: [
                    {
                      elementType: 2,
                      elementId: "7719164285273006209",
                      picElement: {
                        md5HexStr: "2c5f3907f5bb8344a5411447f3681621",
                        fileSize: "18780792",
                        picWidth: 2688,
                        picHeight: 4992,
                        sourcePath: path.join(tempMediaDir, "not_on_disk_1.png"),
                        originImageUrl: `http://127.0.0.1:${cdnPort}/download?appid=1407&fileid=fid_18mb&spec=0`,
                      },
                    },
                  ],
                },
                // 2) fileSize="0" 但服务端 Content-Length 达 18MB 的群转发图片
                {
                  msgId: "7719164285273006223",
                  msgSeq: "69063",
                  msgType: 2,
                  chatType: 2,
                  peerUid: "284840486",
                  senderUin: "1094950020",
                  sendNickName: "白珀",
                  msgTime: "1797252460",
                  elements: [
                    {
                      elementType: 2,
                      elementId: "7719164285273006221",
                      picElement: {
                        md5HexStr: "3e973c14c4d5f046af798f15ceea870b",
                        fileSize: "0",
                        picWidth: 2560,
                        picHeight: 1440,
                        sourcePath: path.join(tempMediaDir, "not_on_disk_2.png"),
                        originImageUrl: `http://127.0.0.1:${cdnPort}/download?appid=1407&fileid=fid_unknown_huge&spec=0`,
                      },
                    },
                  ],
                },
                // 3) appid=1406 私聊转发图片（需跳过非图片 CAMS rkey 命中 validC2cRkey）
                {
                  msgId: "7717606252070115190",
                  msgSeq: "69064",
                  msgType: 2,
                  chatType: 2,
                  peerUid: "284840486",
                  senderUin: "10001",
                  sendNickName: "Alice",
                  msgTime: "1797252474",
                  elements: [
                    {
                      elementType: 2,
                      elementId: "7717606252070115189",
                      picElement: {
                        md5HexStr: "59b85068484253151825bdc1fa41d7c3",
                        fileSize: "452144",
                        picWidth: 1080,
                        picHeight: 720,
                        sourcePath: path.join(tempMediaDir, "not_on_disk_3.jpg"),
                        originImageUrl: `http://127.0.0.1:${cdnPort}/download?appid=1406&fileid=fid_c2c&spec=0`,
                      },
                    },
                  ],
                },
                // 4) 普通大小群转发图片（测试 RKey 过期轮换后自动触发内核刷新并重扫成功）
                {
                  msgId: "7719164285273006238",
                  msgSeq: "69067",
                  msgType: 2,
                  chatType: 2,
                  peerUid: "284840486",
                  senderUin: "10001",
                  sendNickName: "Alice",
                  msgTime: "1797252491",
                  elements: [
                    {
                      elementType: 2,
                      elementId: "7719164285273006237",
                      picElement: {
                        md5HexStr: "d4b75ade63651ae7cef76804101dbfed",
                        fileSize: "112575",
                        picWidth: 781,
                        picHeight: 437,
                        sourcePath: path.join(tempMediaDir, "not_on_disk_4.png"),
                        originImageUrl: `http://127.0.0.1:${cdnPort}/download?appid=1407&fileid=fid_small&spec=0`,
                      },
                    },
                  ],
                },
              ],
            };
          },
        };
      },
    },
  };

  const adapter = new MilkyAdapter(
    {
      host: "127.0.0.1",
      port: milkyPort,
      ntv2Hosts: ["127.0.0.1"],
      rkeyScanner: async () => currentScannerKeys,
      mediaKernelTimeoutMs: 3000,
    },
    bridge
  );
  await adapter.start();

  try {
    const fwdId = encodeForwardId({
      chatType: 2,
      peerUid: "721800134",
      rootMsgId: "7719164285273006197",
      parentMsgId: "7719164285273006197",
    });

    const { messages } = await handlers.get_forwarded_messages({ forward_id: fwdId }, bridge, adapter.eventTranslator);
    assert.equal(messages.length, 4);

    // 校验 1094950020 掩码发送者使用 multiTransInfo.fromFaceUrl（无数据时为空串），而非伪造 dst_uin=1094950020
    assert.equal(messages[0].avatar_url, "http://qh.qlogo.cn/g?b=oidb&ek=REAL_MASKED_AVATAR&s=0");
    assert.equal(messages[1].avatar_url, "");
    assert.equal(messages[2].avatar_url, "https://q.qlogo.cn/headimg_dl?dst_uin=10001&spec=640");

    // 1) 18.78MB 大图：直接走 spec=720 + activeGroupRkey，不调用挂起的 downloadRichMedia
    const startedAt = Date.now();
    const r1 = await fetch(messages[0].segments[0].data.temp_url);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await r1.arrayBuffer()), samplePng);
    assert.equal(downloadRichMediaCalls, 0);
    assert.ok(Date.now() - startedAt < 1500, "origin-first 快速路径不应等待内核下载超时");
    assert.equal(cdnRequests[0].spec, "720");
    assert.equal(cdnRequests[0].rkey, activeGroupRkey);

    // 2) fileSize="0" 但 Content-Length=18MB：探测到超限后立即中断 spec=0 并自动切换 spec=720
    const r2 = await fetch(messages[1].segments[0].data.temp_url);
    assert.equal(r2.status, 200);
    assert.deepEqual(Buffer.from(await r2.arrayBuffer()), samplePng);
    assert.ok(cdnRequests.some((q) => q.fileid === "fid_unknown_huge" && q.spec === "720"));

    // 3) appid=1406 私聊转发图：自动跳过返回 400 的音频 CAMS key，命中 validC2cRkey
    const r3 = await fetch(messages[2].segments[0].data.temp_url);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await r3.arrayBuffer()), sampleJpg);

    // 4) 模拟服务端群聊 RKey 过期轮换：已缓存的 activeGroupRkey 返回 400 -> 自动触发内核刷新 + 重扫并用 rotatedGroupRkey 成功拉取
    activeGroupRkey = rotatedGroupRkey;
    const r4 = await fetch(messages[3].segments[0].data.temp_url);
    assert.equal(r4.status, 200);
    assert.deepEqual(Buffer.from(await r4.arrayBuffer()), samplePng);
    assert.ok(refreshNudges >= 1);
  } finally {
    await adapter.stop();
    await new Promise((resolve) => cdnServer.close(resolve));
    try {
      fs.rmSync(tempMediaDir, { recursive: true, force: true });
    } catch {}
  }
});

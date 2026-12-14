"use strict";

const test = require("node:test");
const assert = require("node:assert");
const {
  formatSegmentsSummary,
  formatMilkyEventLog,
  formatMilkyApiLog,
  formatKernelEventDebug,
} = require("../src/log-format");
const {
  logStructured,
  logDebug,
  getLogs,
  getDebugLogCount,
  clearLogs,
} = require("../src/logger");

test("formatSegmentsSummary 将混合消息段转换为简洁人类可读文本", () => {
  const text = formatSegmentsSummary([
    { type: "reply", data: { message_seq: 431218 } },
    { type: "mention", data: { user_id: 10001 } },
    { type: "text", data: { text: "晚上吃什么？\n火锅吗" } },
    { type: "image", data: { sub_type: "normal", summary: "[图片]" } },
    { type: "image", data: { sub_type: "sticker", summary: "[滑稽]" } },
    { type: "market_face", data: { emoji_package_id: 245132, emoji_id: "8eac", key: "k", summary: "[吃瓜]" } },
    { type: "file", data: { file_name: "menu.pdf", file_size: 2048 } },
  ]);
  assert.strictEqual(text, "[回复 #431218] @10001 晚上吃什么？ 火锅吗 [图片] [滑稽] [吃瓜] [文件: menu.pdf (2.0 KB)]");

  const forwardFull = formatSegmentsSummary([
    {
      type: "forward",
      data: {
        forward_id: "wf1.test",
        title: "群聊的聊天记录",
        preview: ["Alice: hi"],
        summary: "查看3条转发消息",
      },
    },
  ]);
  assert.strictEqual(forwardFull, "[合并转发: 群聊的聊天记录 (查看3条转发消息)]");
  assert.strictEqual(
    formatSegmentsSummary([{ type: "forward", data: { title: "私聊的聊天记录" } }]),
    "[合并转发: 私聊的聊天记录]"
  );
  assert.strictEqual(
    formatSegmentsSummary([{ type: "forward", data: { summary: "查看5条转发消息" } }]),
    "[合并转发 (查看5条转发消息)]"
  );
  assert.strictEqual(formatSegmentsSummary([{ type: "forward", data: {} }]), "[合并转发]");
});

test("formatMilkyEventLog 格式化群聊消息、撤回、禁言及空数据兜底", () => {
  const msgLog = formatMilkyEventLog({
    event_type: "message_receive",
    self_id: 487657862,
    data: {
      message_scene: "group",
      peer_id: 721800134,
      message_seq: 108,
      sender_id: 2829235964,
      group: { group_id: 721800134, group_name: "核心交流群" },
      group_member: { user_id: 2829235964, nickname: "张三", card: "群主张三" },
      segments: [{ type: "text", data: { text: "大家好" } }],
    },
  });
  assert.strictEqual(msgLog.tag, "msg");
  assert.strictEqual(msgLog.text, "收到群聊 · 核心交流群(721800134) · 群主张三(2829235964): 大家好 (#108)");
  assert.ok(msgLog.detail.includes('"event_type":"message_receive"'));

  const recallLog = formatMilkyEventLog({
    event_type: "message_recall",
    data: { message_scene: "group", peer_id: 721800134, operator_id: 2829235964, message_seq: 108 },
  });
  assert.strictEqual(recallLog.tag, "msg");
  assert.strictEqual(recallLog.text, "消息撤回 · 群 721800134 · 操作人 2829235964 (#108)");

  const emptySafe = formatMilkyEventLog({ event_type: "message_receive", data: {} });
  assert.strictEqual(emptySafe.tag, "msg");
  assert.ok(emptySafe.text.includes("[空消息]"));
});

test("formatMilkyApiLog 格式化发送消息、历史查询与失败日志", () => {
  const fakeTranslator = {
    buildGroupEntity(id) {
      return { group_id: Number(id), group_name: "测试群" };
    },
    buildFriendEntity(id) {
      return { user_id: Number(id), nickname: "小明", remark: "死党" };
    },
  };

  const sendLog = formatMilkyApiLog({
    action: "send_group_message",
    params: {
      group_id: 721800134,
      message: [{ type: "text", data: { text: "收到" } }],
    },
    result: { message_seq: 501 },
    durationMs: 14.5,
    source: "api",
    translator: fakeTranslator,
  });
  assert.strictEqual(sendLog.tag, "msg");
  assert.strictEqual(sendLog.text, "发送群聊 · 测试群(721800134): 收到 (#501) · 14.5ms");

  const histLog = formatMilkyApiLog({
    action: "get_history_messages",
    params: { message_scene: "group", peer_id: 721800134, limit: 20 },
    result: { messages: [{}, {}, {}] },
    durationMs: 22,
    source: "console-debug",
    translator: fakeTranslator,
  });
  assert.strictEqual(histLog.tag, "milky");
  assert.strictEqual(histLog.text, "[调试] 查询历史消息 · 测试群(721800134) -> 返回 3 条 · 22ms");

  const errLog = formatMilkyApiLog({
    action: "send_private_message",
    params: { user_id: 10001 },
    error: "Session not ready",
    durationMs: 3,
    source: "api",
    translator: fakeTranslator,
  });
  assert.strictEqual(errLog.tag, "milky");
  assert.strictEqual(errLog.text, "API 失败 · send_private_message · 用户 10001 · Session not ready · 3ms");

  const fwdApiLog = formatMilkyApiLog({
    action: "get_forwarded_messages",
    params: { forward_id: "wf1.WzIsIjcyMTgwMDEzNCIsIjc3MDAwMDEiXQ" },
    result: { messages: [{}, {}] },
    durationMs: 18,
    source: "api",
    translator: fakeTranslator,
  });
  assert.strictEqual(fwdApiLog.tag, "milky");
  assert.strictEqual(
    fwdApiLog.text,
    "查询合并转发 · wf1.WzIsIjcyMTgwMDEzNCIsIjc3MDAwMDEiXQ -> 返回 2 条 · 18ms"
  );
});

test("formatKernelEventDebug 提炼底层 NTQQ 回调摘要并保留详情", () => {
  const recv = formatKernelEventDebug("nodeIKernelMsgListener", "onRecvMsg", [
    { msgId: "1", chatType: 2, peerUin: "721800134" },
  ]);
  assert.strictEqual(recv.text, "Msg/onRecvMsg · 1 条消息 (群 721800134)");
  assert.ok(recv.detail.includes('"peerUin":"721800134"'));

  const recent = formatKernelEventDebug("nodeIKernelRecentContactListener", "onRecentContactListChangedVer2", [[{}]]);
  assert.strictEqual(recent.text, "RecentContact/onRecentContactListChangedVer2 · 最近会话变更 (1 项)");

  const unread = formatKernelEventDebug("nodeIKernelMsgListener", "onContactUnreadCntUpdate", {});
  assert.strictEqual(unread.text, "Msg/onContactUnreadCntUpdate · 未读计数更新");
});

test("logger 隔离 debug 缓冲区，高频内核调试日志不会挤掉正常业务日志", () => {
  clearLogs();
  logStructured("info", "msg", "重要业务消息 1", '{"ok":true}');
  for (let i = 0; i < 350; i++) {
    logDebug("kernel", `RecentContact/onRecentContactNotification #${i}`, `{"i":${i}}`);
  }
  logStructured("warn", "bridge", "掉线提醒");

  const normalOnly = getLogs();
  assert.strictEqual(normalOnly.length, 2);
  assert.strictEqual(normalOnly[0].text, "重要业务消息 1");
  assert.strictEqual(normalOnly[0].detail, '{"ok":true}');
  assert.strictEqual(normalOnly[1].text, "掉线提醒");

  assert.strictEqual(getDebugLogCount(), 300);

  const merged = getLogs({ includeDebug: true });
  assert.strictEqual(merged.length, 302);
  assert.strictEqual(merged[0].text, "重要业务消息 1");
  assert.strictEqual(merged[merged.length - 1].text, "掉线提醒");
  for (let i = 1; i < merged.length; i++) {
    assert.ok(merged[i].id > merged[i - 1].id, "合并日志应严格按 id 升序排列");
  }

  clearLogs();
});

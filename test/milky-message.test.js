"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ntToMilky, parseMultiForwardXml, parseMultiMsgArk } = require("../src/milky/message");
const { decodeForwardId } = require("../src/milky/id");

test("ntToMilky 将 marketFaceElement 转换为 Milky 标准 market_face 消息段", () => {
  const segments = ntToMilky([
    {
      elementType: 11,
      elementId: "1",
      marketFaceElement: {
        emojiPackageId: "245132",
        emojiId: "8eac45f33860b2bf4f7e2e78d714801a",
        key: "4befa2a09a66107f",
        faceName: "[吃瓜]",
        imageWidth: 300,
        imageHeight: 300,
      },
    },
    {
      elementType: 11,
      elementId: "2",
      marketFaceElement: {
        emojiPackageId: 0,
        emojiId: "",
        faceName: "",
      },
    },
  ]);

  assert.deepEqual(segments, [
    {
      type: "market_face",
      data: {
        emoji_package_id: 245132,
        emoji_id: "8eac45f33860b2bf4f7e2e78d714801a",
        key: "4befa2a09a66107f",
        summary: "[吃瓜]",
        url: "https://gxh.vip.qq.com/club/item/parcel/item/8e/8eac45f33860b2bf4f7e2e78d714801a/raw300.gif",
      },
    },
    {
      type: "market_face",
      data: {
        emoji_package_id: 0,
        emoji_id: "",
        key: "",
        summary: "[商城表情]",
        url: "",
      },
    },
  ]);
});

test("ntToMilky 从 multiForwardMsgElement.xmlContent 提取 title/preview/summary 并反转义 XML 实体", () => {
  const xmlContent = `<?xml version="1.0" encoding="utf-8"?>
<msg serviceID="35" templateID="1" action="viewMultiMsg" brief="[聊天记录]" tSum="3">
  <item layout="1">
    <title color="#000000" size="34">Alice &amp; Bob 的聊天记录</title>
    <title color="#777777" size="26">Alice: 1 &lt; 2 &amp;&amp; 3 &gt; 1 &quot;ok&quot; &apos;yes&apos;</title>
    <title color="#777777" size="26" data-path="a/b">Bob: 表情 &#x1F600; &#65; 防二次反转义 &amp;lt;tag&amp;gt;</title>
    <title color="#777777" size="26"/>
    <hr hidden="false" style="0" />
    <summary color="#808080" size="26">查看3条转发消息</summary>
  </item>
  <source name="聊天记录" />
</msg>`;

  const msg = {
    msgId: "7481920394857162938",
    chatType: 2,
    peerUid: "721800134",
  };

  const segments = ntToMilky([{ elementType: 16, elementId: "10", multiForwardMsgElement: { xmlContent } }], msg);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, "forward");
  assert.equal(segments[0].data.title, "Alice & Bob 的聊天记录");
  assert.deepEqual(segments[0].data.preview, [
    'Alice: 1 < 2 && 3 > 1 "ok" \'yes\'',
    "Bob: 表情 😀 A 防二次反转义 &lt;tag&gt;",
  ]);
  assert.equal(segments[0].data.summary, "查看3条转发消息");

  const decoded = decodeForwardId(segments[0].data.forward_id);
  assert.deepEqual(decoded, {
    chatType: 2,
    peerUid: "721800134",
    rootMsgId: "7481920394857162938",
    parentMsgId: "7481920394857162938",
  });

  // 缺失或空标签容错与 CDATA 支持
  assert.deepEqual(parseMultiForwardXml(""), { title: "", preview: [], summary: "" });
  assert.deepEqual(parseMultiForwardXml("<msg><item><title/><summary/></item></msg>"), {
    title: "",
    preview: [],
    summary: "",
  });
  assert.deepEqual(
    parseMultiForwardXml("<msg><item><title><![CDATA[原生 &lt; 标题]]></title></item></msg>"),
    { title: "原生 &lt; 标题", preview: [], summary: "" }
  );
});

test("ntToMilky 从 arkElement (com.tencent.multimsg) 提取 meta.detail 中的 title/preview/summary", () => {
  const arkPayload = {
    app: "com.tencent.multimsg",
    prompt: "[聊天记录]",
    meta: {
      detail: {
        source: "群聊的聊天记录",
        news: [{ text: "张三: 今晚开黑吗" }, { text: "" }, null, { text: "李四: [图片]" }],
        summary: "查看2条转发消息",
        resid: "resid_abc",
      },
    },
  };

  const msg = {
    msgId: "7481920394857163000",
    chatType: 1,
    peerUid: "u_friend_uid_123",
  };

  const segments = ntToMilky(
    [{ elementType: 10, elementId: "20", arkElement: { bytesData: JSON.stringify(arkPayload) } }],
    msg
  );

  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, "forward");
  assert.equal(segments[0].data.title, "群聊的聊天记录");
  assert.deepEqual(segments[0].data.preview, ["张三: 今晚开黑吗", "李四: [图片]"]);
  assert.equal(segments[0].data.summary, "查看2条转发消息");
  assert.deepEqual(decodeForwardId(segments[0].data.forward_id), {
    chatType: 1,
    peerUid: "u_friend_uid_123",
    rootMsgId: "7481920394857163000",
    parentMsgId: "7481920394857163000",
  });

  // meta.detail 缺失时安全返回空默认值
  assert.deepEqual(parseMultiMsgArk({ app: "com.tencent.multimsg" }), {
    title: "",
    preview: [],
    summary: "",
  });
});

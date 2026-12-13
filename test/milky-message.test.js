"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ntToMilky } = require("../src/milky/message");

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

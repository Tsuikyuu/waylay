"use strict";

const crypto = require("crypto");

// Milky 协议标识符与资源临时链接辅助模块

const tempUrlCache = new Map();
const MAX_TEMP_URLS = 5000;

// 富媒体下载令牌注册表：token -> { msgId, chatType, peerUid, elementId, filePath }
const mediaTokenMap = new Map();
const mediaKeyToToken = new Map();
const MAX_MEDIA_TOKENS = 5000;

// 合并转发寻址缓存：forwardId / msgId -> { chatType, peerUid, rootMsgId, parentMsgId }
const FORWARD_ID_PREFIX = "wf1.";
const FORWARD_CACHE_PREFIX = "wfc.";
const MAX_FORWARD_ID_LENGTH = 480;
const forwardRefCache = new Map();
const MAX_FORWARD_REFS = 5000;

// 将数字或十进制数字文本反序列化为整型数值
function toIdNum(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.trunc(val) : 0;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed);
        return typeof parsed === "number" && Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
      } catch {
        return 0;
      }
    }
  }
  return 0;
}

// 将数字或字符串标识符序列化为 NTQQ 内部使用的字符串键
function toIdKey(val) {
  if (typeof val === "string") return val;
  if (typeof val === "number" && Number.isFinite(val)) {
    return JSON.stringify(Math.trunc(val));
  }
  return "";
}

// 确保返回安全字符串
function ensureStr(val, fallback) {
  if (typeof val === "string") return val;
  if (typeof val === "number" && Number.isFinite(val)) {
    return JSON.stringify(val);
  }
  return typeof fallback === "string" ? fallback : "";
}

// 缓存 resource_id 到临时访问 URL 的映射，供 get_resource_temp_url 查询
function recordResourceUrl(resourceId, url) {
  if (!resourceId || !url) return;
  tempUrlCache.set(resourceId, url);
  if (tempUrlCache.size > MAX_TEMP_URLS) {
    const oldestKey = tempUrlCache.keys().next().value;
    tempUrlCache.delete(oldestKey);
  }
}

function getResourceUrl(resourceId) {
  if (typeof resourceId !== "string" || !resourceId) return "";
  return tempUrlCache.get(resourceId) || "";
}

// 注册 NTQQ 富媒体下载元数据并返回稳定随机令牌
function registerMediaDownload(meta) {
  const msgId = ensureStr(meta && meta.msgId, "");
  const elementId = ensureStr(meta && meta.elementId, "");
  const peerUid = ensureStr(meta && meta.peerUid, "");
  const chatType = toIdNum(meta && meta.chatType);
  const filePath = ensureStr(meta && meta.filePath, "");
  const originUrl = ensureStr(meta && meta.originUrl, "").trim();
  const isForwarded = Boolean(meta && meta.isForwarded);
  const fileSize = toIdNum(meta && meta.fileSize);
  if (!msgId || msgId === "0" || !elementId || elementId === "0" || !peerUid || peerUid === "0" || chatType <= 0) {
    return "";
  }

  const compositeKey = `${chatType}:${peerUid}:${msgId}:${elementId}`;
  const existing = mediaKeyToToken.get(compositeKey);
  if (existing && mediaTokenMap.has(existing)) {
    const prev = mediaTokenMap.get(existing);
    mediaTokenMap.set(existing, {
      ...prev,
      ...(filePath ? { filePath } : {}),
      ...(originUrl ? { originUrl } : {}),
      ...(fileSize > 0 ? { fileSize } : {}),
      isForwarded: Boolean(prev.isForwarded || isForwarded),
    });
    return existing;
  }

  const token = crypto.randomBytes(16).toString("hex");
  mediaTokenMap.set(token, {
    key: compositeKey,
    msgId,
    chatType,
    peerUid,
    elementId,
    filePath,
    originUrl,
    fileSize,
    isForwarded,
  });
  mediaKeyToToken.set(compositeKey, token);

  if (mediaTokenMap.size > MAX_MEDIA_TOKENS) {
    const oldestToken = mediaTokenMap.keys().next().value;
    const oldestEntry = mediaTokenMap.get(oldestToken);
    mediaTokenMap.delete(oldestToken);
    if (oldestEntry && oldestEntry.key) {
      mediaKeyToToken.delete(oldestEntry.key);
    }
  }
  return token;
}

function getMediaDownload(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) return null;
  return mediaTokenMap.get(token) || null;
}

function normalizeForwardTarget(meta) {
  if (!meta || typeof meta !== "object") return null;
  const chatType = toIdNum(meta.chatType);
  const peerUid = ensureStr(meta.peerUid, "").trim();
  const rootMsgId = ensureStr(meta.rootMsgId, "").trim();
  const parentMsgId = ensureStr(meta.parentMsgId, "").trim() || rootMsgId;
  if (
    chatType <= 0 ||
    !peerUid ||
    peerUid === "0" ||
    !rootMsgId ||
    rootMsgId === "0" ||
    !parentMsgId ||
    parentMsgId === "0"
  ) {
    return null;
  }
  return { chatType, peerUid, rootMsgId, parentMsgId };
}

function setForwardCacheEntry(key, target) {
  if (typeof key !== "string" || !key) return;
  if (forwardRefCache.has(key)) {
    forwardRefCache.delete(key);
  }
  forwardRefCache.set(key, target);
  while (forwardRefCache.size > MAX_FORWARD_REFS) {
    const oldestKey = forwardRefCache.keys().next().value;
    forwardRefCache.delete(oldestKey);
  }
}

// 登记合并转发寻址元数据，支持旧版裸 msgId 回退查询
function registerForwardRef(meta, aliasId) {
  const target = normalizeForwardTarget(meta);
  if (!target) return;
  setForwardCacheEntry(target.parentMsgId, target);
  if (target.parentMsgId === target.rootMsgId) {
    setForwardCacheEntry(target.rootMsgId, target);
  }
  if (typeof aliasId === "string" && aliasId.trim() !== "") {
    setForwardCacheEntry(aliasId.trim(), target);
  }
}

// 将 { chatType, peerUid, rootMsgId, parentMsgId } 编码为紧凑、无状态且 XML 属性安全的 forward_id
function encodeForwardId(meta) {
  const target = normalizeForwardTarget(meta);
  if (!target) return "";

  const tuple =
    target.parentMsgId === target.rootMsgId
      ? [target.chatType, target.peerUid, target.rootMsgId]
      : [target.chatType, target.peerUid, target.rootMsgId, target.parentMsgId];
  const encodedPayload = Buffer.from(JSON.stringify(tuple), "utf8").toString("base64url");
  let forwardId = FORWARD_ID_PREFIX + encodedPayload;

  if (forwardId.length > MAX_FORWARD_ID_LENGTH) {
    const digest = crypto.createHash("sha256").update(forwardId).digest("hex").slice(0, 32);
    forwardId = FORWARD_CACHE_PREFIX + digest;
  }

  registerForwardRef(target, forwardId);
  return forwardId;
}

// 无状态解码自包含 forward_id（不依赖内存缓存）；非自包含格式返回 null
function decodeForwardId(forwardId) {
  if (typeof forwardId !== "string") return null;
  const trimmed = forwardId.trim();
  if (!trimmed.startsWith(FORWARD_ID_PREFIX)) return null;

  const payload = trimmed.slice(FORWARD_ID_PREFIX.length);
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;

  try {
    const rawJson = Buffer.from(payload, "base64url").toString("utf8");
    const tuple = JSON.parse(rawJson);
    if (!Array.isArray(tuple) || (tuple.length !== 3 && tuple.length !== 4)) return null;
    if (typeof tuple[1] !== "string" || typeof tuple[2] !== "string") return null;
    if (tuple.length === 4 && typeof tuple[3] !== "string") return null;
    return normalizeForwardTarget({
      chatType: tuple[0],
      peerUid: tuple[1],
      rootMsgId: tuple[2],
      parentMsgId: tuple.length === 4 ? tuple[3] : tuple[2],
    });
  } catch {
    return null;
  }
}

// 解析 forward_id：优先无状态解码自包含令牌，其次回退内存缓存（兼容裸 msgId 或超长哈希令牌）
function resolveForwardId(forwardId) {
  if (typeof forwardId !== "string") return null;
  const trimmed = forwardId.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(FORWARD_ID_PREFIX)) {
    return decodeForwardId(trimmed);
  }

  const cached = forwardRefCache.get(trimmed);
  return cached ? { ...cached } : null;
}

function clearForwardRefCache() {
  forwardRefCache.clear();
}

module.exports = {
  FORWARD_ID_PREFIX,
  toIdNum,
  toIdKey,
  ensureStr,
  recordResourceUrl,
  getResourceUrl,
  registerMediaDownload,
  getMediaDownload,
  registerForwardRef,
  encodeForwardId,
  decodeForwardId,
  resolveForwardId,
  clearForwardRefCache,
};

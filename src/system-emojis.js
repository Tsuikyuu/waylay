"use strict";

const NOT_FOUND_CODE = 11000;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_PAUSE_MS = 400;
const DEFAULT_MIN_MAX_ID = 600;
const DEFAULT_HARD_MAX_ID = 2000;

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const intVal = Math.trunc(num);
  if (intVal < min) return min;
  if (intVal > max) return max;
  return intVal;
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function normalizeEmojiDefinition(raw) {
  const emojiId = String(raw.emojiId ?? "").trim();
  const describe = typeof raw.describe === "string" ? raw.describe.trim() : "";
  const entry = {
    emojiId,
    describe,
    qzoneCode: typeof raw.qzoneCode === "string" ? raw.qzoneCode : "",
    qcid: typeof raw.qcid === "number" ? raw.qcid : 0,
    emojiType: typeof raw.emojiType === "number" ? raw.emojiType : 0,
    aniStickerPackId: typeof raw.aniStickerPackId === "number" ? raw.aniStickerPackId : 0,
    aniStickerId: typeof raw.aniStickerId === "number" ? raw.aniStickerId : 0,
    associateWords: Array.isArray(raw.associateWords)
      ? raw.associateWords.filter((w) => typeof w === "string")
      : [],
    isHide: Boolean(raw.isHide),
    startTime: typeof raw.startTime === "string" ? raw.startTime : "0",
    endTime: typeof raw.endTime === "string" ? raw.endTime : "0",
    animationWidth: typeof raw.animationWidth === "number" ? raw.animationWidth : 0,
    animationHeigh: typeof raw.animationHeigh === "number" ? raw.animationHeigh : 0,
  };
  if (raw.downloadInfo && typeof raw.downloadInfo === "object") {
    entry.downloadInfo = {
      baseResDownloadUrl:
        typeof raw.downloadInfo.baseResDownloadUrl === "string"
          ? raw.downloadInfo.baseResDownloadUrl
          : "",
      advancedResDownloadUrl:
        typeof raw.downloadInfo.advancedResDownloadUrl === "string"
          ? raw.downloadInfo.advancedResDownloadUrl
          : "",
    };
  }
  return entry;
}

async function lookupSingleEmoji(service, emojiId) {
  try {
    const result = await service.downloadBaseEmojiById({
      emojiId: String(emojiId),
      groupName: "",
      panelCategory: 0,
      qzoneCode: "",
    });
    // 部分有效表情（如 148）返回非 0 的 result，但 rsp.emojiId 仍携带完整定义
    if (result && result.rsp && result.rsp.emojiId) {
      return { status: "ok", definition: normalizeEmojiDefinition(result.rsp) };
    }
    if (result && result.result === NOT_FOUND_CODE) {
      return { status: "notFound" };
    }
    return { status: "empty" };
  } catch (err) {
    return { status: "error", message: err && err.message ? err.message : String(err) };
  }
}

/**
 * 通过 NTQQ 内核 BaseEmojiService 批量扫描导出一手系统表情定义，
 * 内置并发请求合并与内存缓存，避免重复全量扫描触发频控。
 */
class SystemEmojiExporter {
  constructor(bridge) {
    this.bridge = bridge;
    this._cache = null;
    this._inflight = null;
  }

  clearCache() {
    this._cache = null;
  }

  _resolveService() {
    const session = this.bridge && this.bridge.session;
    if (!session || typeof session.getBaseEmojiService !== "function") {
      return null;
    }
    const uin = this.bridge && this.bridge.selfInfo && this.bridge.selfInfo.uin;
    if (!uin) {
      return null;
    }
    const service = session.getBaseEmojiService();
    if (!service || typeof service.downloadBaseEmojiById !== "function") {
      return null;
    }
    return service;
  }

  async exportSystemEmojis(options = {}) {
    const refresh = options.refresh === true || options.refresh === "1" || options.refresh === "true";
    if (!refresh && this._cache) {
      return this._cache;
    }
    if (this._inflight) {
      return await this._inflight;
    }

    const service = this._resolveService();
    if (!service) {
      const err = new Error("NTQQ 登录会话或 BaseEmojiService 尚未就绪");
      err.code = "SERVICE_UNAVAILABLE";
      throw err;
    }

    const batchSize = clampInt(options.batchSize ?? options.batch_size, DEFAULT_BATCH_SIZE, 1, 100);
    const pauseMs = clampInt(options.pauseMs ?? options.pause_ms, DEFAULT_PAUSE_MS, 0, 5000);
    const minMaxId = clampInt(options.minMaxId ?? options.min_max_id, DEFAULT_MIN_MAX_ID, 0, DEFAULT_HARD_MAX_ID);
    const hardMaxId = clampInt(options.hardMaxId ?? options.hard_max_id, DEFAULT_HARD_MAX_ID, minMaxId, 5000);

    this._inflight = (async () => {
      const emojis = {};
      let count = 0;

      for (let start = 0; start <= hardMaxId; start += batchSize) {
        const end = Math.min(start + batchSize, hardMaxId + 1);
        const ids = [];
        for (let id = start; id < end; id++) {
          ids.push(String(id));
        }

        const batchResults = await Promise.all(
          ids.map((id) => lookupSingleEmoji(service, id))
        );

        let foundInBatch = false;
        for (let i = 0; i < batchResults.length; i++) {
          const item = batchResults[i];
          if (item.status === "ok" && item.definition.emojiId && item.definition.describe) {
            emojis[item.definition.emojiId] = item.definition;
            count++;
            foundInBatch = true;
          }
        }

        if (start >= minMaxId && !foundInBatch) {
          break;
        }
        if (end <= hardMaxId) {
          await sleep(pauseMs);
        }
      }

      const qqVersion =
        (this.bridge && this.bridge.packageJSON && this.bridge.packageJSON.version) || "";
      const snapshot = {
        syncedAt: new Date().toISOString(),
        source: "waylay",
        qqVersion,
        count,
        emojis,
      };
      if (count > 0) {
        this._cache = snapshot;
      }
      return snapshot;
    })();

    try {
      return await this._inflight;
    } finally {
      this._inflight = null;
    }
  }
}

module.exports = {
  SystemEmojiExporter,
  lookupSingleEmoji,
  normalizeEmojiDefinition,
};

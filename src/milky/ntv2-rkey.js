"use strict";

const fs = require("fs");

const NTV2_DOWNLOAD_HOSTS = new Set(["multimedia.nt.qq.com.cn"]);
const CHUNK_BYTES = 4 * 1024 * 1024;
const OVERLAP_BYTES = 160;
const MAX_REGION_BYTES = 256 * 1024 * 1024;
const DEFAULT_SCAN_TTL_MS = 10 * 60 * 1000;

// 判断 URL 是否为 NTv2 富媒体下载链接（/download?appid=1406|1407&fileid=...）
function parseNtV2DownloadUrl(rawUrl, allowedHosts) {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  const hostSet = allowedHosts instanceof Set ? allowedHosts : NTV2_DOWNLOAD_HOSTS;
  try {
    const parsed = new URL(rawUrl);
    if (!hostSet.has(parsed.hostname) || parsed.pathname !== "/download") {
      return null;
    }
    const appid = parsed.searchParams.get("appid") || "";
    const fileid = parsed.searchParams.get("fileid") || "";
    if (!fileid) return null;
    return {
      url: parsed,
      appid,
      fileid,
      spec: parsed.searchParams.get("spec") || "0",
      rkey: parsed.searchParams.get("rkey") || "",
    };
  } catch {
    return null;
  }
}

// 解析 RKey 令牌首字节类型：0x08 0x01 (CAES...) 为群聊图片 (appid=1407)，0x08 0x02/0x03/0x04 为私聊/音视频等
function classifyRkeyToken(rkey) {
  if (typeof rkey !== "string" || rkey.length < 24 || rkey.length > 160) return 0;
  if (!/^[A-Za-z0-9_-]+$/.test(rkey)) return 0;
  try {
    const buf = Buffer.from(rkey, "base64url");
    if (buf.length < 20 || buf[0] !== 0x08) return -1;
    return buf[1];
  } catch {
    return 0;
  }
}

// 解析 Linux /proc/self/maps，筛选可安全扫描的进程私有匿名读写堆内存区段
function parseScannableHeapRegions(mapsText, maxRegionBytes = MAX_REGION_BYTES) {
  if (typeof mapsText !== "string" || !mapsText) return [];
  const regions = [];
  const lines = mapsText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;

    const perms = parts[1];
    // 仅扫描私有可读写内存（rw-p），跳过只读段、代码段与共享设备映射
    if (!perms.startsWith("rw") || perms.includes("s")) continue;

    const pathname = parts.length >= 6 ? parts.slice(5).join(" ") : "";
    if (pathname) {
      if (pathname.startsWith("/")) continue;
      if (pathname === "[stack]" || pathname === "[vvar]" || pathname === "[vdso]" || pathname === "[vsyscall]") {
        continue;
      }
    }

    const rangeParts = parts[0].split("-");
    if (rangeParts.length !== 2) continue;
    const start = Number.parseInt(rangeParts[0], 16);
    const end = Number.parseInt(rangeParts[1], 16);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) continue;
    if (end - start > maxRegionBytes) continue;

    regions.push({ start, size: end - start });
  }

  return regions;
}

// 从当前进程内存（或单测指定的 maps/mem 文件）提取 NTQQ rkey_mgr 已缓存的 &rkey=... 令牌
async function scanProcessMemoryForRkeys(options = {}) {
  const isCustomSource = Boolean(options.mapsPath && options.memPath);
  if (!isCustomSource && process.platform !== "linux") {
    return [];
  }

  const mapsPath = options.mapsPath || "/proc/self/maps";
  const memPath = options.memPath || "/proc/self/mem";
  let mapsText = "";
  try {
    mapsText = await fs.promises.readFile(mapsPath, "utf8");
  } catch {
    return [];
  }

  const regions = parseScannableHeapRegions(mapsText, options.maxRegionBytes || MAX_REGION_BYTES);
  if (regions.length === 0) return [];

  let fh = null;
  const discovered = new Set();
  const buf = Buffer.allocUnsafe(CHUNK_BYTES + OVERLAP_BYTES);

  try {
    fh = await fs.promises.open(memPath, "r");
    for (let r = 0; r < regions.length; r++) {
      const region = regions[r];
      let offset = 0;
      let carryLen = 0;

      while (offset < region.size) {
        const toRead = Math.min(CHUNK_BYTES, region.size - offset);
        let bytesRead = 0;
        try {
          const res = await fh.read(buf, carryLen, toRead, region.start + offset);
          bytesRead = res.bytesRead;
        } catch {
          break;
        }
        if (bytesRead <= 0) break;

        const totalLen = carryLen + bytesRead;
        const sliceStr = buf.subarray(0, totalLen).toString("latin1");
        if (sliceStr.includes("&rkey=")) {
          const re = /&rkey=([A-Za-z0-9_-]{24,140})/g;
          let m;
          while ((m = re.exec(sliceStr)) !== null) {
            const candidate = m[1];
            if (classifyRkeyToken(candidate) !== 0) {
              discovered.add(candidate);
            }
          }
        }

        const nextCarry = Math.min(OVERLAP_BYTES, totalLen);
        if (nextCarry > 0 && offset + bytesRead < region.size) {
          buf.copy(buf, 0, totalLen - nextCarry, totalLen);
        }
        carryLen = nextCarry;
        offset += bytesRead;
      }
    }
  } catch {
    // 忽略局部不可读页异常
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
  }

  return Array.from(discovered);
}

function buildNtV2UrlWithParams(rawUrl, { rkey, spec }) {
  const parsed = new URL(rawUrl);
  if (spec !== undefined && spec !== null && String(spec) !== "") {
    parsed.searchParams.set("spec", String(spec));
  }
  if (typeof rkey === "string" && rkey !== "") {
    parsed.searchParams.set("rkey", rkey);
  }
  return parsed.toString();
}

/**
 * 管理 NTQQ NTv2 富媒体下载所需的 rkey：
 *   - 自动从同进程 NTQQ 内核 rkey_mgr 内存（或可选自定义 rkeyScanner）提取活跃 rkey
 *   - 按 appid (1407=群聊图片, 1406=私聊图片) 记忆已验证成功的 rkey，后续请求零扫描直连
 *   - 遇到 HTTP 400/403 过期时自动淘汰旧 rkey、按需触发内核刷新并重扫重试
 */
class NtV2RkeyManager {
  constructor(options = {}) {
    this.scanner =
      typeof options.rkeyScanner === "function"
        ? options.rkeyScanner
        : () => scanProcessMemoryForRkeys(options);
    this.onRefreshNeeded = typeof options.onRefreshNeeded === "function" ? options.onRefreshNeeded : null;
    this.scanTtlMs = Number(options.scanTtlMs) > 0 ? Number(options.scanTtlMs) : DEFAULT_SCAN_TTL_MS;

    this._workingByAppId = new Map(); // appid -> rkey
    this._candidates = []; // string[]
    this._invalidRkeys = new Set(); // 已确认失效/非图片类型的 rkey（按 appid:rkey 记录）
    this._lastScanAt = 0;
    this._inflightScan = null;
  }

  recordWorkingRkey(appid, rkey) {
    if (appid && rkey) {
      this._workingByAppId.set(String(appid), rkey);
    }
  }

  markInvalidRkey(appid, rkey) {
    const keyApp = String(appid || "");
    if (!rkey) return;
    if (this._workingByAppId.get(keyApp) === rkey) {
      this._workingByAppId.delete(keyApp);
    }
    this._invalidRkeys.add(`${keyApp}:${rkey}`);
    if (this._invalidRkeys.size > 500) {
      const oldest = this._invalidRkeys.values().next().value;
      this._invalidRkeys.delete(oldest);
    }
  }

  async getCandidateRkeys(appid, { forceRefresh = false } = {}) {
    const keyApp = String(appid || "");
    const now = Date.now();
    const needsScan =
      forceRefresh ||
      this._candidates.length === 0 ||
      now - this._lastScanAt > this.scanTtlMs;

    if (needsScan) {
      await this._refreshCandidates(forceRefresh);
    }

    const ordered = [];
    const seen = new Set();
    const pushCandidate = (rk) => {
      if (!rk || seen.has(rk) || this._invalidRkeys.has(`${keyApp}:${rk}`)) return;
      seen.add(rk);
      ordered.push(rk);
    };

    // 1) 优先尝试该 appid 最近一次成功下载的 rkey（命中时仅需 1 次 HTTP 请求）
    const pinned = this._workingByAppId.get(keyApp);
    if (pinned) pushCandidate(pinned);

    // 2) 按令牌首字节类型优先匹配：1407(群聊) 优先 type=1 (CAES...)，1406(私聊) 优先 type!=1 (CAMS.../CAIS.../CAQS...)
    const preferred = [];
    const secondary = [];
    for (let i = 0; i < this._candidates.length; i++) {
      const rk = this._candidates[i];
      const kind = classifyRkeyToken(rk);
      if (keyApp === "1407") {
        if (kind === 1) preferred.push(rk);
        else secondary.push(rk);
      } else if (keyApp === "1406") {
        if (kind !== 1) preferred.push(rk);
        else secondary.push(rk);
      } else {
        preferred.push(rk);
      }
    }

    for (let i = 0; i < preferred.length; i++) pushCandidate(preferred[i]);
    for (let i = 0; i < secondary.length; i++) pushCandidate(secondary[i]);
    return ordered;
  }

  async _refreshCandidates(triggerKernel) {
    if (this._inflightScan) {
      return await this._inflightScan;
    }

    this._inflightScan = (async () => {
      if (triggerKernel && this.onRefreshNeeded) {
        try {
          await this.onRefreshNeeded();
        } catch {}
      }
      const list = await this.scanner();
      if (Array.isArray(list) && list.length > 0) {
        this._candidates = list;
        this._lastScanAt = Date.now();
      }
      return this._candidates;
    })();

    try {
      return await this._inflightScan;
    } finally {
      this._inflightScan = null;
    }
  }
}

module.exports = {
  NtV2RkeyManager,
  parseNtV2DownloadUrl,
  buildNtV2UrlWithParams,
  classifyRkeyToken,
  parseScannableHeapRegions,
  scanProcessMemoryForRkeys,
};

"use strict";

// 内存环形日志收集器：拦截控制台输出、隔离底层调试缓冲，并支持结构化详情与实时流式分发

const MAX_LOG_ENTRIES = 600;
const MAX_DEBUG_ENTRIES = 300;
const logBuffer = [];
const debugBuffer = [];
const subscribers = new Set();
let nextLogId = 1;
let installed = false;
let origStdoutLog = console.log.bind(console);
let origStdoutDebug = console.debug ? console.debug.bind(console) : console.log.bind(console);
let origStdoutWarn = console.warn.bind(console);
let origStdoutError = console.error.bind(console);

// 是否向进程标准输出打印 debug 级别日志（默认关闭，避免刷屏）
function isDebugStdoutEnabled() {
  const lvl = (process.env.LOG_LEVEL || "").toLowerCase();
  const dbgEv = (process.env.DEBUG_EVENTS || "").toLowerCase();
  return lvl === "debug" || dbgEv === "1" || dbgEv === "true";
}

// 将单个日志参数序列化为可读文本
function serializeArg(arg) {
  if (typeof arg === "string") return arg;
  if (arg === undefined) return "undefined";
  if (arg === null) return "null";
  if (arg instanceof Error) {
    return arg.stack || arg.message || "Error";
  }
  try {
    const json = JSON.stringify(arg);
    if (typeof json === "string") return json;
    return "[Unserializable]";
  } catch {
    return "[Circular]";
  }
}

// 从日志首段提取方括号模块标签，如 [bridge] -> bridge
function extractTag(text) {
  const match = text.match(/^\[([a-zA-Z0-9_-]+)\]\s*/);
  if (match) {
    return {
      tag: match[1].toLowerCase(),
      body: text.slice(match[0].length),
    };
  }
  return {
    tag: "app",
    body: text,
  };
}

// 写入单条日志到对应环形缓冲区并通知所有订阅者
function pushEntry({ level, tag, text, detail, raw }) {
  const normalizedLevel = level === "debug" || level === "warn" || level === "error" ? level : "info";
  const safeTag = typeof tag === "string" && tag.trim() !== "" ? tag.trim().toLowerCase() : "app";
  const safeText = typeof text === "string" ? text : serializeArg(text);
  const safeDetail = typeof detail === "string" && detail.length > 0 ? detail : undefined;

  const entry = {
    id: nextLogId++,
    ts: Date.now(),
    level: normalizedLevel,
    tag: safeTag,
    text: safeText,
    raw: typeof raw === "string" ? raw : `[${safeTag}] ${safeText}`,
  };
  if (safeDetail !== undefined) {
    entry.detail = safeDetail;
  }

  if (normalizedLevel === "debug") {
    debugBuffer.push(entry);
    if (debugBuffer.length > MAX_DEBUG_ENTRIES) {
      debugBuffer.shift();
    }
  } else {
    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_ENTRIES) {
      logBuffer.shift();
    }
  }

  for (const fn of subscribers) {
    try {
      fn(entry);
    } catch {
      subscribers.delete(fn);
    }
  }
  return entry;
}

function appendEntry(level, args) {
  const parts = [];
  for (let i = 0; i < args.length; i++) {
    parts.push(serializeArg(args[i]));
  }
  const rawText = parts.join(" ");
  const parsed = extractTag(rawText);
  return pushEntry({
    level,
    tag: parsed.tag,
    text: parsed.body,
    raw: rawText,
  });
}

// 记录结构化人类可读日志（向标准输出打印单行摘要，可选 JSON 详情仅保留在内存中供 WebUI 展开查看）
function logStructured(level, tag, text, detail) {
  const normalizedLevel = level === "debug" || level === "warn" || level === "error" ? level : "info";
  const line = `[${tag}] ${text}`;
  if (normalizedLevel === "debug") {
    if (isDebugStdoutEnabled()) {
      origStdoutDebug(line);
    }
  } else if (normalizedLevel === "warn") {
    origStdoutWarn(line);
  } else if (normalizedLevel === "error") {
    origStdoutError(line);
  } else {
    origStdoutLog(line);
  }
  return pushEntry({
    level: normalizedLevel,
    tag,
    text,
    detail,
    raw: line,
  });
}

function logDebug(tag, text, detail) {
  return logStructured("debug", tag, text, detail);
}

// 安装全局控制台拦截器
function installLogger() {
  if (installed) return;
  installed = true;

  origStdoutLog = console.log.bind(console);
  const origInfo = console.info.bind(console);
  origStdoutWarn = console.warn.bind(console);
  origStdoutError = console.error.bind(console);
  origStdoutDebug = console.debug ? console.debug.bind(console) : origStdoutLog;

  console.log = (...args) => {
    origStdoutLog(...args);
    appendEntry("info", args);
  };

  console.info = (...args) => {
    origInfo(...args);
    appendEntry("info", args);
  };

  console.warn = (...args) => {
    origStdoutWarn(...args);
    appendEntry("warn", args);
  };

  console.error = (...args) => {
    origStdoutError(...args);
    appendEntry("error", args);
  };

  console.debug = (...args) => {
    if (isDebugStdoutEnabled()) {
      origStdoutDebug(...args);
    }
    appendEntry("debug", args);
  };
}

// 读取缓冲日志：默认仅返回人类可读的 info/warn/error；传入 { includeDebug: true } 时按时间序合并底层 debug 日志
function getLogs(options) {
  const includeDebug = options && options.includeDebug === true;
  if (!includeDebug || debugBuffer.length === 0) {
    return logBuffer.slice();
  }
  const merged = logBuffer.concat(debugBuffer);
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

function getDebugLogCount() {
  return debugBuffer.length;
}

function clearLogs() {
  logBuffer.length = 0;
  debugBuffer.length = 0;
}

function subscribeLogs(listener) {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

module.exports = {
  installLogger,
  logStructured,
  logDebug,
  getLogs,
  getDebugLogCount,
  clearLogs,
  subscribeLogs,
};

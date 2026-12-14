"use strict";

// 人类可读日志格式化工具：将 Milky 事件、API 调用与底层 NTQQ 内核回调转换为简洁摘要与可选详情

const MAX_TEXT_PREVIEW = 120;
const MAX_DETAIL_CHARS = 4000;

// 折叠空白并截断过长文本
function clipText(str, maxLen = MAX_TEXT_PREVIEW) {
  if (typeof str !== "string") return "";
  const normalized = str.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen) + "…";
}

// 格式化字节大小为人类可读单位
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// 安全序列化 JSON 详情并限制最大长度
function safeJsonDetail(value, maxLen = MAX_DETAIL_CHARS) {
  if (value === undefined) return "";
  try {
    const str = JSON.stringify(value, (_k, v) => {
      if (v instanceof Map) {
        const obj = {};
        for (const [mk, mv] of v) obj[mk] = mv;
        return obj;
      }
      if (typeof v === "bigint") return v.toString();
      return v;
    });
    if (typeof str !== "string") return "";
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen) + `… (已截断，总长 ${str.length} 字符)`;
  } catch {
    return "[Unserializable]";
  }
}

// 格式化名称与编号，如 "测试群(721800134)" 或 "721800134"
function formatNamedId(name, id, prefix = "") {
  const idStr = id !== undefined && id !== null && String(id) !== "" && String(id) !== "0"
    ? String(id)
    : "";
  const nameStr = typeof name === "string" ? name.trim() : "";
  if (nameStr && idStr && nameStr !== idStr) {
    return `${nameStr}(${idStr})`;
  }
  if (nameStr) return nameStr;
  if (idStr) return prefix ? `${prefix} ${idStr}` : idStr;
  return prefix ? `${prefix} 未知` : "未知";
}

// 将 Milky 消息段数组（入站或出站）汇总为单行人类可读文本
function formatSegmentsSummary(segments, maxLen = MAX_TEXT_PREVIEW) {
  if (!Array.isArray(segments) || segments.length === 0) return "[空消息]";
  const parts = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || typeof seg !== "object") continue;
    const d = seg.data || {};
    switch (seg.type) {
      case "text": {
        const t = typeof d.text === "string" ? d.text.replace(/\s+/g, " ") : "";
        if (t) parts.push(t);
        break;
      }
      case "mention":
        parts.push(`@${d.user_id || ""}`);
        break;
      case "mention_all":
        parts.push("@全体成员");
        break;
      case "reply":
        parts.push(d.message_seq ? `[回复 #${d.message_seq}]` : "[回复]");
        break;
      case "image":
        if (d.sub_type === "sticker") {
          parts.push(d.summary && d.summary !== "[图片]" ? d.summary : "[表情]");
        } else {
          parts.push(d.summary || "[图片]");
        }
        break;
      case "face":
        parts.push(d.face_id !== undefined ? `[QQ表情#${d.face_id}]` : "[QQ表情]");
        break;
      case "market_face":
        parts.push(d.summary || "[商城表情]");
        break;
      case "record":
        parts.push(d.duration ? `[语音 ${d.duration}s]` : "[语音]");
        break;
      case "video":
        parts.push(d.duration ? `[视频 ${d.duration}s]` : "[视频]");
        break;
      case "file": {
        const sizeStr = formatBytes(d.file_size);
        const fname = d.file_name || "文件";
        parts.push(sizeStr ? `[文件: ${fname} (${sizeStr})]` : `[文件: ${fname}]`);
        break;
      }
      case "forward": {
        const title = typeof d.title === "string" ? d.title.replace(/\s+/g, " ").trim() : "";
        const summary = typeof d.summary === "string" ? d.summary.replace(/\s+/g, " ").trim() : "";
        if (title && summary) {
          parts.push(`[合并转发: ${title} (${summary})]`);
        } else if (title) {
          parts.push(`[合并转发: ${title}]`);
        } else if (summary) {
          parts.push(`[合并转发 (${summary})]`);
        } else {
          parts.push("[合并转发]");
        }
        break;
      }
      case "light_app":
        parts.push(d.app_name ? `[卡片: ${d.app_name}]` : "[卡片消息]");
        break;
      case "xml":
        parts.push("[富文本]");
        break;
      default:
        parts.push(`[${seg.type || "未知段"}]`);
        break;
    }
  }

  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  return clipText(joined || "[空消息]", maxLen);
}

// 格式化 Milky 入站事件日志（返回 { tag, text, detail }）
function formatMilkyEventLog(event) {
  if (!event || typeof event !== "object") {
    return { tag: "milky", text: "收到未知事件", detail: "" };
  }

  const type = event.event_type || "unknown";
  const d = event.data || {};
  const detail = safeJsonDetail(event);

  switch (type) {
    case "message_receive": {
      const content = formatSegmentsSummary(d.segments);
      const seqPart = d.message_seq ? ` (#${d.message_seq})` : "";
      if (d.message_scene === "group") {
        const groupLabel = formatNamedId(d.group && d.group.group_name, d.peer_id, "群");
        const senderName = d.group_member && (d.group_member.card || d.group_member.nickname);
        const senderLabel = formatNamedId(senderName, d.sender_id, "用户");
        return {
          tag: "msg",
          text: `收到群聊 · ${groupLabel} · ${senderLabel}: ${content}${seqPart}`,
          detail,
        };
      }
      if (d.message_scene === "friend") {
        const friendName = d.friend && (d.friend.remark || d.friend.nickname);
        const friendLabel = formatNamedId(friendName, d.sender_id || d.peer_id, "好友");
        return {
          tag: "msg",
          text: `收到私聊 · ${friendLabel}: ${content}${seqPart}`,
          detail,
        };
      }
      const peerLabel = formatNamedId("", d.sender_id || d.peer_id, "临时会话");
      return {
        tag: "msg",
        text: `收到消息 · ${peerLabel}: ${content}${seqPart}`,
        detail,
      };
    }

    case "message_recall": {
      const sceneLabel = d.message_scene === "group" ? `群 ${d.peer_id || "?"}` : `私聊 ${d.peer_id || "?"}`;
      const opPart = d.operator_id ? ` · 操作人 ${d.operator_id}` : "";
      const seqPart = d.message_seq ? ` (#${d.message_seq})` : "";
      return {
        tag: "msg",
        text: `消息撤回 · ${sceneLabel}${opPart}${seqPart}`,
        detail,
      };
    }

    case "group_nudge":
      return {
        tag: "msg",
        text: `群戳一戳 · 群 ${d.group_id || "?"} · ${d.sender_id || "?"} ${d.display_action || "戳了戳"} ${d.receiver_id || "?"}`,
        detail,
      };

    case "friend_nudge": {
      const who = d.is_self_send
        ? `我 ${d.display_action || "戳了戳"} ${d.user_id || "?"}`
        : `${d.user_id || "?"} ${d.display_action || "戳了戳"} 我`;
      return {
        tag: "msg",
        text: `好友戳一戳 · ${who}`,
        detail,
      };
    }

    case "group_member_increase":
      return {
        tag: "milky",
        text: `群成员加入 · 群 ${d.group_id || "?"} · 用户 ${d.user_id || "?"}${d.operator_id ? ` (操作人 ${d.operator_id})` : ""}`,
        detail,
      };

    case "group_member_decrease":
      return {
        tag: "milky",
        text: `群成员离开 · 群 ${d.group_id || "?"} · 用户 ${d.user_id || "?"}${d.operator_id ? ` (操作人 ${d.operator_id})` : ""}`,
        detail,
      };

    case "group_mute": {
      const dur = Number(d.duration) || 0;
      const actionText = dur > 0 ? `禁言 ${dur} 秒` : "解除禁言";
      return {
        tag: "milky",
        text: `群禁言变更 · 群 ${d.group_id || "?"} · 用户 ${d.user_id || "?"} · ${actionText}`,
        detail,
      };
    }

    case "group_admin_change":
      return {
        tag: "milky",
        text: `群管理变更 · 群 ${d.group_id || "?"} · 用户 ${d.user_id || "?"} · ${d.is_set ? "设为管理员" : "取消管理员"}`,
        detail,
      };

    case "group_file_upload": {
      const sizeStr = formatBytes(d.file_size);
      return {
        tag: "milky",
        text: `群文件上传 · 群 ${d.group_id || "?"} · 用户 ${d.user_id || "?"} · ${d.file_name || "未命名"}${sizeStr ? ` (${sizeStr})` : ""}`,
        detail,
      };
    }

    case "friend_file_upload": {
      const sizeStr = formatBytes(d.file_size);
      return {
        tag: "milky",
        text: `私聊文件 · 用户 ${d.user_id || "?"} · ${d.file_name || "未命名"}${sizeStr ? ` (${sizeStr})` : ""}`,
        detail,
      };
    }

    case "group_join_request":
      return {
        tag: "milky",
        text: `加群申请 · 群 ${d.group_id || "?"} · 申请人 ${d.initiator_id || "?"}${d.comment ? ` · 附言: ${clipText(d.comment, 50)}` : ""}`,
        detail,
      };

    case "group_invited_join_request":
      return {
        tag: "milky",
        text: `邀群请求 · 群 ${d.group_id || "?"} · 邀请人 ${d.initiator_id || "?"} -> ${d.target_user_id || "?"}`,
        detail,
      };

    case "friend_request":
      return {
        tag: "milky",
        text: `好友申请 · 用户 ${d.initiator_id || "?"}${d.comment ? ` · 附言: ${clipText(d.comment, 50)}` : ""}`,
        detail,
      };

    default:
      return {
        tag: "milky",
        text: `事件推送 · ${type}`,
        detail,
      };
  }
}

// 解析群名称 / 好友名称（如果事件转换器已有缓存）
function resolveGroupLabel(groupId, translator) {
  if (translator && typeof translator.buildGroupEntity === "function" && groupId) {
    try {
      const g = translator.buildGroupEntity(groupId);
      return formatNamedId(g && g.group_name, groupId, "群");
    } catch {}
  }
  return formatNamedId("", groupId, "群");
}

function resolveFriendLabel(userId, translator) {
  if (translator && typeof translator.buildFriendEntity === "function" && userId) {
    try {
      const f = translator.buildFriendEntity(userId);
      return formatNamedId(f && (f.remark || f.nickname), userId, "好友");
    } catch {}
  }
  return formatNamedId("", userId, "好友");
}

// 格式化 Milky API 调用日志（返回 { tag, text, detail }）
function formatMilkyApiLog({ action, params = {}, result, error, durationMs, source, translator }) {
  const prefix = source === "console-debug" ? "[调试] " : "";
  const timePart = typeof durationMs === "number" ? ` · ${durationMs}ms` : "";
  const detailObj = error
    ? { action, source: source || "api", params, error: String(error) }
    : { action, source: source || "api", params, result };
  const detail = safeJsonDetail(detailObj);

  if (error) {
    const targetHint = params.group_id
      ? ` · ${resolveGroupLabel(params.group_id, translator)}`
      : (params.user_id ? ` · 用户 ${params.user_id}` : "");
    return {
      tag: "milky",
      text: `${prefix}API 失败 · ${action}${targetHint} · ${error}${timePart}`,
      detail,
    };
  }

  switch (action) {
    case "send_group_message": {
      const groupLabel = resolveGroupLabel(params.group_id, translator);
      const summary = formatSegmentsSummary(params.message);
      const seqPart = result && result.message_seq ? ` (#${result.message_seq})` : "";
      return {
        tag: "msg",
        text: `${prefix}发送群聊 · ${groupLabel}: ${summary}${seqPart}${timePart}`,
        detail,
      };
    }

    case "send_private_message": {
      const friendLabel = resolveFriendLabel(params.user_id, translator);
      const summary = formatSegmentsSummary(params.message);
      const seqPart = result && result.message_seq ? ` (#${result.message_seq})` : "";
      return {
        tag: "msg",
        text: `${prefix}发送私聊 · ${friendLabel}: ${summary}${seqPart}${timePart}`,
        detail,
      };
    }

    case "recall_group_message":
      return {
        tag: "msg",
        text: `${prefix}撤回群消息 · ${resolveGroupLabel(params.group_id, translator)} · #${params.message_seq || "?"}${timePart}`,
        detail,
      };

    case "recall_private_message":
      return {
        tag: "msg",
        text: `${prefix}撤回私聊消息 · ${resolveFriendLabel(params.user_id, translator)} · #${params.message_seq || "?"}${timePart}`,
        detail,
      };

    case "get_message": {
      const segs = result && result.message && result.message.segments;
      const preview = Array.isArray(segs) ? ` -> ${formatSegmentsSummary(segs, 60)}` : "";
      return {
        tag: "milky",
        text: `${prefix}查询消息 · #${params.message_seq || "?"}${preview}${timePart}`,
        detail,
      };
    }

    case "get_forwarded_messages": {
      const fid = clipText(String(params.forward_id || "?"), 48);
      const count = Array.isArray(result && result.messages) ? result.messages.length : 0;
      return {
        tag: "milky",
        text: `${prefix}查询合并转发 · ${fid} -> 返回 ${count} 条${timePart}`,
        detail,
      };
    }

    case "get_history_messages": {
      const sceneLabel = params.message_scene === "group"
        ? resolveGroupLabel(params.peer_id, translator)
        : (params.message_scene === "friend" ? resolveFriendLabel(params.peer_id, translator) : `${params.message_scene || ""}:${params.peer_id || ""}`);
      const count = Array.isArray(result && result.messages) ? result.messages.length : 0;
      return {
        tag: "milky",
        text: `${prefix}查询历史消息 · ${sceneLabel} -> 返回 ${count} 条${timePart}`,
        detail,
      };
    }

    case "get_group_list": {
      const count = Array.isArray(result && result.groups) ? result.groups.length : 0;
      return {
        tag: "milky",
        text: `${prefix}获取群列表 -> ${count} 个群${timePart}`,
        detail,
      };
    }

    case "get_friend_list": {
      const count = Array.isArray(result && result.friends) ? result.friends.length : 0;
      return {
        tag: "milky",
        text: `${prefix}获取好友列表 -> ${count} 位好友${timePart}`,
        detail,
      };
    }

    case "get_group_member_list": {
      const count = Array.isArray(result && result.members) ? result.members.length : 0;
      return {
        tag: "milky",
        text: `${prefix}获取群成员 · ${resolveGroupLabel(params.group_id, translator)} -> ${count} 人${timePart}`,
        detail,
      };
    }

    case "get_login_info": {
      const who = result ? formatNamedId(result.nickname, result.uin) : "";
      return {
        tag: "milky",
        text: `${prefix}获取登录信息${who ? ` -> ${who}` : ""}${timePart}`,
        detail,
      };
    }

    case "send_group_nudge":
      return {
        tag: "msg",
        text: `${prefix}发送群戳一戳 · ${resolveGroupLabel(params.group_id, translator)} -> 用户 ${params.user_id || "?"}${timePart}`,
        detail,
      };

    case "send_friend_nudge":
      return {
        tag: "msg",
        text: `${prefix}发送好友戳一戳 -> ${resolveFriendLabel(params.user_id, translator)}${timePart}`,
        detail,
      };

    case "set_group_member_mute": {
      const dur = Number(params.duration) || 0;
      return {
        tag: "milky",
        text: `${prefix}设置群禁言 · ${resolveGroupLabel(params.group_id, translator)} · 用户 ${params.user_id || "?"} (${dur > 0 ? `${dur}秒` : "解除"})${timePart}`,
        detail,
      };
    }

    case "kick_group_member":
      return {
        tag: "milky",
        text: `${prefix}移出群成员 · ${resolveGroupLabel(params.group_id, translator)} · 用户 ${params.user_id || "?"}${timePart}`,
        detail,
      };

    default: {
      const keyParts = [];
      if (params.group_id) keyParts.push(`群 ${params.group_id}`);
      if (params.user_id) keyParts.push(`用户 ${params.user_id}`);
      if (params.peer_id && !params.group_id && !params.user_id) keyParts.push(`会话 ${params.peer_id}`);
      if (params.message_seq) keyParts.push(`#${params.message_seq}`);
      const hint = keyParts.length > 0 ? ` · ${keyParts.join(" / ")}` : "";
      return {
        tag: "milky",
        text: `${prefix}API ${action}${hint}${timePart}`,
        detail,
      };
    }
  }
}

// 格式化底层 NTQQ 内核回调为紧凑的调试摘要 + 完整载荷详情
function formatKernelEventDebug(listenerName, eventName, data) {
  const shortListener = String(listenerName || "kernel").replace(/^nodeIKernel/, "").replace(/Listener$/, "");
  const header = `${shortListener}/${eventName}`;
  const detail = safeJsonDetail(data);

  if (data === undefined || data === null) {
    return { text: header, detail: "" };
  }

  if (eventName === "onRecvMsg" || eventName === "onRecvActiveMsg" || eventName === "onMsgInfoListUpdate") {
    const list = Array.isArray(data) ? data : (Array.isArray(data.msgList) ? data.msgList : [data]);
    const first = list[0];
    if (first && typeof first === "object") {
      const chatLabel = first.chatType === 2 ? "群" : (first.chatType === 1 ? "私聊" : `type=${first.chatType}`);
      const peer = first.peerUin || first.peerUid || "?";
      return {
        text: `${header} · ${list.length} 条消息 (${chatLabel} ${peer})`,
        detail,
      };
    }
  }

  if (eventName === "onAddSendMsg") {
    const msg = Array.isArray(data) ? data[0] : data;
    if (msg && typeof msg === "object") {
      const chatLabel = msg.chatType === 2 ? "群" : (msg.chatType === 1 ? "私聊" : `type=${msg.chatType}`);
      return {
        text: `${header} · ${chatLabel} ${msg.peerUin || msg.peerUid || "?"} (msgSeq=${msg.msgSeq || 0})`,
        detail,
      };
    }
  }

  if (eventName === "onRecentContactListChangedVer2" || eventName === "onRecentContactNotification") {
    const count = Array.isArray(data) ? data.length : 1;
    return {
      text: `${header} · 最近会话变更 (${count} 项)`,
      detail,
    };
  }

  if (eventName === "onContactUnreadCntUpdate") {
    return { text: `${header} · 未读计数更新`, detail };
  }

  if (eventName === "onMsgBoxChanged") {
    return { text: `${header} · 消息盒状态变更`, detail };
  }

  if (eventName === "onGroupFileInfoAdd") {
    const fname = data.fileInfo && data.fileInfo.fileName ? ` ${data.fileInfo.fileName}` : "";
    return {
      text: `${header} · 群 ${data.peerId || "?"}${fname}`,
      detail,
    };
  }

  if (typeof data === "object" && Object.keys(data).length === 0) {
    return { text: header, detail: "{}" };
  }

  return {
    text: `${header} · ${clipText(detail, 90)}`,
    detail,
  };
}

module.exports = {
  clipText,
  formatBytes,
  safeJsonDetail,
  formatSegmentsSummary,
  formatMilkyEventLog,
  formatMilkyApiLog,
  formatKernelEventDebug,
};

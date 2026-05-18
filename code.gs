// ============================
// 設定
// ============================
const CONFIG = {
  SPREADSHEET_ID: xxxxxxxxxxxxx,

  SHEET_SETTINGS: "Settings",
  SHEET_SECTION_MAP: "SectionMap",
  SHEET_ACTIVITIES: "Activities",
  SHEET_REMINDERS: "Reminders",

  // 通知時刻：朝9時固定（JST）
  NOTIFY_HOUR: 9,
  NOTIFY_MINUTE: 0,

  // リマインド日数ルール
  PRE_MAIN_DAYS: -3,        // 3日前：セク長へ事業登録
  PRE_ESCALATE_DAYS: -1,    // 1日前：事業部長へ（未完なら）
  POST_MAIN_DAYS: +1,       // 翌日：セク長へ事後報告
  POST_ESCALATE7_DAYS: +7,  // 7日後：事業部長へ（未完なら）
  POST_ESCALATE10_DAYS: +10,// 10日後：事業部長へ（未完なら）

  // LINE
  LINE_CHANNEL_ACCESS_TOKEN: "xxxxxxxxxxx",

  // 通知に入れるリンク（IVUSA HP）
  LINK_URL: "https://www.ivusa.com/"
};
// データ開始行（1:ヘッダ / 2:説明 / 3〜:データ）
const DATA_START_ROW = 3;

// ============================
// Webhook入口
// ============================
function doPost(e) {
  try {
    const payload = JSON.parse(e.postData.contents);
    const events = payload.events || [];

    for (const ev of events) {
      if (ev.type !== "message") continue;
      if (!ev.message || ev.message.type !== "text") continue;

      const userId = ev.source?.userId;
      const text = (ev.message.text || "").trim();
      const replyToken = ev.replyToken;
      if (!userId || !text || !replyToken) continue;

      const res = handleText_(userId, text);
      replyMessage_(replyToken, res);
    }

    return ContentService.createTextOutput("OK");
  } catch (err) {
    console.error(err);
    return ContentService.createTextOutput("ERR");
  }
}

// ============================
// コマンド処理
// ============================
const ACT_FORMAT_ERR = [
  "フォーマットが違います。",
  "例：",
  "act 2026-03-11 大正川 放課後子ども",
  "act 2026-03-28 里山 定例活動",
  "act 2026-03-21 クラブ会 3月クラブ会",
  "",
  "※セクション名は固定：大正川 / コウノトリ / 里山 / 類塾 / クラブ会"
].join("\n");

function handleText_(fromUserId, text) {
  
  if (/^myid$/i.test(text)) {
    return [
      "あなたのuserIdは：",
      fromUserId,
      "です。",
    ].join("\n");
  }

  // --------------------------
  // 完了（ID付きのみ）
  // --------------------------
  let m = text.match(/^登録済\s*([A-Za-z0-9]{4})$/);
  if (m) {
    const suffix = m[1].toUpperCase();
    const ok = markDoneByReminderSuffix_(fromUserId, "pre_main", suffix);
    return ok
      ? `OK！事業登録を完了にしました ✅（ID:${suffix}）`
      : [
          `ID「${suffix}」が見つかりません。`,
          "通知に記載の4桁IDで",
          "登録済 XXXX",
          "の形式で送ってください。"
        ].join("\n");
  }

  m = text.match(/^報告済\s*([A-Za-z0-9]{4})$/);
  if (m) {
    const suffix = m[1].toUpperCase();
    const ok = markDoneByReminderSuffix_(fromUserId, "post_main", suffix);
    return ok
      ? `OK！事後報告を完了にしました ✅（ID:${suffix}）`
      : [
          `ID「${suffix}」が見つかりません。`,
          "通知に記載の4桁IDで",
          "報告済 XXXX",
          "の形式で送ってください。"
        ].join("\n");
  }

  // フォーマット違い（登録済/報告済 を含むがIDがない等）
  if (text.startsWith("登録済") || text.startsWith("報告済")) {
    return [
      "フォーマットが違います。",
      "",
      "通知に記載の4桁IDをつけて、",
      "登録済 XXXX",
      "または",
      "報告済 XXXX",
      "の形式で送ってください。"
    ].join("\n");
  }

  // list（自分宛の未取消リマインド表示）
  if (/^list$/i.test(text)) {
    return listMyReminders_(fromUserId);
  }

  // --------------------------
  // act（登録権限：Settings.registrarUserId のみ）
  // --------------------------
  if (/^act\b/i.test(text)) {
    const registrarIds = getRegistrarIds_();
    if (!registrarIds.includes(fromUserId)) {
      return "このBotでの活動登録はアドセク長（権限者）のみ実行できます。";
    }

    const args = text.replace(/^act\b/i, "").trim();
    const parsed = parseAct_(args);
    if (!parsed.ok) {
      return ACT_FORMAT_ERR;
    }

    const map = getSectionMapping_(parsed.sectionName);
    if (!map) {
      return ACT_FORMAT_ERR;
    }

    // 活動作成
    const activityId = createActivity_({
      date: parsed.date,
      sectionName: parsed.sectionName,
      title: parsed.title,
      leaderUserId: map.leaderUserId,
      bizHeadUserId: map.bizHeadUserId
    });

    // リマインド生成（最大5本）
    const preMainAt = morning_(addDays_(parsed.date, CONFIG.PRE_MAIN_DAYS));
    const preEscAt  = morning_(addDays_(parsed.date, CONFIG.PRE_ESCALATE_DAYS));
    const postMainAt = morning_(addDays_(parsed.date, CONFIG.POST_MAIN_DAYS));
    const postEsc7At = morning_(addDays_(parsed.date, CONFIG.POST_ESCALATE7_DAYS));
    const postEsc10At = morning_(addDays_(parsed.date, CONFIG.POST_ESCALATE10_DAYS));

    // セク長宛（ID付き完了を促す）
    createReminder_(activityId, map.leaderUserId, "pre_main", preMainAt, buildPreMainMsg_(parsed));
    createReminder_(activityId, map.leaderUserId, "post_main", postMainAt, buildPostMainMsg_(parsed));

    // 事業部長宛（未完了なら送る：送信時に判定）
    createReminder_(activityId, map.bizHeadUserId, "pre_escalate", preEscAt, buildPreEscMsg_(parsed));
    createReminder_(activityId, map.bizHeadUserId, "post_escalate7", postEsc7At, buildPostEscMsg_(parsed, 7));
    createReminder_(activityId, map.bizHeadUserId, "post_escalate10", postEsc10At, buildPostEscMsg_(parsed, 10));

    return [
      "登録しました！✅",
      `日付：${fmtDate_(parsed.date)} / セクション：${parsed.sectionName}`,
      `活動名：${parsed.title}`,
      "",
      "通知（朝9:00固定）",
      "・3日前：セク長へ「事業登録」",
      "・未完なら1日前：担当の事業部長へ",
      "・翌日：セク長へ「事後報告」",
      "・未完なら7日後/10日後：担当の事業部長へ",
    ].join("\n");
  }

  // その他
  return [
  "📌 このBotでできること",
  "",
  "【活動登録】（権限者のみ）",
  "act YYYY-MM-DD セクション名 活動名",
  "",
  "【未完了リマインド確認】",
  "list",
  "※自分担当の未完了リスト表示",
  "",
  "【完了報告】(セク長のみ)",
  "登録済 XXXX",
  "報告済 XXXX"
].join("\n");

}

// ============================
// 定期実行（トリガーで 5分おき推奨）
// ============================
function tickSendReminders() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;

  try {
    const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
    const shR = ss.getSheetByName(CONFIG.SHEET_REMINDERS);
    const shA = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);

    const rVals = shR.getDataRange().getValues();
    if (rVals.length <= 1) return;

    const rIdx = indexMap_(rVals[0]);
    const now = new Date();

    // Activitiesを辞書化（activityId -> {preDone, postDone}）
    const aVals = shA.getDataRange().getValues();
    if (aVals.length <= 1) return;
    const aIdx = indexMap_(aVals[0]);

    const actMap = {};
    for (let i = DATA_START_ROW - 1; i < aVals.length; i++) {
      const row = aVals[i];
      const id = row[aIdx.activityId];
      if (!id) continue;
      actMap[id] = {
        preDone: String(row[aIdx.preDone]).toUpperCase() === "TRUE",
        postDone: String(row[aIdx.postDone]).toUpperCase() === "TRUE"
      };
    }

    for (let r = DATA_START_ROW - 1; r < rVals.length; r++) {
      const row = rVals[r];
      const status = row[rIdx.status];
      if (status !== "pending") continue;

      const remindAt = row[rIdx.remindAt];
      if (!(remindAt instanceof Date)) continue;
      if (remindAt.getTime() > now.getTime()) continue;

      const activityId = row[rIdx.activityId];
      const kind = row[rIdx.kind];
      const toUserId = row[rIdx.toUserId];
      const message = row[rIdx.message];

      const act = actMap[activityId];
      if (!act) {
        shR.getRange(r + 1, rIdx.status + 1).setValue("cancelled");
        continue;
      }

      // エスカレーションは「未完了なら送る」
      if (kind === "pre_escalate" && act.preDone) {
        shR.getRange(r + 1, rIdx.status + 1).setValue("cancelled");
        continue;
      }
      if ((kind === "post_escalate7" || kind === "post_escalate10") && act.postDone) {
        shR.getRange(r + 1, rIdx.status + 1).setValue("cancelled");
        continue;
      }

      // 送信
      pushMessage_(toUserId, message);

      // sent 更新
      shR.getRange(r + 1, rIdx.status + 1).setValue("sent");
      shR.getRange(r + 1, rIdx.sentAt + 1).setValue(new Date());
    }
  } finally {
    lock.releaseLock();
  }
}

// ============================
// 完了処理（ID末尾4桁で確定）
// ============================
function markDoneByReminderSuffix_(fromUserId, kind /* pre_main/post_main */, suffix4) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const shR = ss.getSheetByName(CONFIG.SHEET_REMINDERS);
  const shA = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);

  const rVals = shR.getDataRange().getValues();
  if (rVals.length <= 1) return false;
  const rIdx = indexMap_(rVals[0]);

  let activityId = null;
  for (let r = DATA_START_ROW - 1; r < rVals.length; r++) {
    const row = rVals[r];
    if (row[rIdx.toUserId] !== fromUserId) continue;
    if (row[rIdx.kind] !== kind) continue;

    const rid = String(row[rIdx.reminderId] || "").toUpperCase();
    if (!rid.endsWith(suffix4)) continue;

    activityId = row[rIdx.activityId];
    break;
  }
  if (!activityId) return false;

  const aVals = shA.getDataRange().getValues();
  if (aVals.length <= 1) return false;
  const aIdx = indexMap_(aVals[0]);

  let actRowNumber = null;
  for (let r = DATA_START_ROW - 1; r < aVals.length; r++) {
    if (aVals[r][aIdx.activityId] === activityId) {
      actRowNumber = r + 1;
      break;
    }
  }
  if (!actRowNumber) return false;

  if (kind === "pre_main") {
    shA.getRange(actRowNumber, aIdx.preDone + 1).setValue(true);
    cancelRemindersByKind_(shR, activityId, ["pre_escalate"]);
  } else if (kind === "post_main") {
    shA.getRange(actRowNumber, aIdx.postDone + 1).setValue(true);
    cancelRemindersByKind_(shR, activityId, ["post_escalate7", "post_escalate10"]);
  } else {
    return false;
  }

  return true;
}

function cancelRemindersByKind_(shR, activityId, kinds) {
  const vals = shR.getDataRange().getValues();
  if (vals.length <= 1) return;
  const idx = indexMap_(vals[0]);

  for (let r = DATA_START_ROW - 1; r < vals.length; r++) {
    const row = vals[r];
    if (row[idx.activityId] !== activityId) continue;
    if (!kinds.includes(row[idx.kind])) continue;
    if (row[idx.status] !== "pending") continue;
    shR.getRange(r + 1, idx.status + 1).setValue("cancelled");
  }
}

// ============================
// list（自分宛）
// ============================
function listMyReminders_(userId) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const shA = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);
  const aVals = shA.getDataRange().getValues();
  if (aVals.length <= DATA_START_ROW) return "未完了の活動はありません。";

  const aIdx = indexMap_(aVals[0]);

  const isRegistrar = getRegistrarIds_().includes(userId);
  const isBizHead = getBizHeadIdsFromSectionMap_().includes(userId);

  // セク長：自分のセクだけ（活動名のみ）
  const leaderPre = [];
  const leaderPost = [];

  // 全体表示（registrar or 事業部長向け）
  const allPre = [];
  const allPost = [];

  for (let r = DATA_START_ROW - 1; r < aVals.length; r++) {
    const row = aVals[r];

    const dt = row[aIdx.date];
    const dateLabel = (dt instanceof Date) ? fmtDate_(dt) : "";

    const sectionName = String(row[aIdx.sectionName] || "").trim();
    const title = String(row[aIdx.title] || "").trim();
    if (!sectionName || !title) continue;

    const leaderUserId = String(row[aIdx.leaderUserId] || "").trim();
    const bizHeadUserId = String(
      (aIdx.bizHeadUserId !== undefined ? row[aIdx.bizHeadUserId] : "") ||
      (aIdx.bizUserId !== undefined ? row[aIdx.bizUserId] : "") ||
      ""
    ).trim();

    const preDone = toBool_(row[aIdx.preDone]);
    const postDone = toBool_(row[aIdx.postDone]);

    // ---- セク長ビュー（自分の分だけ）----
    if (leaderUserId === userId) {
      const leaderLine = dateLabel ? `${dateLabel} ${title}` : title;
      if (!preDone) leaderPre.push(leaderLine);
      if (!postDone) leaderPost.push(leaderLine);
    }

    // ---- 全体ビュー（registrar or 事業部長）----
    if (isRegistrar || isBizHead) {
      const isMine = (bizHeadUserId === userId); // 自分管轄なら印
      const mark = isMine ? "★ " : "  ";
      const line = dateLabel
        ? `${mark}${dateLabel} ${sectionName}｜${title}`
        : `${mark}${sectionName}｜${title}`;

      if (!preDone) allPre.push(line);
      if (!postDone) allPost.push(line);
    }
  }
  // ===== 未完が1件も無い場合は即終了 =====
const hasAny =
  allPre.length ||
  allPost.length ||
  leaderPre.length ||
  leaderPost.length;

if (!hasAny) {
  return "未完了の活動はありません。";
}


  const blocks = [];

  // 事業部長：全体表示（自分管轄に★）
  if (isBizHead) {
    blocks.push("【事業部長：全体 未完一覧】");
    blocks.push("※ ★ があなたの管轄です");

    blocks.push("▼事業登録");
    blocks.push(allPre.length ? allPre.map(x => `- ${x}`).join("\n") : "- なし");

    blocks.push("");
    blocks.push("▼事後報告");
    blocks.push(allPost.length ? allPost.map(x => `- ${x}`).join("\n") : "- なし");
  }

  // 登録権限者：全体表示（印なしでもいいけど、見た目統一で同じ表示）
  if (isRegistrar && !isBizHead) {
    blocks.push("【権限者：全体 未完一覧】");

    blocks.push("▼事業登録");
    blocks.push(allPre.length ? allPre.map(x => `- ${x}`).join("\n") : "- なし");

    blocks.push("");
    blocks.push("▼事後報告");
    blocks.push(allPost.length ? allPost.map(x => `- ${x}`).join("\n") : "- なし");
  }

  // セク長：自分の分（活動名だけ）
  if (leaderPre.length || leaderPost.length) {
    if (blocks.length) blocks.push("\n");
    blocks.push("【セク長：担当セク 未完一覧】");

    blocks.push("▼事業登録");
    blocks.push(leaderPre.length ? leaderPre.map(x => `- ${x}`).join("\n") : "- なし");

    blocks.push("");
    blocks.push("▼事後報告");
    blocks.push(leaderPost.length ? leaderPost.map(x => `- ${x}`).join("\n") : "- なし");
  }

  if (!blocks.length) return "未完了の活動はありません。";
  return blocks.join("\n");
}

function getBizHeadIdsFromSectionMap_() {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sh = ss.getSheetByName(CONFIG.SHEET_SECTION_MAP);
  if (!sh) return [];

  const vals = sh.getDataRange().getValues();
  if (vals.length <= 1) return [];

  const idx = indexMap_(vals[0]);
  const set = new Set();

  for (let r = 1; r < vals.length; r++) {
    const id = String(vals[r][idx.bizHeadUserId] || "").trim();
    if (id) set.add(id);
  }
  return Array.from(set);
}

function toBool_(v) {
  const s = String(v).trim().toUpperCase();
  return s === "TRUE" || s === "1" || s === "YES";
}

// ============================
// Settings：registrar（複数可）
// ============================
function getRegistrarIds_() {
  const s = getSetting_("registrarUserId");
  if (!s) return [];
  return s.split(",").map(x => x.trim()).filter(Boolean);
}

function getSetting_(key) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sh = ss.getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sh) return "";
  const vals = sh.getDataRange().getValues();
  if (vals.length <= 1) return "";

  const idx = indexMap_(vals[0]);
  for (let r = 1; r < vals.length; r++) {
    const rowKey = String(vals[r][idx.key]).trim();
    if (rowKey === key) {
      return String(vals[r][idx.value]).trim();
    }
  }
  return "";
}

// ============================
// SectionMap / Activities / Reminders
// ============================
function getSectionMapping_(sectionName) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sh = ss.getSheetByName(CONFIG.SHEET_SECTION_MAP);
  const vals = sh.getDataRange().getValues();
  if (vals.length <= 1) return null;

  const idx = indexMap_(vals[0]);
  for (let r = 1; r < vals.length; r++) {
    const row = vals[r];
    if (String(row[idx.sectionName]).trim() === sectionName) {
      const leaderUserId = String(row[idx.leaderUserId]).trim();
      const bizHeadUserId = String(row[idx.bizHeadUserId]).trim();
      if (!leaderUserId || !bizHeadUserId) return null;
      return { leaderUserId, bizHeadUserId };
    }
  }
  return null;
}

function createActivity_({ date, sectionName, title, leaderUserId, bizHeadUserId }) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sh = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);

  const activityId = uuidShort_();
  sh.appendRow([
    activityId,
    date,
    sectionName,
    title,
    leaderUserId,
    bizHeadUserId,
    false,
    false,
    new Date()
  ]);
  return activityId;
}

function createReminder_(activityId, toUserId, kind, remindAt, messageTemplate) {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sh = ss.getSheetByName(CONFIG.SHEET_REMINDERS);

  const reminderId = uuidShort_();
  const suffix4 = reminderId.slice(-4);

  const finalMessage = String(messageTemplate).replace(/\{\{ID\}\}/g, suffix4);

  sh.appendRow([
    reminderId,
    activityId,
    toUserId,
    kind,
    remindAt,
    finalMessage,
    "pending",
    "",
    new Date()
  ]);
  return reminderId;
}

// ============================
// act 解析：act YYYY-MM-DD セクション名 活動名
// ============================
function parseAct_(args) {
  const m = args.match(/^(\d{4}-\d{2}-\d{2})\s+(\S+)\s+(.+)$/);
  if (!m) return { ok: false };

  const dateStr = m[1];
  const sectionName = m[2].trim();
  const title = m[3].trim();
  if (!sectionName || !title) return { ok: false };

  const date = parseDateMorning_(dateStr);
  if (!date) return { ok: false };

  return { ok: true, date, sectionName, title };
}

function parseDateMorning_(dateStr) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  if (!y || !mo || !d) return null;
  return new Date(y, mo - 1, d, CONFIG.NOTIFY_HOUR, CONFIG.NOTIFY_MINUTE, 0);
}

// ============================
// メッセージ生成（mainのみID付き完了）
// ============================
function buildPreMainMsg_(p) {
  return [
    "【リマインド：3日前】（ID: {{ID}}）",
    `${p.sectionName}｜${p.title}`,
    `活動日：${fmtDate_(p.date)}`,
    "",
    "事業登録をお願いします！",
    "▼ホームページ",
    CONFIG.LINK_URL,
    "",
    "完了したら「登録済 {{ID}}」と返信してね",
  ].join("\n");
}

function buildPostMainMsg_(p) {
  return [
    "【リマインド：事後（翌日）】（ID: {{ID}}）",
    `${p.sectionName}｜${p.title}`,
    `活動日：${fmtDate_(p.date)}`,
    "",
    "事後報告をお願いします！",
    "▼ホームページ",
    CONFIG.LINK_URL,
    "",
    "完了したら「報告済 {{ID}}」と返信してね",
  ].join("\n");
}

function buildPreEscMsg_(p) {
  return [
    "【未完了リマインド：事業登録】",
    `${p.sectionName}｜${p.title}`,
    `活動日：${fmtDate_(p.date)}`,
    "",
    "事業登録が未完了の可能性があります。",
    "担当セク長へ確認・フォローお願いします。"
  ].join("\n");
}

function buildPostEscMsg_(p, days) {
  return [
    `【未完了リマインド：事後報告（${days}日後）】`,
    `${p.sectionName}｜${p.title}`,
    `活動日：${fmtDate_(p.date)}`,
    "",
    "事後報告が未完了の可能性があります。",
    "担当セク長へ確認・フォローお願いします。"
  ].join("\n");
}

// ============================
// LINE送信
// ============================
function replyMessage_(replyToken, text) {
  const url = "https://api.line.me/v2/bot/message/reply";
  const payload = { replyToken, messages: [{ type: "text", text }] };

  UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + CONFIG.LINE_CHANNEL_ACCESS_TOKEN },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
}

function pushMessage_(toUserId, text) {
  const url = "https://api.line.me/v2/bot/message/push";
  const payload = { to: toUserId, messages: [{ type: "text", text }] };

  UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
   headers: { Authorization: "Bearer " + CONFIG.LINE_CHANNEL_ACCESS_TOKEN },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
}

// ============================
// ユーティリティ
// ============================
function indexMap_(headerRow) {
  const map = {};
  headerRow.forEach((h, i) => (map[String(h).trim()] = i));
  return map;
}

function addDays_(dt, days) {
  const x = new Date(dt.getTime());
  x.setDate(x.getDate() + days);
  return x;
}

function morning_(dt) {
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate(), CONFIG.NOTIFY_HOUR, CONFIG.NOTIFY_MINUTE, 0);
}

function fmtDate_(dt) {
  return Utilities.formatDate(dt, "Asia/Tokyo", "M/d(E)");
}

function fmtDateTime_(dt) {
  return Utilities.formatDate(dt, "Asia/Tokyo", "M/d(E) HH:mm");
}

function uuidShort_() {
  const raw = Utilities.getUuid().replace(/-/g, "").toUpperCase();
  return raw.slice(0, 12);
}

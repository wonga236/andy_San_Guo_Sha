/**
 * 《三國殺・浪人》Google Sheets 實戰數據、玩家留言與管理員後台 (Google Apps Script v4 - 支援 recordBatch 離線批次補傳)
 *
 * 更新／部署方式：
 * 1. 開啟 Google Sheet「浪人_實戰數據後台」，點選上方選單「擴充功能」→「Apps Script」
 * 2. 將本檔案全部程式碼貼入 Code.gs（覆蓋原有內容）並儲存
 * 3. 在上方函式下拉選單選擇 `setupSheet` 並點「執行」一次，自動更新「攻略評分總覽」並確保各分頁格式正確
 * 4. 點選右上角「部署」→「管理部署作業」→ 點右上角鉛筆「編輯」→ 版本選「建立新版本」→「部署」
 *    （保持「執行身分：我」、「誰可以存取：所有人」，即可沿用原本同一個 /exec 網址！）
 */

const LOG_SHEET_NAME = '對局紀錄';
const SUMMARY_SHEET_NAME = '攻略評分總覽';
const FEEDBACK_SHEET_NAME = '玩家留言';
const ADMIN_SHEET_NAME = '管理員帳號';

const CACHE_KEY = 'LANGREN_STATS_V3';
const CACHE_TTL_SECONDS = 60;
const ADMIN_SECRET_PROP = 'ADMIN_HMAC_SECRET';
const ADMIN_SESSION_TTL_MS = 12 * 3600 * 1000;

const PRIOR_ROLE_WEIGHT = 5;
const PRIOR_POWER_SCORE = 4.35;
const PRIOR_POWER_WEIGHT = 12;

const ROLE_ORDER = ['lord', 'loyal', 'rebel', 'spy', 'landlord', 'farmer', 'rank2v2_first', 'rank2v2_second'];

const ROLE_META = {
  lord:           { label: '主公',        modeLabel: '軍八',   prior: 3.90, expWin: 0.42, expImpact: 5.5 },
  loyal:          { label: '忠臣',        modeLabel: '軍八',   prior: 4.40, expWin: 0.42, expImpact: 5.0 },
  rebel:          { label: '反賊',        modeLabel: '軍八',   prior: 4.60, expWin: 0.43, expImpact: 4.8 },
  spy:            { label: '內奸',        modeLabel: '軍八',   prior: 4.10, expWin: 0.15, expImpact: 6.5 },
  landlord:       { label: '地主',        modeLabel: '鬥地主', prior: 3.80, expWin: 0.46, expImpact: 5.5 },
  farmer:         { label: '農民',        modeLabel: '鬥地主', prior: 4.50, expWin: 0.54, expImpact: 4.2 },
  rank2v2_first:  { label: '先手(1,2位)', modeLabel: '排位賽', prior: 4.40, expWin: 0.52, expImpact: 4.9 },
  rank2v2_second: { label: '後手(3,4位)', modeLabel: '排位賽', prior: 4.20, expWin: 0.48, expImpact: 4.7 }
};

const LOG_HEADERS = [
  '時間 (HKT)',
  '對局ID',
  '模式',
  '玩家身份',
  '勝負',
  '輪數',
  '擇途使命',
  '總傷害',
  '輔助救援',
  '擊殺數',
  '玩家匿名ID'
];

const FEEDBACK_HEADERS = [
  '時間 (HKT)',
  '留言ID',
  '玩家暱稱',
  '分類',
  '留言建議內容',
  '玩家匿名ID'
];

const ADMIN_HEADERS = [
  '帳號',
  '密碼',
  '備註'
];

const VALID_FEEDBACK_CATEGORIES = ['技能平衡', '玩法建議', 'BUG回報', '其他心得'];

const MODE_LABELS = {
  jun8: '軍八',
  doudizhu: '鬥地主',
  rank2v2: '排位賽'
};

const VALID_ROLES_BY_MODE = {
  jun8: ['lord', 'loyal', 'rebel', 'spy'],
  doudizhu: ['landlord', 'farmer'],
  rank2v2: ['rank2v2_first', 'rank2v2_second', 'red', 'blue']
};

const MISSION_LABELS = {
  guiren: '歸仁（正道）',
  guli: '孤戾（魔道）',
  none: '未觸發'
};

// -------------------- Math, Sanitization & Auth Helpers --------------------

function clamp_(val, minVal, maxVal) {
  return Math.max(minVal, Math.min(maxVal, val));
}

function round2_(val) {
  return Math.round(val * 100) / 100;
}

function calcWinScore_(winRate, expWin) {
  if (winRate <= expWin) {
    return 1.6 + 2.2 * (winRate / expWin);
  }
  const headroom = Math.min(1 - expWin, expWin * 1.15);
  const ratio = headroom > 0 ? Math.min(1, (winRate - expWin) / headroom) : 1;
  return 3.8 + 1.2 * ratio;
}

function calcEmpiricalScore_(games, wins, damage, assists, kills, meta) {
  const winRate = wins / games;
  const winScore = calcWinScore_(winRate, meta.expWin);
  const avgImpact = (damage * 0.6 + assists * 0.7 + kills * 1.2) / games;
  const impactRatio = Math.min(2.0, avgImpact / meta.expImpact);
  const impactScore = clamp_(1.6 + 2.2 * impactRatio, 1.4, 5.0);
  return 0.75 * winScore + 0.25 * impactScore;
}

function normalizeMode_(rawMode) {
  const s = String(rawMode || '').trim();
  if (s === 'jun8' || s === '軍八') return 'jun8';
  if (s === 'doudizhu' || s === '鬥地主') return 'doudizhu';
  if (s === 'rank2v2' || s === '排位賽' || s === '2v2排位') return 'rank2v2';
  return '';
}

function normalizeRoleKey_(mode, rawRole) {
  const s = String(rawRole || '').trim();
  if (
    s === 'rank2v2_first' || s === '先手(1,2位)' || s === '先手' ||
    s === '2v2排位(先手)' || s === '排位先手'
  ) {
    return 'rank2v2_first';
  }
  if (
    s === 'rank2v2_second' || s === '後手(3,4位)' || s === '後手' ||
    s === '2v2排位(後手)' || s === '排位後手'
  ) {
    return 'rank2v2_second';
  }
  // 向下相容舊版 2v2 紀錄（未區分先後手時歸入先手，保留既有統計場次）
  if (
    mode === 'rank2v2' || s === 'rank2v2' || s === '2v2排位' ||
    s === 'red' || s === 'blue' || s === '紅隊' || s === '藍隊' ||
    s === '2v2排位(紅)' || s === '2v2排位(藍)'
  ) {
    return 'rank2v2_first';
  }
  const map = {
    lord: 'lord', '主公': 'lord',
    loyal: 'loyal', '忠臣': 'loyal',
    rebel: 'rebel', '反賊': 'rebel',
    spy: 'spy', '內奸': 'spy',
    landlord: 'landlord', '地主': 'landlord',
    farmer: 'farmer', '農民': 'farmer'
  };
  return map[s] || '';
}

function normalizeWin_(rawWin) {
  if (rawWin === true || rawWin === 1) return true;
  const s = String(rawWin || '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'win' || s === '勝' || s === '勝利' || s === '大獲全勝';
}

function normalizeMission_(rawMission) {
  const s = String(rawMission || '').trim().toLowerCase();
  if (s === 'guiren' || s.indexOf('歸仁') !== -1 || s.indexOf('成功') !== -1) return 'guiren';
  if (s === 'guli' || s.indexOf('孤戾') !== -1 || s.indexOf('失敗') !== -1) return 'guli';
  return 'none';
}

function toIntClamped_(val, minVal, maxVal, fallback) {
  const n = Number(val);
  if (!isFinite(n)) return fallback;
  return Math.round(clamp_(n, minVal, maxVal));
}

function sanitizeSheetText_(str, maxLen) {
  let s = String(str === null || str === undefined ? '' : str).replace(/\r\n/g, '\n').trim();
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
  if (/^[=+\-@]/.test(s)) {
    s = "'" + s;
  }
  return s;
}

function formatCellTime_(val) {
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
  }
  return String(val === null || val === undefined ? '' : val).trim();
}

function formatMatchTimestamp_(rawRecordedAt) {
  const nowMs = Date.now();
  if (rawRecordedAt !== null && rawRecordedAt !== undefined && String(rawRecordedAt).trim() !== '') {
    const parsed = new Date(String(rawRecordedAt).trim());
    const ms = parsed.getTime();
    if (!isNaN(ms) && ms >= nowMs - 30 * 86400000 && ms <= nowMs + 5 * 60000) {
      return Utilities.formatDate(parsed, 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
    }
  }
  return Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
}

function parseMatchRecord_(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Invalid record' };
  }
  const mode = normalizeMode_(data.mode);
  if (!mode || !VALID_ROLES_BY_MODE[mode]) {
    return { ok: false, error: 'Invalid mode' };
  }

  const rawRole = String(data.role || '').trim();
  if (VALID_ROLES_BY_MODE[mode].indexOf(rawRole) === -1) {
    return { ok: false, error: 'Invalid role for mode' };
  }

  const roleKey = normalizeRoleKey_(mode, rawRole);
  let roleDisplay = ROLE_META[roleKey].label;
  if (mode === 'rank2v2') {
    if (rawRole === 'rank2v2_first') roleDisplay = '先手(1,2位)';
    else if (rawRole === 'rank2v2_second') roleDisplay = '後手(3,4位)';
    else roleDisplay = (rawRole === 'red' ? '2v2排位(紅)' : '2v2排位(藍)');
  }

  const isWin = Boolean(data.win);
  const rounds = toIntClamped_(data.rounds, 1, 200, 1);
  const mission = normalizeMission_(data.mission);
  const damage = toIntClamped_(data.damage, 0, 100, 0);
  const assists = toIntClamped_(data.assists, 0, 100, 0);
  const kills = toIntClamped_(data.kills, 0, 7, 0);
  const matchId = sanitizeSheetText_(data.matchId || Utilities.getUuid(), 64);
  const playerId = sanitizeSheetText_(data.playerId || 'anon', 64) || 'anon';
  const timestamp = formatMatchTimestamp_(data.recordedAt);

  return {
    ok: true,
    matchId: matchId,
    row: [
      timestamp,
      matchId,
      MODE_LABELS[mode] || mode,
      roleDisplay,
      isWin ? '勝' : '敗',
      rounds,
      MISSION_LABELS[mission] || MISSION_LABELS.none,
      damage,
      assists,
      kills,
      playerId
    ]
  };
}

function getAdminHmacSecret_() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty(ADMIN_SECRET_PROP);
  if (!secret) {
    secret = Utilities.getUuid() + '-' + Utilities.getUuid();
    props.setProperty(ADMIN_SECRET_PROP, secret);
  }
  return secret;
}

function toBase64Url_(bytesOrStr) {
  const bytes = typeof bytesOrStr === 'string'
    ? Utilities.newBlob(bytesOrStr, 'text/plain; charset=utf-8').getBytes()
    : bytesOrStr;
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function fromBase64UrlToString_(b64u) {
  const padLen = (4 - (b64u.length % 4)) % 4;
  const padded = b64u + new Array(padLen + 1).join('=');
  const bytes = Utilities.base64DecodeWebSafe(padded);
  return Utilities.newBlob(bytes).getDataAsString('UTF-8');
}

function constantTimeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function issueAdminToken_(username) {
  const payload = JSON.stringify({
    u: String(username),
    exp: Date.now() + ADMIN_SESSION_TTL_MS
  });
  const payloadB64 = toBase64Url_(payload);
  const sigBytes = Utilities.computeHmacSha256Signature(payloadB64, getAdminHmacSecret_());
  const sigB64 = toBase64Url_(sigBytes);
  return payloadB64 + '.' + sigB64;
}

function verifyAdminToken_(token, adminSheet) {
  try {
    const raw = String(token || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 2) return null;
    const payloadB64 = parts[0];
    const sigB64 = parts[1];
    const expectedBytes = Utilities.computeHmacSha256Signature(payloadB64, getAdminHmacSecret_());
    const expectedB64 = toBase64Url_(expectedBytes);
    if (!constantTimeEqual_(sigB64, expectedB64)) return null;

    const payload = JSON.parse(fromBase64UrlToString_(payloadB64));
    if (!payload || !payload.u || !payload.exp || Date.now() > Number(payload.exp)) {
      return null;
    }

    const lastRow = adminSheet.getLastRow();
    if (lastRow < 2) return null;
    const rows = adminSheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0] || '').trim() === String(payload.u)) {
        return String(payload.u);
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

// -------------------- Sheet Initialization --------------------

function styleDarkGoldHeader_(sheet, headers, widths) {
  const headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange
    .setBackground('#2a2116')
    .setFontColor('#f3e5c0')
    .setFontWeight('bold')
    .setHorizontalAlignment('center');
  sheet.setFrozenRows(1);
  if (widths) {
    for (let i = 0; i < widths.length; i++) {
      sheet.setColumnWidth(i + 1, widths[i]);
    }
  }
}

function ensureHeaderRow_(sheet, headers, widths) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    styleDarkGoldHeader_(sheet, headers, widths);
  } else {
    const firstRow = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    if (String(firstRow[0] || '').trim() !== headers[0]) {
      sheet.insertRowBefore(1);
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      styleDarkGoldHeader_(sheet, headers, widths);
    }
  }
}

function ensureSheets_(ss) {
  const logWidths = [165, 195, 78, 108, 62, 62, 128, 72, 82, 72, 175];
  const fbWidths = [165, 195, 130, 105, 440, 175];
  const adminWidths = [140, 180, 360];

  // 1. 對局紀錄
  let logSheet = ss.getSheetByName(LOG_SHEET_NAME);
  if (!logSheet) {
    const sheets = ss.getSheets();
    const candidateNames = ['浪人_實戰數據後台', '工作表1', 'Sheet1'];
    let reusable = null;
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[i];
      const shName = sh.getName();
      if (shName !== SUMMARY_SHEET_NAME && shName !== FEEDBACK_SHEET_NAME && shName !== ADMIN_SHEET_NAME &&
          (candidateNames.indexOf(shName) !== -1 || sheets.length === 1)) {
        if (sh.getLastRow() <= 1) {
          reusable = sh;
          break;
        }
      }
    }
    if (reusable) {
      reusable.setName(LOG_SHEET_NAME);
      logSheet = reusable;
    } else {
      logSheet = ss.insertSheet(LOG_SHEET_NAME);
    }
  }
  ensureHeaderRow_(logSheet, LOG_HEADERS, logWidths);

  // 2. 攻略評分總覽
  let summarySheet = ss.getSheetByName(SUMMARY_SHEET_NAME);
  if (!summarySheet) {
    summarySheet = ss.insertSheet(SUMMARY_SHEET_NAME, 0);
  }
  summarySheet.setFrozenRows(1);

  // 3. 玩家留言
  let feedbackSheet = ss.getSheetByName(FEEDBACK_SHEET_NAME);
  if (!feedbackSheet) {
    feedbackSheet = ss.insertSheet(FEEDBACK_SHEET_NAME);
  }
  ensureHeaderRow_(feedbackSheet, FEEDBACK_HEADERS, fbWidths);

  // 4. 管理員帳號
  let adminSheet = ss.getSheetByName(ADMIN_SHEET_NAME);
  if (!adminSheet) {
    adminSheet = ss.insertSheet(ADMIN_SHEET_NAME);
  }
  adminSheet.getRange('A:B').setNumberFormat('@');
  ensureHeaderRow_(adminSheet, ADMIN_HEADERS, adminWidths);
  if (adminSheet.getLastRow() <= 1) {
    adminSheet.getRange(2, 1, 1, 3).setValues([
      ['Andy', '1028mail', '預設管理員（可直接於此表修改密碼或新增管理員列）']
    ]);
  }

  return {
    logSheet: logSheet,
    summarySheet: summarySheet,
    feedbackSheet: feedbackSheet,
    adminSheet: adminSheet
  };
}

/**
 * 可於 Apps Script 編輯器手動執行一次，立即建立並格式化四個工作表：
 * 「攻略評分總覽」、「對局紀錄」、「玩家留言」、「管理員帳號」
 */
function setupSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheets = ensureSheets_(ss);
  styleDarkGoldHeader_(sheets.logSheet, LOG_HEADERS, [165, 195, 78, 108, 62, 62, 128, 72, 82, 72, 175]);
  styleDarkGoldHeader_(sheets.feedbackSheet, FEEDBACK_HEADERS, [165, 195, 130, 105, 440, 175]);
  styleDarkGoldHeader_(sheets.adminSheet, ADMIN_HEADERS, [140, 180, 360]);
  return computeAndRefreshSummary_(ss, true);
}

// -------------------- Aggregation & Dashboard --------------------

function computeAndRefreshSummary_(ss, writeSheet) {
  const sheets = ensureSheets_(ss);
  const logSheet = sheets.logSheet;
  const summarySheet = sheets.summarySheet;
  const feedbackSheet = sheets.feedbackSheet;

  const buckets = {};
  for (let i = 0; i < ROLE_ORDER.length; i++) {
    const k = ROLE_ORDER[i];
    buckets[k] = { games: 0, wins: 0, damage: 0, assists: 0, kills: 0, rounds: 0 };
  }
  const missions = { guiren: 0, guli: 0, none: 0 };

  const lastRow = logSheet.getLastRow();
  if (lastRow > 1) {
    const rows = logSheet.getRange(2, 1, lastRow - 1, LOG_HEADERS.length).getValues();
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const mode = normalizeMode_(row[2]);
      const roleKey = normalizeRoleKey_(mode, row[3]);
      if (!roleKey || !buckets[roleKey]) continue;

      const isWin = normalizeWin_(row[4]);
      const rounds = toIntClamped_(row[5], 1, 200, 1);
      const mission = normalizeMission_(row[6]);
      const damage = toIntClamped_(row[7], 0, 100, 0);
      const assists = toIntClamped_(row[8], 0, 100, 0);
      const kills = toIntClamped_(row[9], 0, 7, 0);

      const b = buckets[roleKey];
      b.games += 1;
      if (isWin) b.wins += 1;
      b.rounds += rounds;
      b.damage += damage;
      b.assists += assists;
      b.kills += kills;

      missions[mission] = (missions[mission] || 0) + 1;
    }
  }

  let totalGames = 0;
  let totalWins = 0;
  let weightedEmpiricalSum = 0;
  const rolesOut = {};

  for (let i = 0; i < ROLE_ORDER.length; i++) {
    const key = ROLE_ORDER[i];
    const meta = ROLE_META[key];
    const b = buckets[key];
    let score = meta.prior;
    let empirical = null;
    let winRate = null;
    let avgDamage = 0;
    let avgAssists = 0;
    let avgKills = 0;
    let avgRounds = 0;

    if (b.games > 0) {
      empirical = calcEmpiricalScore_(b.games, b.wins, b.damage, b.assists, b.kills, meta);
      score = round2_(clamp_((PRIOR_ROLE_WEIGHT * meta.prior + b.games * empirical) / (PRIOR_ROLE_WEIGHT + b.games), 1.0, 5.0));
      winRate = round2_(b.wins / b.games);
      avgDamage = round2_(b.damage / b.games);
      avgAssists = round2_(b.assists / b.games);
      avgKills = round2_(b.kills / b.games);
      avgRounds = round2_(b.rounds / b.games);

      totalGames += b.games;
      totalWins += b.wins;
      weightedEmpiricalSum += b.games * empirical;
    }

    rolesOut[key] = {
      label: meta.label,
      modeLabel: meta.modeLabel,
      prior: meta.prior,
      games: b.games,
      wins: b.wins,
      winRate: winRate,
      expWin: meta.expWin,
      avgDamage: avgDamage,
      avgAssists: avgAssists,
      avgKills: avgKills,
      avgRounds: avgRounds,
      empiricalScore: empirical !== null ? round2_(empirical) : null,
      score: score
    };
  }

  const ddzBestScore = Math.max(rolesOut.farmer.score, rolesOut.landlord.score);
  const rankBestScore = Math.max(rolesOut.rank2v2_first.score, rolesOut.rank2v2_second.score);
  const powerRaw = (rolesOut.lord.score + rolesOut.loyal.score + rolesOut.rebel.score + rolesOut.spy.score + ddzBestScore + rankBestScore) / 6;
  const powerScore = round2_(clamp_(powerRaw, 1.0, 5.0));
  const powerStars = clamp_(Math.round(powerScore * 2) / 2, 1.0, 5.0);
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
  const feedbackCount = Math.max(0, feedbackSheet.getLastRow() - 1);

  const stats = {
    schemaVersion: 3,
    totalGames: totalGames,
    totalWins: totalWins,
    overallWinRate: totalGames > 0 ? round2_(totalWins / totalGames) : null,
    powerScore: powerScore,
    powerStars: powerStars,
    feedbackCount: feedbackCount,
    missions: missions,
    roles: rolesOut,
    updatedAt: nowStr
  };

  if (writeSheet || summarySheet.getLastRow() <= 1) {
    writeSummarySheet_(summarySheet, stats);
  }

  try {
    CacheService.getScriptCache().put(CACHE_KEY, JSON.stringify(stats), CACHE_TTL_SECONDS);
  } catch (err) {
    // Ignore cache write errors
  }

  return stats;
}

function writeSummarySheet_(sheet, stats) {
  sheet.clearContents();
  sheet.clearFormats();

  const rows = [
    ['《三國殺・浪人》攻略動態評分總覽', '', '', '', '', '', '', '', ''],
    ['最後更新 (HKT)', stats.updatedAt, '累計對局數', stats.totalGames, '整體勝率', stats.overallWinRate !== null ? stats.overallWinRate : '-', '強力指數', stats.powerScore + ' / 5.0 (' + stats.powerStars + '★)', ''],
    ['【擇途】歸仁（正道）', stats.missions.guiren, '【擇途】孤戾（魔道）', stats.missions.guli, '未觸發', stats.missions.none, '玩家留言數', stats.feedbackCount || 0, ''],
    ['', '', '', '', '', '', '', '', ''],
    ['身份 / 模式', '場次', '勝場', '實戰勝率', '基準期望勝率', '場均傷害', '場均輔助', '場均擊殺', '動態適性評分 (1-5)']
  ];

  for (let i = 0; i < ROLE_ORDER.length; i++) {
    const key = ROLE_ORDER[i];
    const r = stats.roles[key];
    rows.push([
      r.modeLabel + '・' + r.label,
      r.games,
      r.wins,
      r.winRate !== null ? r.winRate : '-',
      r.expWin,
      r.games > 0 ? r.avgDamage : '-',
      r.games > 0 ? r.avgAssists : '-',
      r.games > 0 ? r.avgKills : '-',
      r.score
    ]);
  }

  sheet.getRange(1, 1, rows.length, 9).setValues(rows);

  sheet.getRange(1, 1, 1, 9).merge()
    .setBackground('#2a2116')
    .setFontColor('#f3e5c0')
    .setFontWeight('bold')
    .setFontSize(12)
    .setHorizontalAlignment('center');

  sheet.getRange(2, 1, 2, 9).setBackground('#fbf7ee').setFontSize(10);
  sheet.getRange(2, 1).setFontWeight('bold');
  sheet.getRange(2, 3).setFontWeight('bold');
  sheet.getRange(2, 5).setFontWeight('bold');
  sheet.getRange(2, 7).setFontWeight('bold');
  sheet.getRange(3, 1).setFontWeight('bold');
  sheet.getRange(3, 3).setFontWeight('bold');
  sheet.getRange(3, 5).setFontWeight('bold');
  sheet.getRange(3, 7).setFontWeight('bold');
  if (stats.overallWinRate !== null) {
    sheet.getRange(2, 6).setNumberFormat('0.0%');
  }

  sheet.getRange(5, 1, 1, 9)
    .setBackground('#493824')
    .setFontColor('#fffbeb')
    .setFontWeight('bold')
    .setHorizontalAlignment('center');

  const bodyRange = sheet.getRange(6, 1, ROLE_ORDER.length, 9);
  bodyRange.setHorizontalAlignment('center');
  sheet.getRange(6, 1, ROLE_ORDER.length, 1).setHorizontalAlignment('left').setFontWeight('bold');
  sheet.getRange(6, 5, ROLE_ORDER.length, 1).setNumberFormat('0.0%');
  sheet.getRange(6, 9, ROLE_ORDER.length, 1).setNumberFormat('0.00').setFontWeight('bold').setBackground('#fef9c3');

  for (let i = 0; i < ROLE_ORDER.length; i++) {
    const r = stats.roles[ROLE_ORDER[i]];
    if (r.winRate !== null) {
      sheet.getRange(6 + i, 4).setNumberFormat('0.0%');
    }
  }

  sheet.setFrozenRows(1);
  const widths = [165, 70, 70, 92, 108, 86, 86, 86, 138];
  for (let i = 0; i < widths.length; i++) {
    sheet.setColumnWidth(i + 1, widths[i]);
  }
}

function buildAdminDashboardData_(ss) {
  const sheets = ensureSheets_(ss);
  const stats = computeAndRefreshSummary_(ss, true);
  const maxRows = 500;

  // Read 對局紀錄 (newest first)
  const matches = [];
  const logLast = sheets.logSheet.getLastRow();
  const totalMatchRows = Math.max(0, logLast - 1);
  if (totalMatchRows > 0) {
    const count = Math.min(maxRows, totalMatchRows);
    const startRow = logLast - count + 1;
    const rawMatches = sheets.logSheet.getRange(startRow, 1, count, LOG_HEADERS.length).getValues();
    for (let i = rawMatches.length - 1; i >= 0; i--) {
      const r = rawMatches[i];
      matches.push({
        time: formatCellTime_(r[0]),
        matchId: String(r[1] || ''),
        mode: String(r[2] || ''),
        role: String(r[3] || ''),
        result: String(r[4] || ''),
        rounds: Number(r[5]) || 0,
        mission: String(r[6] || ''),
        damage: Number(r[7]) || 0,
        assists: Number(r[8]) || 0,
        kills: Number(r[9]) || 0,
        playerId: String(r[10] || '')
      });
    }
  }

  // Read 玩家留言 (newest first)
  const feedbacks = [];
  const fbLast = sheets.feedbackSheet.getLastRow();
  const totalFeedbackRows = Math.max(0, fbLast - 1);
  if (totalFeedbackRows > 0) {
    const count = Math.min(maxRows, totalFeedbackRows);
    const startRow = fbLast - count + 1;
    const rawFeedbacks = sheets.feedbackSheet.getRange(startRow, 1, count, FEEDBACK_HEADERS.length).getValues();
    for (let i = rawFeedbacks.length - 1; i >= 0; i--) {
      const r = rawFeedbacks[i];
      feedbacks.push({
        time: formatCellTime_(r[0]),
        feedbackId: String(r[1] || ''),
        nickname: String(r[2] || '匿名玩家'),
        category: String(r[3] || ''),
        message: String(r[4] || ''),
        playerId: String(r[5] || '')
      });
    }
  }

  let sheetUrl = '';
  try { sheetUrl = ss.getUrl(); } catch (e) {}

  return {
    stats: stats,
    matches: matches,
    feedbacks: feedbacks,
    totalMatchRows: totalMatchRows,
    totalFeedbackRows: totalFeedbackRows,
    sheetUrl: sheetUrl
  };
}

// -------------------- Web App Entrypoints --------------------

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  try {
    const nocache = e && e.parameter && e.parameter.nocache === '1';
    if (!nocache) {
      const cached = CacheService.getScriptCache().get(CACHE_KEY);
      if (cached) {
        return jsonResponse_({ ok: true, cached: true, stats: JSON.parse(cached) });
      }
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const stats = computeAndRefreshSummary_(ss, false);
    return jsonResponse_({ ok: true, cached: false, stats: stats });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const data = JSON.parse(rawBody);
    const action = String(data.action || 'record').trim();

    if (action === 'adminLogin') {
      const username = String(data.username || '').trim();
      const password = String(data.password || '');
      if (!username || !password) {
        return jsonResponse_({ ok: false, error: '請輸入帳號與密碼' });
      }
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheets = ensureSheets_(ss);
      const lastRow = sheets.adminSheet.getLastRow();
      let matchedUser = null;
      if (lastRow >= 2) {
        const rows = sheets.adminSheet.getRange(2, 1, lastRow - 1, 2).getDisplayValues();
        for (let i = 0; i < rows.length; i++) {
          const rowUser = String(rows[i][0] || '').trim();
          const rowPass = String(rows[i][1] || '');
          if (rowUser && rowUser === username && constantTimeEqual_(rowPass, password)) {
            matchedUser = rowUser;
            break;
          }
        }
      }
      if (!matchedUser) {
        return jsonResponse_({ ok: false, error: '帳號或密碼錯誤' });
      }
      const token = issueAdminToken_(matchedUser);
      const dashboard = buildAdminDashboardData_(ss);
      dashboard.ok = true;
      dashboard.token = token;
      dashboard.adminUser = matchedUser;
      return jsonResponse_(dashboard);
    }

    if (action === 'adminData') {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheets = ensureSheets_(ss);
      const verifiedUser = verifyAdminToken_(data.token, sheets.adminSheet);
      if (!verifiedUser) {
        return jsonResponse_({ ok: false, authExpired: true, error: '登入工作階段已過期，請重新登入' });
      }
      const dashboard = buildAdminDashboardData_(ss);
      dashboard.ok = true;
      dashboard.adminUser = verifiedUser;
      return jsonResponse_(dashboard);
    }

    if (action === 'adminClearMatches') {
      lock.waitLock(10000);
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheets = ensureSheets_(ss);
      const verifiedUser = verifyAdminToken_(data.token, sheets.adminSheet);
      if (!verifiedUser) {
        return jsonResponse_({ ok: false, authExpired: true, error: '登入工作階段已過期，請重新登入' });
      }
      const logSheet = sheets.logSheet;
      const lastRow = logSheet.getLastRow();
      let clearedCount = 0;
      if (lastRow > 1) {
        clearedCount = lastRow - 1;
        const clearCols = Math.max(LOG_HEADERS.length, logSheet.getLastColumn());
        logSheet.getRange(2, 1, clearedCount, clearCols).clearContent();
      }
      try {
        CacheService.getScriptCache().remove(CACHE_KEY);
      } catch (ignore) {}
      const dashboard = buildAdminDashboardData_(ss);
      dashboard.ok = true;
      dashboard.adminUser = verifiedUser;
      dashboard.clearedCount = clearedCount;
      return jsonResponse_(dashboard);
    }

    if (action === 'feedback') {
      const msgRaw = String(data.message || '').trim();
      if (!msgRaw) {
        return jsonResponse_({ ok: false, error: '請輸入留言建議內容' });
      }
      const nickname = sanitizeSheetText_(data.nickname || '匿名玩家', 24) || '匿名玩家';
      const rawCat = String(data.category || '').trim();
      const category = VALID_FEEDBACK_CATEGORIES.indexOf(rawCat) !== -1 ? rawCat : '玩法建議';
      const message = sanitizeSheetText_(msgRaw, 500);
      const playerId = sanitizeSheetText_(data.playerId || 'anon', 64) || 'anon';
      const feedbackId = sanitizeSheetText_(data.feedbackId || ('fb_' + Utilities.getUuid().slice(0, 12)), 64);

      lock.waitLock(10000);
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheets = ensureSheets_(ss);
      const fbSheet = sheets.feedbackSheet;

      const fbLast = fbSheet.getLastRow();
      if (fbLast > 1) {
        const checkCount = Math.min(30, fbLast - 1);
        const recentFbIds = fbSheet.getRange(fbLast - checkCount + 1, 2, checkCount, 1).getValues();
        for (let i = 0; i < recentFbIds.length; i++) {
          if (String(recentFbIds[i][0]) === feedbackId) {
            return jsonResponse_({ ok: true, deduplicated: true, feedbackId: feedbackId });
          }
        }
      }

      const timestamp = Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
      fbSheet.appendRow([
        timestamp,
        feedbackId,
        nickname,
        category,
        message,
        playerId
      ]);

      try {
        CacheService.getScriptCache().remove(CACHE_KEY);
      } catch (ignore) {}

      return jsonResponse_({
        ok: true,
        deduplicated: false,
        feedbackId: feedbackId,
        timestamp: timestamp
      });
    }

    if (action === 'recordBatch') {
      if (!Array.isArray(data.records)) {
        return jsonResponse_({ ok: false, error: 'Invalid records array' });
      }
      const records = data.records.slice(0, 200);
      lock.waitLock(15000);
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheets = ensureSheets_(ss);
      const logSheet = sheets.logSheet;

      const existingIds = {};
      const lastRow = logSheet.getLastRow();
      if (lastRow > 1) {
        const checkCount = Math.min(500, lastRow - 1);
        const startRow = lastRow - checkCount + 1;
        const recentIds = logSheet.getRange(startRow, 2, checkCount, 1).getValues();
        for (let i = 0; i < recentIds.length; i++) {
          const id = String(recentIds[i][0] || '').trim();
          if (id) existingIds[id] = true;
        }
      }

      const rowsToAppend = [];
      let deduplicatedCount = 0;
      let skippedCount = 0;

      for (let i = 0; i < records.length; i++) {
        const parsed = parseMatchRecord_(records[i]);
        if (!parsed.ok) {
          skippedCount++;
          continue;
        }
        if (existingIds[parsed.matchId]) {
          deduplicatedCount++;
          continue;
        }
        existingIds[parsed.matchId] = true;
        rowsToAppend.push(parsed.row);
      }

      if (rowsToAppend.length > 0) {
        logSheet.getRange(logSheet.getLastRow() + 1, 1, rowsToAppend.length, LOG_HEADERS.length).setValues(rowsToAppend);
      }

      const stats = computeAndRefreshSummary_(ss, rowsToAppend.length > 0);
      return jsonResponse_({
        ok: true,
        batch: true,
        uploadedCount: rowsToAppend.length,
        deduplicatedCount: deduplicatedCount,
        skippedCount: skippedCount,
        stats: stats
      });
    }

    // Default: record match result
    const parsedSingle = parseMatchRecord_(data);
    if (!parsedSingle.ok) {
      return jsonResponse_({ ok: false, error: parsedSingle.error });
    }
    const matchId = parsedSingle.matchId;

    lock.waitLock(10000);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheets = ensureSheets_(ss);
    const logSheet = sheets.logSheet;

    const lastRow = logSheet.getLastRow();
    if (lastRow > 1) {
      const checkCount = Math.min(200, lastRow - 1);
      const startRow = lastRow - checkCount + 1;
      const recentIds = logSheet.getRange(startRow, 2, checkCount, 1).getValues();
      for (let i = 0; i < recentIds.length; i++) {
        if (String(recentIds[i][0]) === matchId) {
          const existingStats = computeAndRefreshSummary_(ss, false);
          return jsonResponse_({ ok: true, deduplicated: true, stats: existingStats });
        }
      }
    }

    logSheet.appendRow(parsedSingle.row);

    const stats = computeAndRefreshSummary_(ss, true);
    return jsonResponse_({ ok: true, deduplicated: false, stats: stats });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try {
      lock.releaseLock();
    } catch (ignore) {}
  }
}

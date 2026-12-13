/**
 * 《三國殺・浪人》Google Sheets 實戰數據收集與攻略動態評分後台 (Google Apps Script)
 *
 * 使用方式：
 * 1. 開啟 Google Sheet，點選上方選單「擴充功能」→「Apps Script」
 * 2. 將本檔案全部程式碼貼入 Code.gs（覆蓋原有內容）並儲存
 * 3. 可先於上方函數選單選擇 `setupSheet` 並點「執行」一次，以初始化兩個工作表並完成授權
 * 4. 點選右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」
 *    - 執行身分：我
 *    - 誰可以存取：所有人
 *    - 部署後複製產生的 /exec 網址，回傳並寫入前端 index.html 的 STATS_API_URL
 */

const LOG_SHEET_NAME = '對局紀錄';
const SUMMARY_SHEET_NAME = '攻略評分總覽';
const CACHE_KEY = 'LANGREN_STATS_V1';
const CACHE_TTL_SECONDS = 60;

const PRIOR_ROLE_WEIGHT = 12;
const PRIOR_POWER_SCORE = 4.35;
const PRIOR_POWER_WEIGHT = 20;

const ROLE_ORDER = ['lord', 'loyal', 'rebel', 'spy', 'landlord', 'farmer', 'rank2v2'];

const ROLE_META = {
  lord:     { label: '主公',    modeLabel: '軍八',   prior: 3.90, expWin: 0.42, expImpact: 5.5 },
  loyal:    { label: '忠臣',    modeLabel: '軍八',   prior: 4.40, expWin: 0.42, expImpact: 5.0 },
  rebel:    { label: '反賊',    modeLabel: '軍八',   prior: 4.60, expWin: 0.43, expImpact: 4.8 },
  spy:      { label: '內奸',    modeLabel: '軍八',   prior: 4.10, expWin: 0.15, expImpact: 6.5 },
  landlord: { label: '地主',    modeLabel: '鬥地主', prior: 3.80, expWin: 0.46, expImpact: 5.5 },
  farmer:   { label: '農民',    modeLabel: '鬥地主', prior: 4.50, expWin: 0.54, expImpact: 4.2 },
  rank2v2:  { label: '2v2排位', modeLabel: '排位賽', prior: 4.30, expWin: 0.50, expImpact: 4.8 }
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

const MODE_LABELS = {
  jun8: '軍八',
  doudizhu: '鬥地主',
  rank2v2: '排位賽'
};

const VALID_ROLES_BY_MODE = {
  jun8: ['lord', 'loyal', 'rebel', 'spy'],
  doudizhu: ['landlord', 'farmer'],
  rank2v2: ['red', 'blue']
};

const MISSION_LABELS = {
  guiren: '歸仁（正道）',
  guli: '孤戾（魔道）',
  none: '未觸發'
};

// -------------------- Math & Scoring --------------------

function clamp_(val, minVal, maxVal) {
  return Math.max(minVal, Math.min(maxVal, val));
}

function round2_(val) {
  return Math.round(val * 100) / 100;
}

function calcWinScore_(winRate, expWin) {
  if (winRate <= expWin) {
    return 1.5 + 2.1 * (winRate / expWin);
  }
  const headroom = Math.min(1 - expWin, expWin * 1.2);
  const ratio = headroom > 0 ? Math.min(1, (winRate - expWin) / headroom) : 1;
  return 3.6 + 1.4 * ratio;
}

function calcEmpiricalScore_(games, wins, damage, assists, kills, meta) {
  const winRate = wins / games;
  const winScore = calcWinScore_(winRate, meta.expWin);
  const avgImpact = (damage * 0.6 + assists * 0.7 + kills * 1.2) / games;
  const impactRatio = Math.min(2.0, avgImpact / meta.expImpact);
  const impactScore = clamp_(1.4 + 2.2 * impactRatio, 1.2, 5.0);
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
  if (mode === 'rank2v2' || s === 'rank2v2' || s === '2v2排位' || s === 'red' || s === 'blue' || s === '紅隊' || s === '藍隊') {
    return 'rank2v2';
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

// -------------------- Sheet Initialization --------------------

function ensureSheets_(ss) {
  let logSheet = ss.getSheetByName(LOG_SHEET_NAME);
  if (!logSheet) {
    const sheets = ss.getSheets();
    const candidateNames = ['浪人_實戰數據後台', '工作表1', 'Sheet1'];
    let reusable = null;
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[i];
      if (sh.getName() !== SUMMARY_SHEET_NAME && (candidateNames.indexOf(sh.getName()) !== -1 || sheets.length === 1)) {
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

  if (logSheet.getLastRow() === 0) {
    logSheet.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]);
    styleLogHeader_(logSheet);
  } else {
    const firstRow = logSheet.getRange(1, 1, 1, LOG_HEADERS.length).getValues()[0];
    if (String(firstRow[0] || '').trim() !== LOG_HEADERS[0]) {
      logSheet.insertRowBefore(1);
      logSheet.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]);
      styleLogHeader_(logSheet);
    }
  }

  let summarySheet = ss.getSheetByName(SUMMARY_SHEET_NAME);
  if (!summarySheet) {
    summarySheet = ss.insertSheet(SUMMARY_SHEET_NAME, 0);
  }
  summarySheet.setFrozenRows(1);

  return { logSheet: logSheet, summarySheet: summarySheet };
}

function styleLogHeader_(logSheet) {
  const headerRange = logSheet.getRange(1, 1, 1, LOG_HEADERS.length);
  headerRange
    .setBackground('#2a2116')
    .setFontColor('#f3e5c0')
    .setFontWeight('bold')
    .setHorizontalAlignment('center');
  logSheet.setFrozenRows(1);
  const widths = [165, 195, 78, 92, 62, 62, 128, 72, 82, 72, 175];
  for (let i = 0; i < widths.length; i++) {
    logSheet.setColumnWidth(i + 1, widths[i]);
  }
}

/**
 * 可於 Apps Script 編輯器手動執行一次，立即建立並格式化「攻略評分總覽」與「對局紀錄」工作表
 */
function setupSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheets = ensureSheets_(ss);
  styleLogHeader_(sheets.logSheet);
  const stats = computeAndRefreshSummary_(ss, true);
  return stats;
}

// -------------------- Aggregation & Dashboard --------------------

function computeAndRefreshSummary_(ss, writeSheet) {
  const sheets = ensureSheets_(ss);
  const logSheet = sheets.logSheet;
  const summarySheet = sheets.summarySheet;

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

  const powerRaw = (PRIOR_POWER_WEIGHT * PRIOR_POWER_SCORE + weightedEmpiricalSum) / (PRIOR_POWER_WEIGHT + totalGames);
  const powerScore = round2_(clamp_(powerRaw, 1.0, 5.0));
  const powerStars = clamp_(Math.round(powerScore * 2) / 2, 1.0, 5.0);
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');

  const stats = {
    totalGames: totalGames,
    totalWins: totalWins,
    overallWinRate: totalGames > 0 ? round2_(totalWins / totalGames) : null,
    powerScore: powerScore,
    powerStars: powerStars,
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
    // Cache failure should not break response
  }

  return stats;
}

function writeSummarySheet_(sheet, stats) {
  sheet.clearContents();
  sheet.clearFormats();

  const rows = [
    ['《三國殺・浪人》攻略動態評分總覽', '', '', '', '', '', '', '', ''],
    ['最後更新 (HKT)', stats.updatedAt, '累計對局數', stats.totalGames, '整體勝率', stats.overallWinRate !== null ? stats.overallWinRate : '-', '強力指數', stats.powerScore + ' / 5.0 (' + stats.powerStars + '★)', ''],
    ['【擇途】歸仁（正道）', stats.missions.guiren, '【擇途】孤戾（魔道）', stats.missions.guli, '未觸發', stats.missions.none, '', '', ''],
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

  // Title styling
  sheet.getRange(1, 1, 1, 9).merge()
    .setBackground('#2a2116')
    .setFontColor('#f3e5c0')
    .setFontWeight('bold')
    .setFontSize(12)
    .setHorizontalAlignment('center');

  // KPI rows
  sheet.getRange(2, 1, 2, 9).setBackground('#fbf7ee').setFontSize(10);
  sheet.getRange(2, 1).setFontWeight('bold');
  sheet.getRange(2, 3).setFontWeight('bold');
  sheet.getRange(2, 5).setFontWeight('bold');
  sheet.getRange(2, 7).setFontWeight('bold');
  sheet.getRange(3, 1).setFontWeight('bold');
  sheet.getRange(3, 3).setFontWeight('bold');
  sheet.getRange(3, 5).setFontWeight('bold');
  if (stats.overallWinRate !== null) {
    sheet.getRange(2, 6).setNumberFormat('0.0%');
  }

  // Table header
  sheet.getRange(5, 1, 1, 9)
    .setBackground('#493824')
    .setFontColor('#fffbeb')
    .setFontWeight('bold')
    .setHorizontalAlignment('center');

  // Table body formatting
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
  const widths = [145, 70, 70, 92, 108, 86, 86, 86, 138];
  for (let i = 0; i < widths.length; i++) {
    sheet.setColumnWidth(i + 1, widths[i]);
  }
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

    const mode = normalizeMode_(data.mode);
    if (!mode || !VALID_ROLES_BY_MODE[mode]) {
      return jsonResponse_({ ok: false, error: 'Invalid mode' });
    }

    const rawRole = String(data.role || '').trim();
    if (VALID_ROLES_BY_MODE[mode].indexOf(rawRole) === -1) {
      return jsonResponse_({ ok: false, error: 'Invalid role for mode' });
    }

    const roleKey = normalizeRoleKey_(mode, rawRole);
    const roleDisplay = mode === 'rank2v2'
      ? (rawRole === 'red' ? '2v2排位(紅)' : '2v2排位(藍)')
      : ROLE_META[roleKey].label;

    const isWin = Boolean(data.win);
    const rounds = toIntClamped_(data.rounds, 1, 200, 1);
    const mission = normalizeMission_(data.mission);
    const damage = toIntClamped_(data.damage, 0, 100, 0);
    const assists = toIntClamped_(data.assists, 0, 100, 0);
    const kills = toIntClamped_(data.kills, 0, 7, 0);
    const matchId = String(data.matchId || Utilities.getUuid()).slice(0, 64);
    const playerId = String(data.playerId || 'anon').slice(0, 64);

    lock.waitLock(10000);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheets = ensureSheets_(ss);
    const logSheet = sheets.logSheet;

    // Deduplicate recent matchIds (last 50 rows)
    const lastRow = logSheet.getLastRow();
    if (lastRow > 1) {
      const checkCount = Math.min(50, lastRow - 1);
      const startRow = lastRow - checkCount + 1;
      const recentIds = logSheet.getRange(startRow, 2, checkCount, 1).getValues();
      for (let i = 0; i < recentIds.length; i++) {
        if (String(recentIds[i][0]) === matchId) {
          const existingStats = computeAndRefreshSummary_(ss, false);
          return jsonResponse_({ ok: true, deduplicated: true, stats: existingStats });
        }
      }
    }

    const timestamp = Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss');
    logSheet.appendRow([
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
    ]);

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

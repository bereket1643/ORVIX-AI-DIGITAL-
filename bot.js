"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { AsyncLocalStorage } = require("async_hooks");
const cheerio = require("cheerio");

// ================= CONFIG =================
const BASE_URL = (process.env.BASE_URL || "https://digitalamhara.et/dl").replace(/\/+$/, "");
const parseKeys = (s) => Array.from(new Set(String(s || "").split(/[\s,;]+/).map(x => x.trim()).filter(Boolean)));
const GEMINI_KEYS = parseKeys(process.env.GEMINI_KEYS);
const GROQ_KEYS = parseKeys(process.env.GROQ_KEYS);
const CEREBRAS_KEYS = parseKeys(process.env.CEREBRAS_KEYS);
const OPENROUTER_KEYS = parseKeys(process.env.OPENROUTER_KEYS);
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const GROQ_MODEL = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
const CEREBRAS_MODEL = (process.env.CEREBRAS_MODEL || "llama-3.3-70b").trim();
const OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free").trim();
const USE_OLLAMA = String(process.env.USE_OLLAMA || "false").toLowerCase() === "true" || process.env.USE_OLLAMA === "1";
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const OLLAMA_MODEL = (process.env.OLLAMA_MODEL || "qwen2.5:1.5b").trim();
const BOT_VERSION = "v3.4-grouped-img";
const TG_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || process.env.TG_BOT_TOKEN || "").trim();
const TG_ADMIN_ID = String(process.env.TELEGRAM_CHAT_ID || process.env.TG_ADMIN_ID || "").trim();
const TG_INIT_MSG_ID = Number(process.env.TG_MSG_ID || 0) || 0;
const TG_SEND_PDF = String(process.env.TG_SEND_PDF || "false").toLowerCase() === "true" || process.env.TG_SEND_PDF === "1";
const PRIVATE_CERTS_ONLY = String(process.env.PRIVATE_CERTS_ONLY || "0").trim() === "1";

const ACCOUNT_CONCURRENCY = Math.max(1, Math.min(5, Number(process.env.ACCOUNT_CONCURRENCY || 3)));
const CONCURRENCY = Math.max(1, Math.min(10, Number(process.env.CONCURRENCY || 8)));
const QUIZ_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.QUIZ_CONCURRENCY || 3)));
let EFFECTIVE_PARALLEL = 1;
let EFFECTIVE_NOTE_CONC = CONCURRENCY;
let EFFECTIVE_QUIZ_CONC = QUIZ_CONCURRENCY;

const FETCH_TIMEOUT_MS = Math.max(8000, Number(process.env.FETCH_TIMEOUT_MS || 25000));
const FETCH_RETRIES = Math.max(1, Number(process.env.FETCH_RETRIES || 3));
const AI_TIMEOUT_MS = Math.max(10000, Number(process.env.AI_TIMEOUT_MS || 25000));
const OLLAMA_TIMEOUT_MS = Math.max(15000, Number(process.env.OLLAMA_TIMEOUT_MS || 40000));
const MAX_CERT_RETRIES = Math.max(1, Number(process.env.MAX_CERT_RETRIES || 4));
const DEFAULT_PASS_PERCENT = Math.max(1, Math.min(100, Number(process.env.QUIZ_PASS_PERCENT || 80)));
const GIT_AUTO_COMMIT = process.env.GIT_AUTO_COMMIT === "1";

const CACHE_FILE = path.join(process.cwd(), "answers-cache.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const CERT_DIR = path.join(process.cwd(), "certificates");
const LOG_DIR = path.join(process.cwd(), "logs");
const LOG_INDEX_FILE = path.join(LOG_DIR, "index.json");
const MAX_STEP_LINES = 260;
const MAX_HISTORY_RUNS = 8;
const RUN_ID = String(process.env.GITHUB_RUN_ID || Date.now());
const RUN_NUMBER = String(process.env.GITHUB_RUN_NUMBER || "");
const RUN_STARTED_AT = new Date().toISOString();
const IN_GH_ACTIONS = process.env.GITHUB_ACTIONS === "true";

const acctStore = new AsyncLocalStorage();
const getCurrentAcct = () => acctStore.getStore() || null;

const hasAnyAI = () => (GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length > 0) || USE_OLLAMA;
const hasCloudAPI = () => (GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length) > 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function formatErr(e) {
  if (!e) return "Unknown error";
  const base = e.message || String(e);
  const c = e.cause;
  if (c && (c.code || c.message)) return `${base} (${c.code || c.message})`;
  return base;
}
function isTransientNetErr(e) {
  const txt = `${formatErr(e)} ${e?.name || ""}`;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|UND_ERR|socket|network|timeout|aborted|TimeoutError|AbortError/i.test(txt);
}

// ================= LOGGING (PARALLEL-SAFE PER-ACCOUNT + PERSISTENT HISTORY) =================
const LOGS = [];
const STARTUP_STEP = {
  id: "startup",
  name: "Set up & AI Preflight",
  status: "running",
  startedAt: RUN_STARTED_AT,
  endedAt: "",
  durationMs: 0,
  lines: []
};
let RUN_ACCOUNTS = [];
const ACTIVE_ACCTS = new Map();
const PERSISTENT_INDEX = new Map();
let ghGroupOpen = false;
let lastGitPushAt = 0;
let gitQueue = Promise.resolve();

function loadPersistentIndex() {
  if (!fs.existsSync(LOG_INDEX_FILE)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(LOG_INDEX_FILE, "utf8"));
    if (parsed && Array.isArray(parsed.accounts)) {
      for (const a of parsed.accounts) {
        if (a && a.user) PERSISTENT_INDEX.set(a.user, a);
      }
    }
  } catch (_) {}
}

function safeLogSlug(user) {
  return String(user || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "account";
}

function shortTag(user) {
  return String(user || "").replace(/@.*$/, "").slice(0, 22);
}

function formatDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function classifyLogLevel(msg) {
  const s = String(msg || "");
  if (/\[(?:ERROR|FATAL|COURSE\s+\d+\s+ERROR)\]|\bFATAL:/i.test(s)) return "error";
  if (/\[(?:.*WARN|NET RETRY|QUIZ BLOCKED)\]|\bAPI PREFLIGHT WARN\b/i.test(s)) return "warn";
  if (/\[(?:CERT PDF SAVED|CERT IMAGE SAVED|SCORE|SELF-HEAL|LEARN)\]|CERTIFICATE UNLOCKED|ALL STUDENTS COMPLETED|Preflight OK|<<< Done|✅/i.test(s)) return "ok";
  return "info";
}

function pushStepLine(step, entry) {
  if (!step) return;
  step.lines.push(entry);
  if (step.lines.length > MAX_STEP_LINES) {
    const keepHead = 30;
    const keepTail = MAX_STEP_LINES - keepHead - 1;
    step.lines = [
      ...step.lines.slice(0, keepHead),
      { ts: entry.ts, level: "dim", text: `... (earlier lines trimmed to keep logs fast; showing latest ${keepTail} lines) ...` },
      ...step.lines.slice(-keepTail)
    ];
  }
}

function startGhGroup(title) {
  if (!IN_GH_ACTIONS || EFFECTIVE_PARALLEL > 1) return;
  if (ghGroupOpen) console.log("::endgroup::");
  const clean = String(title || "Step").replace(/[\r\n]+/g, " ").trim();
  console.log(`::group::${clean}`);
  ghGroupOpen = true;
}

function endGhGroup() {
  if (!IN_GH_ACTIONS || !ghGroupOpen) return;
  console.log("::endgroup::");
  ghGroupOpen = false;
}

function log(msg, opts = {}) {
  const text = String(msg ?? "").replace(/^\n+/, "");
  const ts = new Date().toISOString().slice(11, 19);
  const acct = opts.acct !== undefined ? opts.acct : getCurrentAcct();
  const prefix = (acct && EFFECTIVE_PARALLEL > 1) ? `[${shortTag(acct.user)}] ` : "";
  const line = `[${ts}] ${prefix}${text}`;
  const level = opts.level || classifyLogLevel(text);

  LOGS.push(line);
  if (LOGS.length > 400) LOGS.shift();

  const entry = { ts, level, text };
  if (acct && acct.currentStep) {
    pushStepLine(acct.currentStep, entry);
    if (level === "warn") acct.warningCount++;
    if (level === "error") acct.errorCount++;
  } else {
    pushStepLine(STARTUP_STEP, entry);
  }
  console.log(line);
}

function beginStep(acct, id, name) {
  if (!acct) return null;
  if (acct.currentStep && !acct.currentStep.endedAt) {
    endStep(acct);
  }
  const step = {
    id,
    name,
    status: "running",
    startedAt: new Date().toISOString(),
    endedAt: "",
    durationMs: 0,
    lines: []
  };
  acct.steps.push(step);
  acct.currentStep = step;
  acct.phase = name;
  startGhGroup(`${acct.user} — ${name}`);
  return step;
}

function endStep(acct, forcedStatus = null) {
  if (!acct || !acct.currentStep) return;
  const s = acct.currentStep;
  s.endedAt = new Date().toISOString();
  s.durationMs = Math.max(0, Date.parse(s.endedAt) - Date.parse(s.startedAt));
  let st = forcedStatus;
  if (!st) {
    if (s.lines.some(l => l.level === "error")) st = "error";
    else if (s.lines.some(l => l.level === "warn")) st = "warning";
    else st = "success";
  }
  s.status = st;
  acct.currentStep = null;
  endGhGroup();
}

function finalizeStartup(status = "success") {
  STARTUP_STEP.endedAt = new Date().toISOString();
  STARTUP_STEP.durationMs = Math.max(0, Date.parse(STARTUP_STEP.endedAt) - Date.parse(STARTUP_STEP.startedAt));
  if (status === "auto") {
    STARTUP_STEP.status = STARTUP_STEP.lines.some(l => l.level === "error")
      ? "error"
      : (STARTUP_STEP.lines.some(l => l.level === "warn") ? "warning" : "success");
  } else {
    STARTUP_STEP.status = status;
  }
  endGhGroup();
}

function buildFailSummary(acct) {
  const reasons = [];
  if (acct.error) reasons.push(acct.error);
  const cd = acct.courseDetails || {};
  for (const [cid, det] of Object.entries(cd)) {
    if (!det) continue;
    if (det.status === "LOCKED" || det.status === "ERROR") {
      const r = det.failReason || (det.status === "LOCKED" ? "Certificate still locked" : "Course error");
      reasons.push(`Course ${cid}: ${r}`);
    }
  }
  return reasons.join(" | ");
}

function getFailedCourses(acct) {
  const out = [];
  for (const [cid, st] of Object.entries(acct.certs || {})) {
    if (st === "LOCKED" || st === "ERROR") out.push(String(cid));
  }
  return out;
}

function acctSummaryObj(acct) {
  const stepCount = Array.isArray(acct.steps) ? acct.steps.length : 0;
  const failReason = acct.failReason || buildFailSummary(acct);
  const failedCourses = getFailedCourses(acct);
  return {
    user: acct.user,
    file: acct.file || `${safeLogSlug(acct.user)}.json`,
    fullName: acct.fullName || "",
    status: acct.status || "queued",
    phase: acct.phase || "",
    progress: Number(acct.progress || 0),
    startedAt: acct.startedAt || "",
    endedAt: acct.endedAt || "",
    durationMs: Number(acct.durationMs || (acct.startedAt && !acct.endedAt ? Date.now() - Date.parse(acct.startedAt) : 0)),
    quizzesDone: Number(acct.quizzesDone || 0),
    cacheHits: Number(acct.cacheHits || 0),
    aiCalls: Number(acct.aiCalls || 0),
    certs: acct.certs || {},
    courseDetails: acct.courseDetails || {},
    files: Array.isArray(acct.files) ? acct.files : [],
    error: acct.error || "",
    failReason,
    failedCourses,
    stepCount,
    warningCount: Number(acct.warningCount || 0),
    errorCount: Number(acct.errorCount || 0),
    runId: acct.runId || RUN_ID,
    runNumber: acct.runNumber || RUN_NUMBER
  };
}

function syncRunAccountSummary(acct) {
  const sum = acctSummaryObj(acct);
  const idx = RUN_ACCOUNTS.findIndex(a => a.user === acct.user);
  if (idx >= 0) RUN_ACCOUNTS[idx] = sum;
  else RUN_ACCOUNTS.push(sum);
}

function saveAccountLog(acct) {
  if (!acct) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = acct.file || `${safeLogSlug(acct.user)}.json`;
    acct.file = file;
    const fp = path.join(LOG_DIR, file);

    // Preserve previous history, previous cert files, and prior course details not overwritten in partial course runs
    let prevHistory = [];
    let prevFiles = [];
    let prevCerts = {};
    let prevCourseDetails = {};
    if (fs.existsSync(fp)) {
      try {
        const old = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (Array.isArray(old.files)) prevFiles = old.files;
        if (old.certs && typeof old.certs === "object") prevCerts = old.certs;
        if (old.courseDetails && typeof old.courseDetails === "object") prevCourseDetails = old.courseDetails;
        if (Array.isArray(old.history)) prevHistory = old.history.slice(0, MAX_HISTORY_RUNS);
        if (old.runId && old.runId !== acct.runId && Array.isArray(old.steps) && old.steps.length > 0) {
          prevHistory.unshift({
            runId: old.runId,
            runNumber: old.runNumber || "",
            botVersion: old.botVersion || "",
            status: old.status || "success",
            startedAt: old.startedAt || "",
            endedAt: old.endedAt || "",
            durationMs: old.durationMs || 0,
            quizzesDone: old.quizzesDone || 0,
            cacheHits: old.cacheHits || 0,
            aiCalls: old.aiCalls || 0,
            certs: old.certs || {},
            courseDetails: old.courseDetails || {},
            failReason: old.failReason || "",
            error: old.error || "",
            steps: old.steps.map(st => ({
              id: st.id,
              name: st.name,
              status: st.status,
              startedAt: st.startedAt,
              endedAt: st.endedAt,
              durationMs: st.durationMs,
              lines: Array.isArray(st.lines) ? st.lines.slice(-100) : []
            }))
          });
          prevHistory = prevHistory.slice(0, MAX_HISTORY_RUNS);
        }
      } catch (_) {}
    }

    // Merge saved cert files & preserve previously OPEN courses if user only re-ran one course
    const mergedFiles = Array.from(new Set([...prevFiles, ...(acct.files || [])]));
    acct.files = mergedFiles;
    const mergedCerts = { ...prevCerts, ...(acct.certs || {}) };
    const mergedCourseDetails = { ...prevCourseDetails, ...(acct.courseDetails || {}) };
    const failReason = buildFailSummary({ ...acct, certs: mergedCerts, courseDetails: mergedCourseDetails });
    acct.failReason = failReason;
    const failedCourses = getFailedCourses({ certs: mergedCerts });

    const nowIso = new Date().toISOString();
    const payload = {
      user: acct.user,
      file,
      fullName: acct.fullName || "",
      status: acct.status || "running",
      phase: acct.phase || "",
      progress: Number(acct.progress || 0),
      startedAt: acct.startedAt || "",
      endedAt: acct.endedAt || "",
      durationMs: Number(acct.durationMs || (acct.startedAt ? Date.now() - Date.parse(acct.startedAt) : 0)),
      quizzesDone: Number(acct.quizzesDone || 0),
      cacheHits: Number(acct.cacheHits || 0),
      aiCalls: Number(acct.aiCalls || 0),
      certs: mergedCerts,
      courseDetails: mergedCourseDetails,
      files: mergedFiles,
      error: acct.error || "",
      failReason,
      failedCourses,
      warningCount: Number(acct.warningCount || 0),
      errorCount: Number(acct.errorCount || 0),
      runId: acct.runId || RUN_ID,
      runNumber: acct.runNumber || RUN_NUMBER,
      botVersion: BOT_VERSION,
      updatedAt: nowIso,
      steps: acct.steps.map(st => ({
        ...st,
        durationMs: st.endedAt ? st.durationMs : Math.max(0, Date.now() - Date.parse(st.startedAt || nowIso))
      })),
      history: prevHistory
    };

    let serialized = JSON.stringify(payload);
    while (serialized.length > 360000 && payload.history.length > 0) {
      payload.history.pop();
      serialized = JSON.stringify(payload);
    }
    fs.writeFileSync(fp, serialized);

    // Update persistent in-memory map + logs/index.json (NEVER removes older failed/finished accounts!)
    const entry = {
      ...acctSummaryObj({ ...acct, certs: mergedCerts, courseDetails: mergedCourseDetails, files: mergedFiles, failReason }),
      updatedAt: nowIso,
      runsCount: 1 + payload.history.length
    };
    PERSISTENT_INDEX.set(acct.user, entry);
    const allSorted = Array.from(PERSISTENT_INDEX.values())
      .sort((a, b) => String(b.updatedAt || b.startedAt || "").localeCompare(String(a.updatedAt || a.startedAt || "")));
    fs.writeFileSync(LOG_INDEX_FILE, JSON.stringify({ updatedAt: nowIso, accounts: allSorted }, null, 2));
  } catch (e) {
    console.warn("saveAccountLog warning:", (e.message || "").slice(0, 120));
  }
}

function writeGhStepSummary(results) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    const lines = [
      `## Ultimate Moodle Bot (${BOT_VERSION} • Parallel x${EFFECTIVE_PARALLEL})`,
      "",
      "| Account | Status | Time | Quizzes | Cache | AI | Certs | Fail Reason |",
      "| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |"
    ];
    for (const r of results) {
      const stIcon = r.error ? "❌ Error" : (Object.values(r.certs || {}).some(v => v === "LOCKED" || v === "ERROR") ? "⚠️ Locked" : "✅ Done");
      const certsTxt = Object.entries(r.certs || {}).map(([c, v]) => `C${c}: ${v}`).join(", ") || "-";
      const reason = String(r.failReason || r.error || "-").replace(/\|/g, "/").slice(0, 110);
      lines.push(`| \`${r.user}\` | ${stIcon} | ${formatDur(r.durationMs)} | ${r.quizzesDone || 0} | ${r.cacheHits || 0} | ${r.aiCalls || 0} | ${certsTxt} | ${reason} |`);
    }
    fs.appendFileSync(summaryPath, lines.join("\n") + "\n");
  } catch (_) {}
}

function saveStatus(state, results = []) {
  try {
    const activeList = Array.from(ACTIVE_ACCTS.keys());
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      state,
      version: BOT_VERSION,
      parallel: EFFECTIVE_PARALLEL,
      runId: RUN_ID,
      runNumber: RUN_NUMBER,
      startedAt: RUN_STARTED_AT,
      updatedAt: new Date().toISOString(),
      currentAccount: activeList[0] || "",
      activeAccounts: activeList,
      startup: {
        ...STARTUP_STEP,
        durationMs: STARTUP_STEP.endedAt ? STARTUP_STEP.durationMs : Math.max(0, Date.now() - Date.parse(STARTUP_STEP.startedAt))
      },
      accounts: RUN_ACCOUNTS,
      logs: LOGS.slice(-200),
      results
    }, null, 2));
  } catch (_) {}
}

function gitExec(cmd, timeoutMs = 30000) {
  return execSync(cmd, {
    stdio: "pipe",
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
}

function gitPushSync(label, force = true, minIntervalMs = 45000) {
  if (!GIT_AUTO_COMMIT) return;
  if (!force && (Date.now() - lastGitPushAt) < minIntervalMs) return;
  lastGitPushAt = Date.now();
  const branch = process.env.GITHUB_REF_NAME || "main";
  try {
    // Clean up any stuck rebase/merge from prior runs
    try { gitExec("git rebase --abort", 10000); } catch (_) {}
    try { gitExec("git merge --abort", 10000); } catch (_) {}

    const targets = ["answers-cache.json", "status.json"];
    if (!PRIVATE_CERTS_ONLY && fs.existsSync(CERT_DIR)) targets.push("certificates");
    if (fs.existsSync(LOG_DIR)) targets.push("logs");
    gitExec(`git add ${targets.join(" ")}`, 20000);
    try { gitExec("git diff --cached --quiet", 10000); return; } catch (_) {}
    const safeLabel = String(label || "").replace(/[^a-zA-Z0-9._:@ -]+/g, "").slice(0, 60);
    gitExec(`git commit -m "bot: ${safeLabel} [skip ci]"`, 20000);

    try {
      gitExec(`git push origin HEAD:${branch}`, 30000);
      return;
    } catch (_) {
      // Remote moved ahead — fetch & rebase cleanly, aborting on conflict
      try {
        gitExec(`git pull --rebase --autostash origin ${branch}`, 30000);
      } catch (_) {
        try { gitExec("git rebase --abort", 10000); } catch (__) {}
        try { gitExec(`git pull --no-rebase -X ours --no-edit origin ${branch}`, 30000); } catch (__) {}
      }
      gitExec(`git push origin HEAD:${branch}`, 30000);
    }
  } catch (e) {
    console.warn("Git push skipped:", (e.message || "").slice(0, 140));
  }
}

function gitPush(label, force = true, minIntervalMs = 60000) {
  if (!GIT_AUTO_COMMIT) return Promise.resolve();
  gitQueue = gitQueue.then(() => {
    gitPushSync(label, force, minIntervalMs);
  }).catch(() => {});
  return gitQueue;
}

// ================= TEXT & SELF-HEALING CACHE =================
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const toFlat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const stripQ = (s) => norm(s).replace(/^(?:question\s*\d+[:.)\s-]*|q\d+[:.)\s-]*|\d+[.):]\s*)/i, "");
const stripOpt = (s) => norm(s).replace(/^(?:[a-f][.):]\s*|\d+[.):]\s*)/i, "").replace(/\s*this\s+correct\s+answer\s*$/i, "").trim();
const cacheKeyOf = (qText) => toFlat(stripQ(qText)).slice(0, 180);

function cleanRightAnswerText(raw) {
  let s = norm(raw);
  s = s.replace(/^(?:the\s+)?correct\s+answers?\s+(?:is|are)\s*[:\-]?\s*/i, "");
  s = s.replace(/^correct\s+answer\s*[:\-]?\s*/i, "");
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return norm(s);
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch (_) { return {}; }
}
function saveCache(cache) {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch (_) {}
}

function findCacheEntryKey(cache, qText) {
  const qClean = toFlat(stripQ(qText));
  const qRaw = toFlat(qText);
  const candidates = [
    qClean.slice(0, 180),
    qClean,
    qRaw.slice(0, 180),
    qRaw
  ].filter(Boolean);

  for (const ck of candidates) {
    if (cache[ck] !== undefined) return ck;
  }
  if (qClean.length >= 20) {
    for (const [k, v] of Object.entries(cache)) {
      if (k.length >= 18 && v && typeof v === "object" && (qClean.startsWith(k) || k.startsWith(qClean))) {
        return k;
      }
    }
  }
  return null;
}

function matchOptIndex(flatOpts, text) {
  const cf = toFlat(stripOpt(text));
  if (!cf) return -1;
  const idx = flatOpts.indexOf(cf);
  if (idx >= 0) return idx;
  if (cf.length >= 6) {
    const part = flatOpts.map((o, i) => (o && (o.includes(cf) || cf.includes(o)) ? i : -1)).filter(i => i >= 0);
    if (part.length === 1) return part[0];
  }
  return -1;
}

function lookupCacheInfo(cache, qText, opts) {
  const key = findCacheEntryKey(cache, qText);
  if (!key) return { key: null, idx: -1, idxs: [], verified: false, wrongIndices: [] };
  const entry = cache[key];
  const flatOpts = opts.map(o => toFlat(stripOpt(o)));

  const wrongIndices = [];
  if (entry && typeof entry === "object" && Array.isArray(entry.wrong)) {
    for (const w of entry.wrong) {
      const wi = matchOptIndex(flatOpts, w);
      if (wi >= 0 && !wrongIndices.includes(wi)) wrongIndices.push(wi);
    }
  }

  const verified = Boolean(entry && typeof entry === "object" && entry.verified === true);
  const cands = [];
  if (typeof entry === "string") {
    cands.push(entry);
  } else if (entry && typeof entry === "object") {
    if (entry.rightanswer) cands.push(entry.rightanswer);
    if (entry.ans) cands.push(entry.ans);
    if (Array.isArray(entry.correct)) cands.push(...entry.correct);
  }

  const matchedIdxs = [];
  for (const c of cands) {
    const idx = matchOptIndex(flatOpts, c);
    if (idx >= 0 && !wrongIndices.includes(idx) && !matchedIdxs.includes(idx)) {
      matchedIdxs.push(idx);
    }
  }

  return {
    key,
    idx: matchedIdxs.length > 0 ? matchedIdxs[0] : -1,
    idxs: matchedIdxs,
    verified,
    wrongIndices
  };
}

function storeCache(cache, qText, ansText, verified = false) {
  const k = cacheKeyOf(qText);
  const clean = norm(ansText);
  if (!k || !clean) return;
  const existing = cache[k] && typeof cache[k] === "object" ? cache[k] : null;

  // Never overwrite a Moodle-verified answer with an unverified AI guess
  if (!verified && existing && existing.verified === true) return;

  const wrongArr = existing && Array.isArray(existing.wrong)
    ? existing.wrong.filter(w => toFlat(stripOpt(w)) !== toFlat(stripOpt(clean)))
    : [];

  const next = { rightanswer: clean, correct: [clean] };
  if (verified) next.verified = true;
  if (wrongArr.length > 0) next.wrong = wrongArr;
  cache[k] = next;
}

function storeMultiCache(cache, qText, ansList, verified = false) {
  const k = cacheKeyOf(qText);
  const cleanList = Array.from(new Set((ansList || []).map(norm).filter(Boolean)));
  if (!k || cleanList.length === 0) return;
  const existing = cache[k] && typeof cache[k] === "object" ? cache[k] : null;
  if (!verified && existing && existing.verified === true) return;

  const next = { rightanswer: cleanList[0], correct: cleanList };
  if (verified) next.verified = true;
  if (existing && Array.isArray(existing.wrong) && existing.wrong.length > 0) {
    const cleanFlats = new Set(cleanList.map(c => toFlat(stripOpt(c))));
    const keptWrong = existing.wrong.filter(w => !cleanFlats.has(toFlat(stripOpt(w))));
    if (keptWrong.length > 0) next.wrong = keptWrong;
  }
  cache[k] = next;
}

function markWrongAnswer(cache, qText, wrongText) {
  const cleanWrong = norm(wrongText);
  const wrongFlat = toFlat(stripOpt(cleanWrong));
  if (!wrongFlat) return false;

  let key = findCacheEntryKey(cache, qText);
  if (!key) key = cacheKeyOf(qText);
  if (!key) return false;

  const existing = cache[key] && typeof cache[key] === "object" ? { ...cache[key] } : {};
  const wrongList = Array.isArray(existing.wrong) ? existing.wrong.slice() : [];
  if (!wrongList.some(w => toFlat(stripOpt(w)) === wrongFlat)) {
    wrongList.push(cleanWrong);
  }
  existing.wrong = wrongList;

  // Clear wrong answer from rightanswer/correct unless Moodle verified a different one
  let cleared = false;
  if (existing.rightanswer && toFlat(stripOpt(existing.rightanswer)) === wrongFlat && !existing.verified) {
    delete existing.rightanswer;
    delete existing.ans;
    cleared = true;
  }
  if (Array.isArray(existing.correct) && !existing.verified) {
    const filtered = existing.correct.filter(c => toFlat(stripOpt(c)) !== wrongFlat);
    if (filtered.length !== existing.correct.length) {
      cleared = true;
      if (filtered.length > 0) existing.correct = filtered;
      else delete existing.correct;
    }
  }
  // Even if entry was marked verified earlier (e.g., ambiguous duplicate question), remove if it explicitly matched wrong
  if (existing.verified && existing.rightanswer && toFlat(stripOpt(existing.rightanswer)) === wrongFlat) {
    delete existing.verified;
    delete existing.rightanswer;
    delete existing.correct;
    cleared = true;
  }
  cache[key] = existing;
  return cleared;
}

// ================= MULTI-PROVIDER AI (GEMINI / GROQ / CEREBRAS / OPENROUTER / OLLAMA) =================
let gIdx = 0;
const groqRef = { v: 0 }, cerebrasRef = { v: 0 }, orRef = { v: 0 };
const keyCooldownUntil = new Map(); // key -> timestamp ms
let ollamaQueue = Promise.resolve();
let ollamaAlive = null; // null = unchecked, true/false = probed

function isKeyCooling(k) {
  const until = keyCooldownUntil.get(k) || 0;
  return Date.now() < until;
}
function coolKey(k, ms = 60000) {
  keyCooldownUntil.set(k, Date.now() + ms);
}

async function checkOllamaHealth() {
  if (!USE_OLLAMA) return false;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, {
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(5000) } : {})
    });
    if (!res.ok) { ollamaAlive = false; return false; }
    const data = await res.json().catch(() => ({}));
    const models = Array.isArray(data.models) ? data.models.map(m => m.name || m.model || "") : [];
    ollamaAlive = true;
    log(`Ollama online at ${OLLAMA_URL} | Models: ${models.join(", ") || OLLAMA_MODEL}`, { level: "ok" });
    return true;
  } catch (e) {
    ollamaAlive = false;
    log(`[OLLAMA WARN] Cannot reach Ollama at ${OLLAMA_URL}: ${formatErr(e)}`, { level: "warn" });
    return false;
  }
}

async function callGeminiOnce(key, model, prompt, useThinkingZero = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const genCfg = { temperature: 0, responseMimeType: "application/json" };
  if (useThinkingZero && /2\.5/i.test(model)) {
    genCfg.thinkingConfig = { thinkingBudget: 0 };
  }
  const res = await fetch(url, {
    method: "POST",
    ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(AI_TIMEOUT_MS) } : {}),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: genCfg
    })
  });
  return res;
}

async function callGemini(prompt) {
  if (GEMINI_KEYS.length === 0) throw new Error("No GEMINI_KEYS");
  const models = Array.from(new Set([GEMINI_MODEL, "gemini-2.5-flash-lite", "gemini-2.0-flash"].filter(Boolean)));
  let lastErr = "";

  for (let tries = 0; tries < GEMINI_KEYS.length; tries++) {
    const key = GEMINI_KEYS[gIdx++ % GEMINI_KEYS.length];
    if (GEMINI_KEYS.length > 1 && isKeyCooling(key)) {
      lastErr = "Gemini key cooling (429)";
      continue;
    }
    for (const model of models) {
      try {
        let res = await callGeminiOnce(key, model, prompt, true);
        // If API rejects thinkingConfig field on a specific model, retry once without it
        if (res.status === 400) {
          const errTxt = await res.text().catch(() => "");
          if (/thinking/i.test(errTxt)) {
            res = await callGeminiOnce(key, model, prompt, false);
          } else {
            lastErr = errTxt.slice(0, 120) || "HTTP 400";
            break;
          }
        }
        if (res.status === 429) {
          lastErr = `Gemini ${model} 429`;
          continue; // Try next fallback model or next key
        }
        if (res.status === 404) {
          lastErr = `Gemini ${model} 404`;
          continue;
        }
        const data = await res.json().catch(() => ({}));
        const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) return { provider: `Gemini(${model})`, text: txt };
        lastErr = data?.error?.message || `HTTP ${res.status}`;
      } catch (e) {
        lastErr = formatErr(e);
      }
    }
    if (/429/.test(lastErr)) coolKey(key, 45000);
  }
  throw new Error(`Gemini failed: ${lastErr}`);
}

async function callOpenAICompat(name, endpoint, model, keys, idxRef, prompt, extraHeaders = {}) {
  if (keys.length === 0) throw new Error(`No ${name} keys`);
  let lastErr = "";
  for (let tries = 0; tries < keys.length; tries++) {
    const key = keys[idxRef.v++ % keys.length];
    if (keys.length > 1 && isKeyCooling(key)) {
      lastErr = `${name} key cooling (429)`;
      continue;
    }
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(AI_TIMEOUT_MS) } : {}),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extraHeaders },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }]
        })
      });
      if (res.status === 429) {
        lastErr = `${name} 429`;
        coolKey(key, 45000);
        continue;
      }
      const data = await res.json().catch(() => ({}));
      const txt = data?.choices?.[0]?.message?.content;
      if (txt) return { provider: name, text: txt };
      lastErr = data?.error?.message || `HTTP ${res.status}`;
    } catch (e) {
      lastErr = formatErr(e);
    }
  }
  throw new Error(`${name} failed: ${lastErr}`);
}

function callOllama(prompt) {
  if (!USE_OLLAMA) return Promise.reject(new Error("Ollama is OFF"));
  // Serialize Ollama calls on CPU so parallel accounts/quizzes NEVER deadlock or OOM!
  const run = async () => {
    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: "POST",
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS) } : {}),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        prompt,
        format: "json",
        stream: false,
        keep_alive: "30m",
        options: { temperature: 0, num_ctx: 2048, num_predict: 160 }
      })
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.response) {
      ollamaAlive = true;
      return { provider: `Ollama(${OLLAMA_MODEL})`, text: data.response };
    }
    throw new Error("Ollama empty response");
  };
  const next = ollamaQueue.then(run, run);
  ollamaQueue = next.catch(() => {});
  return next;
}

async function callCloudAI(prompt) {
  const providers = [];
  if (GEMINI_KEYS.length) providers.push(() => callGemini(prompt));
  if (GROQ_KEYS.length) providers.push(() => callOpenAICompat("Groq", "https://api.groq.com/openai/v1/chat/completions", GROQ_MODEL, GROQ_KEYS, groqRef, prompt));
  if (CEREBRAS_KEYS.length) providers.push(() => callOpenAICompat("Cerebras", "https://api.cerebras.ai/v1/chat/completions", CEREBRAS_MODEL, CEREBRAS_KEYS, cerebrasRef, prompt));
  if (OPENROUTER_KEYS.length) providers.push(() => callOpenAICompat("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", OPENROUTER_MODEL, OPENROUTER_KEYS, orRef, prompt, { "HTTP-Referer": "https://github.com", "X-Title": "MoodleBot" }));
  if (providers.length === 0) throw new Error("No cloud API keys");

  const errs = [];
  for (const fn of providers) {
    try { return await fn(); } catch (e) { errs.push(e.message); }
  }
  throw new Error(errs.join(" | "));
}

async function callAnyAI(prompt) {
  const errs = [];
  if (hasCloudAPI()) {
    try { return await callCloudAI(prompt); } catch (e) { errs.push(e.message); }
  }
  if (USE_OLLAMA) {
    try { return await callOllama(prompt); } catch (e) { errs.push(e.message); }
  }
  if (!errs.length) throw new Error("No API keys provided and Ollama is OFF");
  throw new Error(errs.join(" | "));
}

function firstValidFallback(it) {
  const wrong = new Set(it.wrongIndices || []);
  for (let i = 0; i < it.o.length; i++) {
    if (!wrong.has(i)) return i;
  }
  return 0;
}

function buildSinglePrompt(items) {
  const list = items.map((it, i) => {
    const wrong = Array.isArray(it.wrongIndices) && it.wrongIndices.length > 0
      ? `\nDO NOT pick WRONG index(es): [${it.wrongIndices.join(", ")}]`
      : "";
    return `${i}: ${it.q}\nOptions: ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}${wrong}`;
  }).join("\n\n");
  return `Pick the single best 0-based option index for each question. Avoid any index marked WRONG. Return ONLY valid JSON: {"a":[...]} with exactly ${items.length} integers.\n\n${list}`;
}

function parseSingleIndices(raw, items) {
  const m = String(raw || "").match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : raw);
  const arr = Array.isArray(parsed.a) ? parsed.a : (Array.isArray(parsed) ? parsed : []);
  return items.map((it, i) => {
    const v = Number(arr[i]);
    const wrong = new Set(it.wrongIndices || []);
    if (Number.isInteger(v) && v >= 0 && v < it.o.length && (!wrong.has(v) || wrong.size >= it.o.length)) {
      return v;
    }
    return firstValidFallback(it);
  });
}

async function askAI(items) {
  // 1) Try Cloud APIs first with full batch (fast!)
  let cloudErr = null;
  if (hasCloudAPI()) {
    const prompt = buildSinglePrompt(items);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text: raw } = await callCloudAI(prompt);
        return parseSingleIndices(raw, items);
      } catch (e) {
        cloudErr = e;
        if (attempt < 2) await sleep(1000);
      }
    }
  }

  // 2) Fallback to Ollama (or Ollama-only mode) in fast 3-question chunks so CPU NEVER hangs!
  if (USE_OLLAMA) {
    const out = [];
    for (let i = 0; i < items.length; i += 3) {
      const sub = items.slice(i, i + 3);
      try {
        const { text: raw } = await callOllama(buildSinglePrompt(sub));
        out.push(...parseSingleIndices(raw, sub));
      } catch (oe) {
        log(`  [OLLAMA WARN] ${oe.message}`);
        sub.forEach(it => out.push(firstValidFallback(it)));
      }
    }
    return out;
  }

  throw cloudErr || new Error("No AI provider available");
}

function buildMultiPrompt(items) {
  const list = items.map((it, i) => {
    return `${i}: ${it.q}\nOptions (select ALL correct): ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}`;
  }).join("\n\n");
  return `For each multi-select question, pick ALL correct 0-based option indices. Return ONLY valid JSON: {"m":[[...],[...]]} with exactly ${items.length} arrays of integers.\n\n${list}`;
}

function parseMultiIndices(raw, items) {
  const m = String(raw || "").match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : raw);
  const arr = Array.isArray(parsed.m) ? parsed.m : (Array.isArray(parsed.a) ? parsed.a : []);
  return items.map((it, i) => {
    const sub = Array.isArray(arr[i]) ? arr[i] : [arr[i]];
    const valid = Array.from(new Set(sub.map(Number).filter(v => Number.isInteger(v) && v >= 0 && v < it.o.length)));
    return valid.length > 0 ? valid : [0];
  });
}

async function askAIMulti(items) {
  let cloudErr = null;
  if (hasCloudAPI()) {
    const prompt = buildMultiPrompt(items);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text: raw } = await callCloudAI(prompt);
        return parseMultiIndices(raw, items);
      } catch (e) {
        cloudErr = e;
        if (attempt < 2) await sleep(1000);
      }
    }
  }
  if (USE_OLLAMA) {
    const out = [];
    for (let i = 0; i < items.length; i += 2) {
      const sub = items.slice(i, i + 2);
      try {
        const { text: raw } = await callOllama(buildMultiPrompt(sub));
        out.push(...parseMultiIndices(raw, sub));
      } catch (oe) {
        log(`  [OLLAMA WARN] (multi) ${oe.message}`);
        sub.forEach(() => out.push([0]));
      }
    }
    return out;
  }
  throw cloudErr || new Error("No AI provider available");
}

// ================= MOODLE HTTP SESSION =================
class MoodleSession {
  constructor() {
    this.cookies = new Map();
    this.sesskey = "";
    this.username = "";
    this.password = "";
    this.fullName = "";
    this._loggedIn = false;
    this._relogging = false;
  }

  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  saveCookies(res) {
    const setCookies = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
    for (const c of setCookies) {
      const part = String(c).split(";")[0];
      const eq = part.indexOf("=");
      if (eq > 0) this.cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }

  async fetchWithRetry(curUrl, fetchOpts, labelUrl) {
    let lastErr = null;
    for (let attempt = 1; attempt <= FETCH_RETRIES; attempt++) {
      try {
        const headers = { ...fetchOpts.headers };
        if (attempt >= 2) headers.Connection = "close";
        const signal = (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function")
          ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
          : undefined;
        const res = await fetch(curUrl, { ...fetchOpts, headers, ...(signal ? { signal } : {}) });
        if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < FETCH_RETRIES) {
          try { await res.arrayBuffer(); } catch (_) {}
          const wait = 1200 * Math.pow(2, attempt - 1);
          log(`  [NET RETRY] HTTP ${res.status} on ${labelUrl.slice(0, 55)}... retrying in ${(wait / 1000).toFixed(1)}s (${attempt}/${FETCH_RETRIES})`);
          await sleep(wait);
          continue;
        }
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt < FETCH_RETRIES && isTransientNetErr(e)) {
          const wait = 1200 * Math.pow(2, attempt - 1);
          log(`  [NET RETRY] ${formatErr(e)} — retrying (${attempt}/${FETCH_RETRIES}) in ${(wait / 1000).toFixed(1)}s...`);
          await sleep(wait);
          continue;
        }
        throw new Error(formatErr(e), { cause: e });
      }
    }
    throw new Error(formatErr(lastErr));
  }

  async req(url, opts = {}) {
    let curUrl = url;
    let method = opts.method || "GET";
    let body = opts.body;
    let headers = { "User-Agent": "Mozilla/5.0 Chrome/124.0.0.0", ...(opts.headers || {}) };

    for (let redir = 0; redir < 8; redir++) {
      const h = { ...headers };
      const ck = this.cookieHeader();
      if (ck) h.Cookie = ck;
      const fetchOpts = { method, headers: h, redirect: "manual" };
      if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
        fetchOpts.body = body;
      }
      const res = await this.fetchWithRetry(curUrl, fetchOpts, curUrl);
      this.saveCookies(res);
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        curUrl = new URL(loc, curUrl).toString();
        if (res.status === 303 || (res.status === 302 && method === "POST")) {
          method = "GET";
          body = undefined;
          delete headers["Content-Type"];
        }
        continue;
      }
      if (
        this._loggedIn &&
        !opts.skipRelogin &&
        !this._relogging &&
        this.password &&
        /\/login\/index\.php/i.test(curUrl) &&
        !/\/login\/index\.php/i.test(url)
      ) {
        this._relogging = true;
        try {
          log("  [SESSION] Expired — re-logging in automatically...");
          await this.login(this.username, this.password);
        } finally {
          this._relogging = false;
        }
        return this.req(url, { ...opts, skipRelogin: true });
      }
      return { res, url: curUrl };
    }
    throw new Error("Too many redirects");
  }

  async getHtml(url, opts = {}) {
    const { res, url: finalUrl } = await this.req(url, opts);
    const html = await res.text();
    const sk = html.match(/"sesskey"\s*:\s*"([^"]+)"/) || html.match(/name="sesskey"[^>]*value="([^"]+)"/i);
    if (sk) this.sesskey = sk[1];
    return { status: res.status, url: finalUrl, html, $: cheerio.load(html) };
  }

  async postForm(url, params, opts = {}) {
    const { res, url: finalUrl } = await this.req(url, {
      ...opts,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(opts.headers || {}) },
      body: params.toString()
    });
    const html = await res.text();
    const sk = html.match(/"sesskey"\s*:\s*"([^"]+)"/) || html.match(/name="sesskey"[^>]*value="([^"]+)"/i);
    if (sk) this.sesskey = sk[1];
    return { status: res.status, url: finalUrl, html, $: cheerio.load(html) };
  }

  async login(username, password) {
    this.username = username;
    this.password = password;
    this._loggedIn = false;
    const lp = await this.getHtml(`${BASE_URL}/login/index.php`, { skipRelogin: true });
    const token = lp.$('input[name="logintoken"]').val() || "";
    const form = new URLSearchParams({ username, password });
    if (token) form.set("logintoken", String(token));
    const res = await this.postForm(`${BASE_URL}/login/index.php`, form, { skipRelogin: true });
    if (/\/login\/index\.php/i.test(res.url) || res.$('input[name="password"]').length > 0) {
      throw new Error("Login failed (check username/password)");
    }
    const fn = norm(res.$(".usertext, #user-menu-toggle .usertext, .logininfo a[href*='user/profile.php']").first().text());
    if (fn && !/dashboard|home|digital amhara/i.test(fn)) this.fullName = fn;
    this._loggedIn = true;
    return true;
  }

  async markDone(cmid) {
    if (!cmid || !this.sesskey) return false;
    try {
      const { res } = await this.req(
        `${BASE_URL}/lib/ajax/service.php?sesskey=${encodeURIComponent(this.sesskey)}&info=core_completion_update_activity_completion_status_manually`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([{
            index: 0,
            methodname: "core_completion_update_activity_completion_status_manually",
            args: { cmid: Number(cmid), completed: true }
          }])
        }
      );
      if (res.ok) return true;
    } catch (_) {}
    try {
      const body = new URLSearchParams({ id: String(cmid), completionstate: "1", sesskey: this.sesskey });
      await this.postForm(`${BASE_URL}/course/togglecompletion.php`, body);
      return true;
    } catch (_) {}
    return false;
  }
}

async function runPool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

function serializeForm($, $form) {
  const p = new URLSearchParams();
  $form.find("input, select, textarea").each((_, el) => {
    const $el = $(el);
    const name = $el.attr("name");
    if (!name || $el.prop("disabled")) return;
    const type = ($el.attr("type") || "").toLowerCase();
    if ((type === "checkbox" || type === "radio") && !$el.prop("checked")) return;
    if (type === "submit" || type === "button" || type === "image") return;
    p.append(name, $el.val() ?? "");
  });
  return p;
}

// ================= COURSE SCANNER =================
const isFinalQuizName = (name) => /\bfinal\b|final\s*(?:assessment|exam|quiz|test)|course\s*(?:exam|assessment|test)|comprehensive|summative/i.test(name || "");
const isSurveyQuizName = (name) => /survey|feedback|poll|questionnaire/i.test(name || "");

function isDone($, $el) {
  const btn = $el.find('button[data-action="toggle-manual-completion"]');
  if (btn.length) return btn.attr("data-toggletype") === "manual:undo";
  const txt = norm($el.find('[data-region="completion-info"], .completioninfo, .automatic-completion-conditions, .activity-completion').text());
  if (/To do|Not completed/i.test(txt)) return false;
  if (/\bDone\b|\bCompleted\b/i.test(txt)) return true;
  if ($el.find(".completion_complete, [data-value='1']").length > 0 && !/To do/i.test($el.text())) return true;
  return false;
}

function extractItems($, pageUrl) {
  const items = new Map();
  let cert = { found: false, open: false, href: "" };

  $("li.activity, .activity-item").each((_, li) => {
    const $li = $(li);
    const fullText = norm($li.text());
    const a = $li.find('a[href*="/mod/"][href*="/view.php"]').first();
    const isRestricted = $li.find(".availabilityinfo, .isrestricted").length > 0 || /not available unless|restricted/i.test(fullText) || $li.hasClass("dimmed");

    if (/\bcertificate\b/i.test(fullText)) {
      cert.found = true;
      if (a.length && a.attr("href") && !isRestricted) {
        cert.open = true;
        cert.href = new URL(a.attr("href"), pageUrl).toString();
      }
    }

    if (!a.length || !a.attr("href") || isRestricted) return;
    const href = new URL(a.attr("href"), pageUrl).toString().split("#")[0];
    if (!/\/mod\/[^/]+\/view\.php/i.test(href)) return;
    const cmid = new URL(href).searchParams.get("id") || "";
    const name = norm(a.text()) || "Activity";
    items.set(href, {
      href,
      cmid,
      name,
      done: isDone($, $li),
      isQuiz: /\/mod\/quiz\/view\.php/i.test(href) && !isSurveyQuizName(name),
      isFinal: /\/mod\/quiz\/view\.php/i.test(href) && isFinalQuizName(name),
      isCert: /\bcertificate\b/i.test(fullText)
    });
  });

  // Fallback to courseindex if main list is collapsed
  $(".courseindex-item, [data-for='cm']").each((_, ci) => {
    const $ci = $(ci);
    const a = $ci.find('a[href*="/mod/"][href*="/view.php"]').first();
    if (!a.length || !a.attr("href")) return;
    const href = new URL(a.attr("href"), pageUrl).toString().split("#")[0];
    if (items.has(href)) return;
    const done = $ci.find(".completion_complete, [data-value='1']").length > 0;
    const locked = $ci.find(".fa-lock, .icon[title*='Restricted']").length > 0;
    if (locked) return;
    const name = norm(a.text()) || "Activity";
    items.set(href, {
      href,
      cmid: new URL(href).searchParams.get("id") || "",
      name,
      done,
      isQuiz: /\/mod\/quiz\/view\.php/i.test(href) && !isSurveyQuizName(name),
      isFinal: /\/mod\/quiz\/view\.php/i.test(href) && isFinalQuizName(name),
      isCert: /\bcertificate\b/i.test(name)
    });
  });

  return { items: Array.from(items.values()), cert };
}

async function scanCourse(session, courseId) {
  const url = `${BASE_URL}/course/view.php?id=${courseId}`;
  let page = null;
  for (let a = 1; a <= 3; a++) {
    try {
      page = await session.getHtml(url);
      break;
    } catch (e) {
      if (a >= 3) throw e;
      log(`  [Course ${courseId}] Scan retry (${a}/3): ${formatErr(e)}`);
      await sleep(2000 * a);
    }
  }
  if (/\/login\/|\/enrol\//i.test(page.url)) return { ok: false, items: [], cert: { found: false, open: false, href: "" } };

  const all = new Map();
  let { items, cert } = extractItems(page.$, page.url);
  items.forEach(it => all.set(it.href, it));

  const secUrls = new Set();
  page.$('a[href*="/course/section.php?id="], a[href*="/course/view.php"]').each((_, a) => {
    try {
      const u = new URL(page.$(a).attr("href"), page.url);
      u.hash = "";
      if (u.pathname.includes("/course/section.php") && u.searchParams.get("id")) secUrls.add(u.toString());
      else if (u.pathname.includes("/course/view.php") && u.searchParams.get("id") === String(courseId) && u.searchParams.get("section")) secUrls.add(u.toString());
    } catch (_) {}
  });

  await runPool(Array.from(secUrls).slice(0, 30), EFFECTIVE_NOTE_CONC, async (su) => {
    try {
      const sp = await session.getHtml(su);
      const res = extractItems(sp.$, sp.url);
      res.items.forEach(it => { if (!all.has(it.href)) all.set(it.href, it); });
      if (res.cert.found) { cert.found = true; if (res.cert.open) { cert.open = true; cert.href = res.cert.href; } }
    } catch (_) {}
  });

  return { ok: true, items: Array.from(all.values()), cert };
}

// ================= COMPLETE NOTES =================
async function completeNote(session, note) {
  const deadline = Date.now() + 45000;
  try {
    const res = await session.getHtml(note.href);
    // Book chapters
    if (res.url.includes("/mod/book/view.php")) {
      const chs = new Set();
      res.$('a[href*="chapterid="]').each((_, a) => {
        try { chs.add(new URL(res.$(a).attr("href"), res.url).toString().split("#")[0]); } catch (_) {}
      });
      await runPool(Array.from(chs).slice(0, 20), EFFECTIVE_NOTE_CONC, async (cu) => { await session.getHtml(cu).catch(() => {}); });
    }
    // Lesson Next/Continue
    if (res.url.includes("/mod/lesson/view.php")) {
      let cur = res;
      for (let s = 0; s < 12 && cur && Date.now() < deadline; s++) {
        const $l = cur.$;
        const nf = $l("#region-main form").filter((_, f) => /next|continue|finish|end/i.test($l(f).text() + " " + $l(f).find("input[type=submit]").val())).first();
        if (nf.length) {
          const act = new URL(nf.attr("action") || cur.url, cur.url).toString();
          const p = serializeForm($l, nf);
          if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
          cur = await session.postForm(act, p).catch(() => null);
          continue;
        }
        const nl = $l("#region-main a").filter((_, a) => /next|continue|finish|end/i.test(norm($l(a).text()))).first();
        if (nl.length && nl.attr("href")) {
          cur = await session.getHtml(new URL(nl.attr("href"), cur.url).toString()).catch(() => null);
          continue;
        }
        break;
      }
    }
    if (note.cmid) await session.markDone(note.cmid);
  } catch (_) {}
}

// ================= QUIZ GRADE & REVIEW SELF-HEALING =================
function parseGradeInfo($) {
  const info = { score: null, max: null, percent: null, passScore: null, passPercent: DEFAULT_PASS_PERCENT };
  const mainText = norm($("#region-main").text());

  // Pass grade from quizinfo (e.g., "Grade to pass: 56.00 out of 70.00")
  const passM = mainText.match(/grade to pass\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)/i);
  if (passM) {
    info.passScore = parseFloat(passM[1]);
    const pMax = parseFloat(passM[2]);
    if (pMax > 0) info.passPercent = (info.passScore / pMax) * 100;
  }

  // Review summary table ("Grade: 52.00 out of 70.00 (74.29%)")
  $("table.quizreviewsummary tr").each((_, tr) => {
    const th = norm($(tr).find("th").text());
    if (!/^grade|marks$/i.test(th)) return;
    const td = norm($(tr).find("td").text());
    const m = td.match(/(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)(?:\s*\(\s*(\d+(?:\.\d+)?)\s*%\s*\))?/i);
    if (m) {
      info.score = parseFloat(m[1]);
      info.max = parseFloat(m[2]);
      info.percent = m[3] ? parseFloat(m[3]) : (info.max > 0 ? (info.score / info.max) * 100 : null);
    }
  });

  // View page ("Your final grade for this quiz is 52.00/70.00" or "Highest grade: 52.00 / 70.00")
  if (info.score === null) {
    const fgM = mainText.match(/(?:final grade|highest grade)[^0-9]{0,30}(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)/i);
    if (fgM) {
      info.score = parseFloat(fgM[1]);
      info.max = parseFloat(fgM[2]);
      if (info.max > 0) info.percent = (info.score / info.max) * 100;
    }
  }

  // Attempt summary table fallback (take best attempt score)
  if (info.score === null) {
    $("table.quizattemptsummary tbody tr").each((_, tr) => {
      const txt = norm($(tr).text());
      const m = txt.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
      if (m) {
        const sc = parseFloat(m[1]);
        const mx = parseFloat(m[2]);
        if (mx > 0 && (info.score === null || sc > info.score)) {
          info.score = sc;
          info.max = mx;
          info.percent = (sc / mx) * 100;
        }
      }
    });
  }

  return info;
}

function getReviewLinks($, pageUrl) {
  const links = [];
  const seen = new Set();
  $('a[href*="/mod/quiz/review.php"]').each((_, a) => {
    const raw = $(a).attr("href");
    if (!raw) return;
    try {
      const u = new URL(raw, pageUrl);
      u.hash = "";
      const s = u.toString();
      if (!seen.has(s)) { seen.add(s); links.push(s); }
    } catch (_) {}
  });
  return links;
}

async function learnFromReviewPage(session, reviewInput, cache) {
  const summary = { grade: null, learnedRight: 0, verifiedSelected: 0, markedWrong: 0, sawFeedback: false };
  try {
    let page = typeof reviewInput === "string" ? await session.getHtml(reviewInput) : reviewInput;
    if (!page || !page.$ || !/\/mod\/quiz\/review\.php/i.test(page.url)) return summary;

    // Prefer showall=1 so we inspect ALL 70 questions on a single page
    const showAllLink = page.$('a[href*="showall=1"]').first();
    if (showAllLink.length && showAllLink.attr("href")) {
      try {
        const allUrl = new URL(showAllLink.attr("href"), page.url).toString();
        const allPage = await session.getHtml(allUrl);
        if (allPage && allPage.$ && allPage.$(".que").length >= page.$(".que").length) {
          page = allPage;
        }
      } catch (_) {}
    } else if (!page.url.includes("showall=1")) {
      try {
        const u = new URL(page.url);
        u.searchParams.set("showall", "1");
        u.searchParams.delete("page");
        const allPage = await session.getHtml(u.toString());
        if (allPage && allPage.$ && allPage.$(".que").length >= page.$(".que").length) {
          page = allPage;
        }
      } catch (_) {}
    }

    summary.grade = parseGradeInfo(page.$);

    const visitedUrls = new Set();
    let cur = page;
    for (let rp = 0; rp < 15 && cur && cur.$; rp++) {
      if (visitedUrls.has(cur.url)) break;
      visitedUrls.add(cur.url);
      const $ = cur.$;

      $(".que").each((_, qEl) => {
        const $q = $(qEl);
        const qText = norm($q.find(".qtext").text());
        if (!qText) return;

        const isCorrect = $q.hasClass("correct");
        const isIncorrect = $q.hasClass("incorrect") || $q.hasClass("notanswered");
        const isPartial = $q.hasClass("partiallycorrect");
        if (isCorrect || isIncorrect || isPartial) summary.sawFeedback = true;

        // Gather radio options & checked selection
        const radios = $q.find('input[type="radio"]');
        const checkboxes = $q.find('input[type="checkbox"]').filter((__, el) => {
          const nm = String($(el).attr("name") || "");
          return nm && !/flagged/i.test(nm);
        });

        let selectedRadioText = "";
        const radioOpts = [];
        radios.each((__, r) => {
          const $r = $(r);
          const id = $r.attr("id");
          let lbl = id ? norm($q.find(`label[for="${id}"]`).text()) : "";
          if (!lbl) lbl = norm($r.parent().text());
          radioOpts.push(lbl);
          if ($r.attr("checked") !== undefined || $r.is(":checked")) {
            selectedRadioText = lbl;
          }
        });

        const selectedChkTexts = [];
        const chkOpts = [];
        checkboxes.each((__, c) => {
          const $c = $(c);
          const id = $c.attr("id");
          let lbl = id ? norm($q.find(`label[for="${id}"]`).text()) : "";
          if (!lbl) lbl = norm($c.parent().text());
          chkOpts.push(lbl);
          if ($c.attr("checked") !== undefined || $c.is(":checked")) {
            selectedChkTexts.push(lbl);
          }
        });

        // 1) Moodle explicitly shows .rightanswer -> LOCK into verified cache!
        const rightRaw = norm($q.find(".rightanswer").first().text());
        if (rightRaw) {
          summary.sawFeedback = true;
          const cleaned = cleanRightAnswerText(rightRaw);
          if (cleaned) {
            if (radios.length > 0) {
              const rFlats = radioOpts.map(o => toFlat(stripOpt(o)));
              const mIdx = matchOptIndex(rFlats, cleaned);
              storeCache(cache, qText, mIdx >= 0 ? radioOpts[mIdx] : cleaned, true);
              summary.learnedRight++;
              return;
            } else if (checkboxes.length > 0) {
              const cFlat = toFlat(cleaned);
              const matched = chkOpts.filter(o => {
                const of = toFlat(stripOpt(o));
                return of && cFlat.includes(of);
              });
              if (matched.length > 0) {
                storeMultiCache(cache, qText, matched, true);
                summary.learnedRight++;
                return;
              }
            }
            storeCache(cache, qText, cleaned, true);
            summary.learnedRight++;
            return;
          }
        }

        // 2) No .rightanswer text, but Moodle marked question .correct -> LOCK selected answer!
        if (isCorrect) {
          if (radios.length > 0 && selectedRadioText) {
            storeCache(cache, qText, selectedRadioText, true);
            summary.verifiedSelected++;
          } else if (checkboxes.length > 0 && selectedChkTexts.length > 0) {
            storeMultiCache(cache, qText, selectedChkTexts, true);
            summary.verifiedSelected++;
          }
        } else if (isIncorrect) {
          // 3) Moodle marked question .incorrect -> blacklist wrong choice so retry avoids it!
          if (radios.length > 0 && selectedRadioText) {
            markWrongAnswer(cache, qText, selectedRadioText);
            summary.markedWrong++;
          }
        }
      });

      // If not already showall=1, follow next review page link
      if (cur.url.includes("showall=1")) break;
      const nextA = $('a.mod_quiz-next-nav, a[href*="review.php"][href*="page="]').filter((_, a) => /next/i.test(norm($(a).text())) || $(a).hasClass("mod_quiz-next-nav")).first();
      if (nextA.length && nextA.attr("href")) {
        const nu = new URL(nextA.attr("href"), cur.url).toString();
        if (visitedUrls.has(nu)) break;
        cur = await session.getHtml(nu).catch(() => null);
      } else {
        break;
      }
    }
  } catch (e) {
    log(`  [REVIEW WARN] ${formatErr(e)}`);
  }
  return summary;
}

// ================= SOLVE QUIZ =================
function isNoMoreAttemptsText(txt) {
  return /no more attempts are allowed|maximum number of attempts|quiz is closed|not allowed to attempt/i.test(txt || "");
}

async function solveQuiz(session, quiz, cache, stats, opts = {}) {
  const { allowReattempt = false, forceAiForUnverified = false } = opts;
  const intro = await session.getHtml(quiz.href);
  let $ = intro.$;
  let url = intro.url;
  const mainText = norm($("#region-main").text());

  // Always learn from any existing review links BEFORE re-attempting!
  const existingReviews = getReviewLinks($, url);
  if (allowReattempt && existingReviews.length > 0) {
    for (const rLink of existingReviews.slice(-2)) {
      const rv = await learnFromReviewPage(session, rLink, cache);
      if (rv.learnedRight || rv.verifiedSelected || rv.markedWrong) {
        log(`  [LEARN] ${quiz.name}: +${rv.learnedRight} right, +${rv.verifiedSelected} verified, -${rv.markedWrong} wrong cleared`);
      }
    }
    saveCache(cache);
  }

  // Start or continue attempt
  let attemptPage = null;
  const contLink = $('a[href*="/mod/quiz/attempt.php"]').first();
  if (contLink.length) {
    attemptPage = await session.getHtml(new URL(contLink.attr("href"), url).toString());
  } else {
    if (isNoMoreAttemptsText(mainText)) {
      log(`  [QUIZ BLOCKED] ${quiz.name}: No more attempts allowed.`);
      return { attempted: false, blocked: true, grade: parseGradeInfo($), sawFeedback: false };
    }
    const startForm = $('form[action*="startattempt.php"]').first();
    if (!startForm.length) {
      return { attempted: false, blocked: true, grade: parseGradeInfo($), sawFeedback: false };
    }
    if (!allowReattempt && /re-?attempt quiz/i.test(mainText)) {
      return { attempted: false, blocked: false, grade: parseGradeInfo($), sawFeedback: false };
    }
    const act = new URL(startForm.attr("action"), url).toString();
    const p = serializeForm($, startForm);
    const submitBtn = startForm.find('input[name="submitbutton"], button[name="submitbutton"]').first();
    if (submitBtn.length) p.set("submitbutton", submitBtn.val() || "Start attempt");
    if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
    attemptPage = await session.postForm(act, p);

    // Handle optional preflight confirmation dialog after startattempt.php
    if (attemptPage && attemptPage.$ && attemptPage.$('form[action*="startattempt.php"]').length && attemptPage.$("#responseform").length === 0) {
      const pf = attemptPage.$('form[action*="startattempt.php"]').first();
      const pact = new URL(pf.attr("action"), attemptPage.url).toString();
      const pp = serializeForm(attemptPage.$, pf);
      const pbtn = pf.find('input[name="submitbutton"], button[name="submitbutton"]').first();
      if (pbtn.length) pp.set("submitbutton", pbtn.val() || "Start attempt");
      if (session.sesskey && !pp.get("sesskey")) pp.set("sesskey", session.sesskey);
      attemptPage = await session.postForm(pact, pp);
    }
  }

  let prevSig = "";
  const aiBatchSize = hasCloudAPI() ? 15 : 3;

  // Support up to 120 quiz pages (handles 70-question 1-per-page final exams!)
  for (let pageNum = 0; pageNum < 120; pageNum++) {
    if (pageNum > 0 && pageNum % 10 === 0) log(`  [${quiz.name}] Page ${pageNum + 1}...`);
    if (!attemptPage || /summary\.php|review\.php/i.test(attemptPage.url)) break;
    $ = attemptPage.$;
    url = attemptPage.url;
    const form = $("#responseform").first();
    if (!form.length) break;

    const sig = `${url}|${$('input[name="thispage"]').val() || ""}`;
    if (sig === prevSig) break;
    prevSig = sig;

    const params = serializeForm($, form);
    const radioQs = [];
    const uncachedRadio = [];
    const chkQs = [];
    const uncachedChk = [];

    $(".que").each((_, qEl) => {
      const $q = $(qEl);
      const qText = norm($q.find(".qtext").text());
      if (!qText) return;

      const radios = $q.find('input[type="radio"]');
      if (radios.length > 0) {
        const opts = [];
        const vals = [];
        const name = radios.first().attr("name");
        radios.each((__, r) => {
          const $r = $(r);
          const id = $r.attr("id");
          let lbl = id ? norm($q.find(`label[for="${id}"]`).text()) : "";
          if (!lbl) lbl = norm($r.parent().text());
          opts.push(lbl);
          vals.push($r.val());
        });
        const info = lookupCacheInfo(cache, qText, opts);
        const bypassUnverified = forceAiForUnverified && hasAnyAI() && !info.verified;
        const chosenIdx = (!bypassUnverified && info.idx >= 0) ? info.idx : -1;
        const item = { q: qText, o: opts, vals, name, idx: chosenIdx, wrongIndices: info.wrongIndices, wasVerified: info.verified };
        radioQs.push(item);
        if (chosenIdx >= 0) stats.cacheHits++;
        else uncachedRadio.push(item);
        return;
      }

      const checkboxes = $q.find('input[type="checkbox"]').filter((__, el) => {
        const nm = String($(el).attr("name") || "");
        return nm && !/flagged/i.test(nm);
      });
      if (checkboxes.length > 0) {
        const opts = [];
        const names = [];
        const vals = [];
        checkboxes.each((__, c) => {
          const $c = $(c);
          const id = $c.attr("id");
          let lbl = id ? norm($q.find(`label[for="${id}"]`).text()) : "";
          if (!lbl) lbl = norm($c.parent().text());
          opts.push(lbl);
          names.push($c.attr("name"));
          vals.push($c.val() || "1");
        });
        const info = lookupCacheInfo(cache, qText, opts);
        const bypassUnverified = forceAiForUnverified && hasAnyAI() && !info.verified;
        const chosenIdxs = (!bypassUnverified && info.idxs.length > 0) ? info.idxs : [];
        const item = { q: qText, o: opts, names, vals, idxs: chosenIdxs };
        chkQs.push(item);
        if (chosenIdxs.length > 0) stats.cacheHits++;
        else uncachedChk.push(item);
      }
    });

    if (uncachedRadio.length > 0) {
      for (let i = 0; i < uncachedRadio.length; i += aiBatchSize) {
        const batch = uncachedRadio.slice(i, i + aiBatchSize);
        try {
          const idxs = await askAI(batch);
          batch.forEach((it, bi) => {
            it.idx = idxs[bi];
            storeCache(cache, it.q, it.o[it.idx], false);
          });
          stats.aiCalls++;
        } catch (e) {
          log(`  [AI WARN] ${e.message}`);
          batch.forEach(it => { it.idx = firstValidFallback(it); });
        }
      }
    }

    if (uncachedChk.length > 0) {
      for (let i = 0; i < uncachedChk.length; i += aiBatchSize) {
        const batch = uncachedChk.slice(i, i + aiBatchSize);
        try {
          const idxsArr = await askAIMulti(batch);
          batch.forEach((it, bi) => {
            it.idxs = idxsArr[bi];
            storeMultiCache(cache, it.q, it.idxs.map(idx => it.o[idx]), false);
          });
          stats.aiCalls++;
        } catch (e) {
          log(`  [AI WARN] (multi) ${e.message}`);
          batch.forEach(it => { it.idxs = [0]; });
        }
      }
    }

    for (const it of radioQs) {
      if (it.name && it.idx >= 0 && it.vals[it.idx] !== undefined) {
        params.set(it.name, it.vals[it.idx]);
      }
    }
    for (const it of chkQs) {
      for (const nm of it.names) params.delete(nm);
      for (const idx of it.idxs) {
        if (it.names[idx]) params.set(it.names[idx], it.vals[idx]);
      }
    }

    const nextBtn = form.find('input[name="next"], button[name="next"]').first();
    if (nextBtn.length) params.set("next", nextBtn.val() || "Next page");
    const act = new URL(form.attr("action") || url, url).toString();
    attemptPage = await session.postForm(act, params);
  }

  // Finish & submit on summary.php
  let finishPage = attemptPage;
  if (attemptPage && /summary\.php/i.test(attemptPage.url)) {
    const $s = attemptPage.$;
    let finForm = $s('form[action*="processattempt.php"]').filter((_, f) => {
      return $s(f).find('input[name="finishattempt"]').length > 0 || /submit all and finish/i.test($s(f).text());
    }).first();
    if (!finForm.length) finForm = $s('form[action*="processattempt.php"]').last();
    if (finForm.length) {
      const act = new URL(finForm.attr("action"), attemptPage.url).toString();
      const p = serializeForm($s, finForm);
      p.set("finishattempt", "1");
      if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
      finishPage = await session.postForm(act, p);
      stats.quizzesDone++;
    }
  }

  // Learn from review page immediately after submitting!
  let reviewSummary = { grade: null, learnedRight: 0, verifiedSelected: 0, markedWrong: 0, sawFeedback: false };
  if (finishPage && /\/mod\/quiz\/review\.php/i.test(finishPage.url)) {
    reviewSummary = await learnFromReviewPage(session, finishPage, cache);
  } else {
    const postIntro = await session.getHtml(quiz.href).catch(() => null);
    if (postIntro && postIntro.$) {
      const revLinks = getReviewLinks(postIntro.$, postIntro.url);
      if (revLinks.length > 0) {
        reviewSummary = await learnFromReviewPage(session, revLinks[revLinks.length - 1], cache);
      } else {
        reviewSummary.grade = parseGradeInfo(postIntro.$);
      }
    }
  }

  if (reviewSummary.grade && reviewSummary.grade.score !== null) {
    const g = reviewSummary.grade;
    log(`  [SCORE] ${quiz.name}: ${g.score.toFixed(1)}/${g.max.toFixed(1)} (${g.percent.toFixed(1)}%) | Pass: ${g.passPercent.toFixed(0)}%`);
  }
  if (reviewSummary.learnedRight || reviewSummary.verifiedSelected || reviewSummary.markedWrong) {
    log(`  [SELF-HEAL] ${quiz.name}: +${reviewSummary.learnedRight} right, +${reviewSummary.verifiedSelected} verified, -${reviewSummary.markedWrong} wrong cleared`);
  }

  saveCache(cache);
  return { attempted: true, blocked: false, grade: reviewSummary.grade, sawFeedback: reviewSummary.sawFeedback };
}

// ================= CERTIFICATE DOWNLOADER (PDF + PNG) =================
const safeName = (s) => String(s || "").replace(/@.*/, "").replace(/[^a-zA-Z0-9\u1200-\u137F_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "Student";
const courseTag = (id) => ({ "2": "Course1", "3": "Course2", "4": "Course3" }[String(id)] || `Course${id}`);

async function fetchPdf(session, url, method = "GET", body = null) {
  const m = String(method || "GET").toUpperCase();
  const opts = { method: m };
  if (body && m !== "GET" && m !== "HEAD") {
    opts.headers = { "Content-Type": "application/x-www-form-urlencoded" };
    opts.body = body;
  }
  const { res, url: finalUrl } = await session.req(url, opts);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  const isPdf = ct.includes("application/pdf") || (buf.length > 100 && buf.subarray(0, 4).toString("ascii") === "%PDF");
  return { isPdf, buf, url: finalUrl, html: isPdf ? "" : buf.toString("utf8") };
}


// ================= TELEGRAM LIVE PROGRESS & AUTO-DELIVERY (OLD PERSONAL BOT) =================
let TG_LIVE_MSG_ID = TG_INIT_MSG_ID;
let TG_LAST_EDIT_AT = 0;
let TG_LAST_TEXT = "";
let TG_LIVE_LOCK = Promise.resolve();
let TG_RUN_COURSES = [];

function extractCodeTag(username) {
  const s = String(username || "").trim();
  const m = s.match(/motta_sec(\d+)_/i);
  if (m) return m[1];
  return s.replace(/@.*/, "").replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 32) || "student";
}

function tgEscape(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function makeProgressBar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round((p / 100) * width);
  return "🟩".repeat(filled) + "⬜".repeat(Math.max(0, width - filled)) + ` <b>${p}%</b>`;
}

function computeOverallProgress() {
  if (!RUN_ACCOUNTS.length) return 0;
  let sum = 0;
  for (const a of RUN_ACCOUNTS) {
    if (a.status === "success" || a.status === "warning" || a.status === "error") sum += 100;
    else sum += Math.max(0, Math.min(99, Number(a.progress) || 0));
  }
  return Math.round(sum / RUN_ACCOUNTS.length);
}

function buildLiveProgressText(state = "running") {
  const total = RUN_ACCOUNTS.length;
  const doneOk = RUN_ACCOUNTS.filter(a => a.status === "success").length;
  const doneWarn = RUN_ACCOUNTS.filter(a => a.status === "warning").length;
  const doneErr = RUN_ACCOUNTS.filter(a => a.status === "error").length;
  const running = RUN_ACCOUNTS.filter(a => a.status === "running");
  const queued = RUN_ACCOUNTS.filter(a => a.status === "queued").length;
  const finished = doneOk + doneWarn + doneErr;
  const pct = state === "completed" ? 100 : computeOverallProgress();
  const elapsed = formatDur(Date.now() - Date.parse(RUN_STARTED_AT));

  const headerIcon = state === "completed" ? "✅" : (state === "error" ? "❌" : "⚡");
  const headerTitle = state === "completed"
    ? "ተጠናቋል (Completed)"
    : (state === "error" ? "በስህተት ቆሟል (Error)" : "በመሥራት ላይ (Live Progress)");

  const lines = [
    `${headerIcon} <b>ORVIX Bot — ${headerTitle}</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `📊 ${makeProgressBar(pct)}`,
    `👥 ጠቅላላ: <b>${total}</b> | ✅ <b>${doneOk}</b>${doneWarn ? ` | ⚠️ <b>${doneWarn}</b>` : ""}${doneErr ? ` | ❌ <b>${doneErr}</b>` : ""}${running.length ? ` | 🏃 <b>${running.length}</b>` : ""}${queued ? ` | ⏳ <b>${queued}</b>` : ""}`,
    `📚 Courses: <code>${tgEscape(TG_RUN_COURSES.join(",") || "2,3,4")}</code> | ⏱ <b>${elapsed}</b>${RUN_NUMBER ? ` | #${RUN_NUMBER}` : ""}`,
    ``
  ];

  if (running.length > 0 && state === "running") {
    lines.push(`<b>🏃 አሁን እየሠሩ ያሉ (${running.length})፦</b>`);
    for (const a of running.slice(0, 6)) {
      const code = extractCodeTag(a.user);
      const nm = a.fullName ? ` ${tgEscape(a.fullName.split(" ").slice(0, 2).join(" "))}` : "";
      const ap = Math.max(1, Math.min(99, Math.round(Number(a.progress) || 5)));
      const ph = tgEscape(a.phase || "Working...");
      lines.push(`• <code>${tgEscape(code)}</code>${nm} — <b>${ap}%</b>\n   └ <i>${ph}</i>`);
    }
    lines.push(``);
  }

  const finList = RUN_ACCOUNTS.filter(a => a.status === "success" || a.status === "warning" || a.status === "error");
  if (finList.length > 0) {
    lines.push(`<b>📋 ውጤቶች (${finished}/${total})፦</b>`);
    const showList = state === "completed" ? finList.slice(0, 18) : finList.slice(-6);
    for (const a of showList) {
      const ic = a.status === "success" ? "✅" : (a.status === "warning" ? "⚠️" : "❌");
      const code = extractCodeTag(a.user);
      const nm = a.fullName ? ` ${tgEscape(a.fullName.split(" ").slice(0, 2).join(" "))}` : "";
      const cBadges = Object.entries(a.certs || {}).map(([c, v]) => `C${c}:${v}`).join(" ");
      let row = `${ic} <code>${tgEscape(code)}</code>${nm}${cBadges ? ` (${tgEscape(cBadges)})` : ""}`;
      if (a.failReason && a.status !== "success") {
        row += `\n   └ <i>${tgEscape(String(a.failReason).slice(0, 75))}</i>`;
      }
      lines.push(row);
    }
    if (finList.length > showList.length) {
      lines.push(`<i>... +${finList.length - showList.length} more</i>`);
    }
  }

  const updTime = new Date().toISOString().slice(11, 19);
  lines.push(`\n🕒 <i>Updated: ${updTime} UTC</i>`);
  return lines.join("\n").slice(0, 3950);
}

function buildLiveReplyMarkup(state = "running") {
  if (state === "running") {
    return {
      inline_keyboard: [[
        { text: "🔄 አድስ (Refresh)", callback_data: "ctl_status" },
        { text: "⛔ አቁም (Stop)", callback_data: "ctl_stop" }
      ]]
    };
  }
  const hasFailed = RUN_ACCOUNTS.some(a => a.status === "warning" || a.status === "error");
  const row = [{ text: "🚀 ሌላ ሥራ (Run)", callback_data: "ctl_prompt_run" }];
  if (hasFailed) row.push({ text: "🔄 የወደቁትን ድገም", callback_data: "ctl_retry" });
  return { inline_keyboard: [row] };
}

async function tgApiJson(method, payload, timeoutMs = 15000) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID) return { ok: false };
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      body: JSON.stringify(payload)
    });
    return await res.json().catch(() => ({ ok: false }));
  } catch (_) {
    return { ok: false };
  }
}

function tgUpdateLiveProgress(state = "running", force = false) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID) return Promise.resolve();
  const now = Date.now();
  if (!force && (now - TG_LAST_EDIT_AT) < 9000) return Promise.resolve();
  TG_LAST_EDIT_AT = now;

  TG_LIVE_LOCK = TG_LIVE_LOCK.then(async () => {
    const text = buildLiveProgressText(state);
    if (!force && text === TG_LAST_TEXT) return;
    const reply_markup = buildLiveReplyMarkup(state);

    if (TG_LIVE_MSG_ID > 0) {
      const r = await tgApiJson("editMessageText", {
        chat_id: TG_ADMIN_ID,
        message_id: TG_LIVE_MSG_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup
      });
      if (r && r.ok) {
        TG_LAST_TEXT = text;
        return;
      }
      if (r && /not modified/i.test(String(r.description || ""))) {
        TG_LAST_TEXT = text;
        return;
      }
    }

    const sent = await tgApiJson("sendMessage", {
      chat_id: TG_ADMIN_ID,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup
    });
    if (sent && sent.ok && sent.result && sent.result.message_id) {
      TG_LIVE_MSG_ID = sent.result.message_id;
      TG_LAST_TEXT = text;
    }
  }).catch(() => {});

  return TG_LIVE_LOCK;
}

let TG_DELIVERY_QUEUE = Promise.resolve();

async function tgSendFile(endpoint, fieldName, filePath, mimeType, caption, replyMarkup = null) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID || !filePath || !fs.existsSync(filePath)) return false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const buf = fs.readFileSync(filePath);
      const form = new FormData();
      form.append("chat_id", TG_ADMIN_ID);
      form.append("caption", caption);
      form.append("parse_mode", "HTML");
      if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
      form.append(fieldName, new Blob([buf], { type: mimeType }), path.basename(filePath));

      const res = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/${endpoint}`, {
        method: "POST",
        ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(45000) } : {}),
        body: form
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        log(`  [TG SENT] ${endpoint} -> ${path.basename(filePath)}`, { level: "ok" });
        return true;
      }
      if (attempt < 2) { await sleep(1500); continue; }
      log(`  [TG WARN] ${endpoint} failed: ${data.description || "HTTP " + res.status}`, { level: "warn" });
      return false;
    } catch (e) {
      if (attempt < 2) { await sleep(1500); continue; }
      log(`  [TG WARN] ${endpoint} error: ${formatErr(e)}`, { level: "warn" });
      return false;
    }
  }
  return false;
}

function tgSendStudentSummary(acct) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID || !acct) return Promise.resolve();

  // Strictly serialize delivery per student so even when multiple students run in parallel,
  // Student 1's Course 1 -> Course 2 -> Course 3 arrive consecutively, THEN Student 2's!
  const job = async () => {
    const codeTag = extractCodeTag(acct.user);
    const studentLabel = acct.fullName
      ? `${tgEscape(acct.fullName)} (<code>${tgEscape(codeTag)}</code>)`
      : `<code>${tgEscape(codeTag)}</code>`;

    const batch = Array.isArray(acct.pendingTgCerts) ? acct.pendingTgCerts.slice() : [];
    batch.sort((a, b) => (Number(a.courseId) || 99) - (Number(b.courseId) || 99));

    if (batch.length > 0) {
      const pdfBtn = {
        inline_keyboard: [[
          { text: `📄 PDF ላክ (${codeTag})`, callback_data: `ctl_pdf:${codeTag}` }
        ]]
      };
      // 1) Send ONLY PNG images for this student back-to-back in exact Course 1 -> 2 -> 3 order
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        const isLast = i === batch.length - 1;
        if (item.pngPath && fs.existsSync(item.pngPath)) {
          await tgSendFile(
            "sendPhoto",
            "photo",
            item.pngPath,
            "image/png",
            `🖼 <b>${tgEscape(item.cLabel)}</b>\n👤 ${studentLabel}`,
            (!TG_SEND_PDF && isLast) ? pdfBtn : null
          );
        }
      }
      // 2) Send PDFs ONLY if explicitly requested via TG_SEND_PDF=true (default: OFF!)
      if (TG_SEND_PDF) {
        for (const item of batch) {
          if (item.pdfPath && fs.existsSync(item.pdfPath)) {
            await tgSendFile(
              "sendDocument",
              "document",
              item.pdfPath,
              "application/pdf",
              `📄 <b>${tgEscape(item.cLabel)} (PDF)</b>\n👤 ${studentLabel}`
            );
          }
        }
      }
    }

    // 3) If student had an error or locked course, send compact warning right after their batch
    if (acct.status === "error" || acct.status === "warning") {
      const certsStr = Object.entries(acct.certs || {}).map(([c, v]) => `C${c}: <b>${tgEscape(v)}</b>`).join(" | ") || "N/A";
      const statusIcon = acct.status === "warning" ? "⚠️" : "❌";
      let text =
        `${statusIcon} <b>ማስጠንቀቂያ — ኮድ ${tgEscape(codeTag)}</b>\n` +
        `👤 ${studentLabel}\n` +
        `📚 ${certsStr}\n` +
        `⏱ ${formatDur(acct.durationMs)}`;
      if (acct.failReason) text += `\n🔎 <i>${tgEscape(acct.failReason)}</i>`;
      await tgApiJson("sendMessage", { chat_id: TG_ADMIN_ID, text, parse_mode: "HTML" });
    }

    await tgUpdateLiveProgress("running", true);
  };

  TG_DELIVERY_QUEUE = TG_DELIVERY_QUEUE.then(job, job).catch(() => {});
  return TG_DELIVERY_QUEUE;
}

async function downloadCert(session, href, courseId) {
  if (!href) return { pdf: null, png: null, warn: "Missing certificate URL" };
  try {
    let r = await fetchPdf(session, href);
    if (!r.isPdf && r.html) {
      const $ = cheerio.load(r.html);
      const form = $("#region-main form").filter((_, f) => /cert|download|issue/i.test(($(f).attr("action") || "") + " " + $(f).text())).first();
      if (form.length) {
        const act = new URL(form.attr("action") || r.url, r.url).toString();
        const method = String(form.attr("method") || "POST").toUpperCase();
        const p = serializeForm($, form);
        if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
        if (method === "GET" || method === "HEAD") {
          const u = new URL(act);
          for (const [k, v] of p.entries()) u.searchParams.set(k, v);
          r = await fetchPdf(session, u.toString(), "GET", null);
        } else {
          r = await fetchPdf(session, act, method, p.toString());
        }
      }
      if (!r.isPdf) {
        const a = $('#region-main a[href*="downloadown=1"], #region-main a[href*="action=get"], #region-main a[href*=".pdf"]').first();
        if (a.length && a.attr("href")) r = await fetchPdf(session, new URL(a.attr("href"), r.url).toString());
      }
      if (!r.isPdf && /customcert\/view\.php/i.test(href)) {
        const u = new URL(href); u.searchParams.set("downloadown", "1");
        r = await fetchPdf(session, u.toString());
      }
    }
    if (r.isPdf) {
      fs.mkdirSync(CERT_DIR, { recursive: true });
      const nm = session.fullName ? `${safeName(session.fullName)}_${safeName(session.username)}` : safeName(session.username);
      const baseFn = `${nm}_${courseTag(courseId)}`;
      const pdfRel = `certificates/${baseFn}.pdf`;
      const pngRel = `certificates/${baseFn}.png`;
      const pdfPath = path.join(CERT_DIR, `${baseFn}.pdf`);
      const pngPrefix = path.join(CERT_DIR, baseFn);
      fs.writeFileSync(pdfPath, r.buf);
      log(`  [CERT PDF SAVED] ${pdfRel} (${(r.buf.length / 1024).toFixed(1)} KB)`);

      const curAcct = getCurrentAcct();
      if (curAcct && !curAcct.files.includes(pdfRel)) curAcct.files.push(pdfRel);

      let savedPng = null;
      try {
        execSync(`pdftoppm -png -r 180 -singlefile "${pdfPath}" "${pngPrefix}"`, { stdio: "pipe" });
        if (fs.existsSync(`${pngPrefix}.png`)) {
          const imgSize = (fs.statSync(`${pngPrefix}.png`).size / 1024).toFixed(1);
          log(`  [CERT IMAGE SAVED] ${pngRel} (${imgSize} KB)`);
          savedPng = pngRel;
          if (curAcct && !curAcct.files.includes(pngRel)) curAcct.files.push(pngRel);
        }
      } catch (imgErr) {
        log(`  [CERT IMG WARN] Could not convert PDF to PNG: ${(imgErr.message || "").slice(0, 80)}`);
      }
      // Queue for grouped consecutive Telegram delivery once this student finishes all courses!
      if (curAcct) {
        if (!Array.isArray(curAcct.pendingTgCerts)) curAcct.pendingTgCerts = [];
        const existingIdx = curAcct.pendingTgCerts.findIndex(x => String(x.courseId) === String(courseId));
        const rec = {
          courseId: String(courseId),
          cLabel: courseTag(courseId),
          pngPath: savedPng ? `${pngPrefix}.png` : "",
          pdfPath
        };
        if (existingIdx >= 0) curAcct.pendingTgCerts[existingIdx] = rec;
        else curAcct.pendingTgCerts.push(rec);
      }
      return { pdf: pdfRel, png: savedPng, warn: "" };
    } else {
      const title = r.html ? norm(cheerio.load(r.html)("title").text()).slice(0, 60) : "";
      const warn = `Certificate response was not PDF (${title || r.url.slice(0, 50)})`;
      log(`  [CERT WARN] Course ${courseId}: ${warn}`);
      return { pdf: null, png: null, warn };
    }
  } catch (e) {
    const warn = formatErr(e);
    log(`  [CERT WARN] ${warn}`);
    return { pdf: null, png: null, warn };
  }
}

// ================= UNLOCK LOCKED CERTIFICATE (RETRY FINAL ASSESSMENT + DIAGNOSTICS) =================
async function retryLockedCertificate(session, cid, initialScan, cache, stats, results, courseDet) {
  let lastScan = initialScan;
  let forceAiNext = false;
  let roundsRun = 0;
  let noMoreAttempts = false;

  for (let round = 1; round <= MAX_CERT_RETRIES; round++) {
    if (lastScan.cert.open) return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };

    const finalQuizzes = lastScan.items.filter(it => it.isQuiz && it.isFinal);
    const otherQuizzes = lastScan.items.filter(it => it.isQuiz && !it.isFinal && /assessment|exam|quiz/i.test(it.name));
    const targets = finalQuizzes.length > 0 ? finalQuizzes : otherQuizzes;

    if (targets.length === 0) {
      log(`  [Course ${cid}] Cert LOCKED but no Final/Assessment quiz found to retry.`);
      courseDet.failReason = "Certificate locked and no Final Assessment quiz found to retry";
      return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };
    }

    roundsRun = round;
    courseDet.retryRounds = round;
    log(`  [Course ${cid}] Cert LOCKED -> Retry Round ${round}/${MAX_CERT_RETRIES} (${finalQuizzes.length > 0 ? "Final Assessment" : "Assessments"}: ${targets.length}${forceAiNext ? ", fresh AI mode" : ""})`);

    let anyAttempted = false;
    let sawAnyFeedback = false;
    let allFinalsPassed = finalQuizzes.length > 0;

    for (const q of targets) {
      try {
        const res = await solveQuiz(session, q, cache, stats, {
          allowReattempt: true,
          forceAiForUnverified: forceAiNext
        });
        if (res.attempted) anyAttempted = true;
        if (res.blocked) noMoreAttempts = true;
        if (res.sawFeedback) sawAnyFeedback = true;
        if (res.grade && res.grade.score !== null) {
          if (courseDet.finalScore === null || res.grade.score >= courseDet.finalScore) {
            courseDet.finalQuizName = q.name;
            courseDet.finalScore = res.grade.score;
            courseDet.finalMax = res.grade.max;
            courseDet.finalPercent = Number(res.grade.percent.toFixed(1));
            courseDet.passPercent = Number(res.grade.passPercent.toFixed(0));
          }
        }
        if (finalQuizzes.length > 0) {
          if (!res.grade || res.grade.percent === null || res.grade.percent < res.grade.passPercent) {
            allFinalsPassed = false;
          }
        }
      } catch (qErr) {
        allFinalsPassed = false;
        courseDet.lastError = formatErr(qErr);
        log(`  [RETRY QUIZ WARN] ${q.name}: ${formatErr(qErr)}`);
      }
    }

    lastScan = await scanCourse(session, cid);
    if (!lastScan.ok) return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };

    if (!lastScan.cert.open) {
      const pendingNotes = lastScan.items.filter(it => !it.done && !it.isQuiz && !it.isCert);
      if (pendingNotes.length > 0) {
        log(`  [Course ${cid}] Completing ${pendingNotes.length} newly unlocked note(s)...`);
        await runPool(pendingNotes, EFFECTIVE_NOTE_CONC, n => completeNote(session, n));
        lastScan = await scanCourse(session, cid);
      }
    }

    saveCache(cache);
    saveStatus("running", results);

    if (lastScan.cert.open) {
      log(`  [Course ${cid}] CERTIFICATE UNLOCKED after retry round ${round}!`);
      courseDet.failReason = "";
      return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };
    }

    if (!anyAttempted || allFinalsPassed) {
      if (finalQuizzes.length > 0 && otherQuizzes.length > 0) {
        log(`  [Course ${cid}] ${allFinalsPassed ? "Final Assessment passed" : "Final Assessment blocked/maxed"} — checking other module assessments...`);
        for (const oq of otherQuizzes) {
          const intro = await session.getHtml(oq.href).catch(() => null);
          if (!intro || !intro.$) continue;
          const g = parseGradeInfo(intro.$);
          if (g.percent !== null && g.percent < g.passPercent) {
            log(`  [Course ${cid}] Low score on ${oq.name} (${g.percent.toFixed(1)}%) — retrying...`);
            await solveQuiz(session, oq, cache, stats, { allowReattempt: true, forceAiForUnverified: true });
          }
        }
        lastScan = await scanCourse(session, cid);
        if (lastScan.cert.open) {
          log(`  [Course ${cid}] CERTIFICATE UNLOCKED after retrying module assessment!`);
          courseDet.failReason = "";
          return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };
        }
      }
      if (!anyAttempted) {
        log(`  [Course ${cid}] Stopping retry — no more quiz attempts available.`);
        noMoreAttempts = true;
        break;
      }
    }

    if (!sawAnyFeedback && hasAnyAI()) {
      forceAiNext = true;
    }
  }

  // Build exact human-readable lock diagnosis
  const notesLeft = lastScan.items.filter(it => !it.done && !it.isQuiz && !it.isCert).length;
  const quizzesLeft = lastScan.items.filter(it => !it.done && it.isQuiz).length;
  courseDet.notesLeft = notesLeft;
  courseDet.quizzesLeft = quizzesLeft;
  const parts = [];
  if (courseDet.finalScore !== null && courseDet.finalMax) {
    parts.push(`Final score ${courseDet.finalScore}/${courseDet.finalMax} (${courseDet.finalPercent}%) — needs ${courseDet.passPercent}%`);
  }
  if (noMoreAttempts) parts.push("no more attempts allowed");
  if (notesLeft > 0) parts.push(`${notesLeft} note(s) incomplete`);
  if (quizzesLeft > 0) parts.push(`${quizzesLeft} quiz(zes) incomplete`);
  if (courseDet.lastError) parts.push(courseDet.lastError);
  if (!parts.length) parts.push(`Certificate remained LOCKED after ${roundsRun} retry round(s)`);
  courseDet.failReason = parts.join(" • ");

  return { cert: lastScan.cert, scan: lastScan, roundsRun, noMoreAttempts };
}

// ================= PER-STUDENT WORKER (RUNS IN PARALLEL!) =================
async function processStudent(st, courses, cache, results) {
  const t0 = Date.now();
  const acct = {
    user: st.u,
    file: `${safeLogSlug(st.u)}.json`,
    fullName: "",
    status: "running",
    phase: "Logging in...",
    progress: 5,
    startedAt: new Date(t0).toISOString(),
    endedAt: "",
    durationMs: 0,
    quizzesDone: 0,
    cacheHits: 0,
    aiCalls: 0,
    certs: {},
    courseDetails: {},
    files: [],
    pendingTgCerts: [],
    error: "",
    failReason: "",
    warningCount: 0,
    errorCount: 0,
    runId: RUN_ID,
    runNumber: RUN_NUMBER,
    steps: [],
    currentStep: null
  };
  const stats = {
    user: st.u,
    fullName: "",
    quizzesDone: 0,
    cacheHits: 0,
    aiCalls: 0,
    certs: {},
    courseDetails: {},
    files: [],
    durationMs: 0,
    file: acct.file,
    failReason: "",
    error: ""
  };

  ACTIVE_ACCTS.set(st.u, acct);
  syncRunAccountSummary(acct);
  saveStatus("running", results);

  await acctStore.run(acct, async () => {
    beginStep(acct, "login", "Login & Session");
    log(`Starting student: ${st.u}`);
    const session = new MoodleSession();
    try {
      await session.login(st.u, st.p);
      acct.fullName = session.fullName || "";
      stats.fullName = acct.fullName;
      acct.progress = 12;
      log(`Logged in successfully (${session.fullName || st.u})`, { level: "ok" });
      endStep(acct, "success");
      syncRunAccountSummary(acct);
      saveAccountLog(acct);
      saveStatus("running", results);
      tgUpdateLiveProgress("running", false);
      gitPush(`login ${st.u}`, false, 60000);

      for (let cIdx = 0; cIdx < courses.length; cIdx++) {
        const cid = courses[cIdx];
        const cLabel = `Course ${cid} (${courseTag(cid)})`;
        const baseProg = 12 + Math.round((cIdx / Math.max(1, courses.length)) * 82);
        const endProg = 12 + Math.round(((cIdx + 1) / Math.max(1, courses.length)) * 82);
        acct.progress = baseProg;

        const courseDet = {
          courseId: String(cid),
          tag: courseTag(cid),
          status: "RUNNING",
          finalQuizName: "",
          finalScore: null,
          finalMax: null,
          finalPercent: null,
          passPercent: DEFAULT_PASS_PERCENT,
          retryRounds: 0,
          notesLeft: 0,
          quizzesLeft: 0,
          failReason: "",
          lastError: "",
          pdf: "",
          png: "",
          updatedAt: new Date().toISOString()
        };
        acct.courseDetails[cid] = courseDet;
        stats.courseDetails[cid] = courseDet;

        beginStep(acct, `c${cid}-main`, `${cLabel} — Scan & Complete`);
        try {
          const triedNotes = new Map();
          const triedQuizzes = new Set();
          let lastScan = { ok: false, items: [], cert: { found: false, open: false, href: "" } };

          for (let pass = 1; pass <= 6; pass++) {
            const scan = await scanCourse(session, cid);
            if (!scan.ok) {
              stats.certs[cid] = "N/A";
              acct.certs[cid] = "N/A";
              courseDet.status = "N/A";
              courseDet.failReason = "Not enrolled or course page inaccessible";
              lastScan = scan;
              log(`[Course ${cid}] Not enrolled or inaccessible.`, { level: "warn" });
              break;
            }
            lastScan = scan;

            const notes = scan.items.filter(it => !it.done && !it.isQuiz && !it.isCert && (triedNotes.get(it.href) || 0) < 2);
            const quizzes = scan.items.filter(it => !it.done && it.isQuiz && !triedQuizzes.has(it.href));
            courseDet.notesLeft = notes.length;
            courseDet.quizzesLeft = quizzes.length;

            log(`[Course ${cid}] Pass ${pass}: ${notes.length} notes | ${quizzes.length} quizzes | Cert: ${lastScan.cert.found ? (lastScan.cert.open ? "OPEN" : "LOCKED") : "N/A"}`);
            if (notes.length === 0 && quizzes.length === 0) break;

            if (notes.length > 0) {
              acct.phase = `${cLabel} • Reading ${notes.length} note(s)`;
              notes.forEach(n => triedNotes.set(n.href, (triedNotes.get(n.href) || 0) + 1));
              await runPool(notes, EFFECTIVE_NOTE_CONC, n => completeNote(session, n));
            }
            if (quizzes.length > 0) {
              quizzes.forEach(q => triedQuizzes.add(q.href));
              const regularQ = quizzes.filter(q => !q.isFinal);
              const finalQ = quizzes.filter(q => q.isFinal);

              if (regularQ.length > 0) {
                acct.phase = `${cLabel} • Solving ${regularQ.length} quiz(zes)`;
                await runPool(regularQ, EFFECTIVE_QUIZ_CONC, async q => {
                  try {
                    log(`[Course ${cid}] Solving: ${q.name}`);
                    await solveQuiz(session, q, cache, stats, { allowReattempt: false });
                  } catch (qErr) {
                    log(`[QUIZ WARN] ${q.name}: ${formatErr(qErr)}`);
                  }
                });
              }
              for (const fq of finalQ) {
                try {
                  acct.phase = `${cLabel} • Solving Final Assessment`;
                  log(`[Course ${cid}] Solving Final: ${fq.name}`);
                  const fRes = await solveQuiz(session, fq, cache, stats, { allowReattempt: false });
                  if (fRes && fRes.grade && fRes.grade.score !== null) {
                    courseDet.finalQuizName = fq.name;
                    courseDet.finalScore = fRes.grade.score;
                    courseDet.finalMax = fRes.grade.max;
                    courseDet.finalPercent = Number(fRes.grade.percent.toFixed(1));
                    courseDet.passPercent = Number(fRes.grade.passPercent.toFixed(0));
                  }
                } catch (qErr) {
                  courseDet.lastError = formatErr(qErr);
                  log(`[QUIZ WARN] ${fq.name}: ${formatErr(qErr)}`);
                }
              }
            }
            acct.quizzesDone = stats.quizzesDone;
            acct.cacheHits = stats.cacheHits;
            acct.aiCalls = stats.aiCalls;
            acct.progress = Math.min(endProg - 4, baseProg + Math.round((endProg - baseProg) * 0.65));
            saveCache(cache);
            syncRunAccountSummary(acct);
            saveAccountLog(acct);
            saveStatus("running", results);
          }
          endStep(acct);

          // If certificate is LOCKED, retry Final Assessment (with review learning & self-healing!)
          let finalCert = lastScan.cert;
          if (lastScan.ok && finalCert.found && !finalCert.open) {
            beginStep(acct, `c${cid}-retry`, `${cLabel} — Retry Final Assessment`);
            const retryRes = await retryLockedCertificate(session, cid, lastScan, cache, stats, results, courseDet);
            finalCert = retryRes.cert;
            acct.quizzesDone = stats.quizzesDone;
            acct.cacheHits = stats.cacheHits;
            acct.aiCalls = stats.aiCalls;
            endStep(acct, finalCert.open ? "success" : "warning");
          }

          if (finalCert.open) {
            stats.certs[cid] = "OPEN";
            acct.certs[cid] = "OPEN";
            courseDet.status = "OPEN";
            courseDet.failReason = "";
            beginStep(acct, `c${cid}-cert`, `${cLabel} — Certificate (PDF + PNG)`);
            const dl = await downloadCert(session, finalCert.href, cid);
            if (dl.pdf) courseDet.pdf = dl.pdf;
            if (dl.png) courseDet.png = dl.png;
            if (!dl.pdf && dl.warn) courseDet.failReason = dl.warn;
            endStep(acct, dl.pdf ? "success" : "warning");
          } else if (lastScan.ok) {
            const cStat = finalCert.found ? "LOCKED" : "N/A";
            stats.certs[cid] = cStat;
            acct.certs[cid] = cStat;
            courseDet.status = cStat;
            if (cStat === "LOCKED" && !courseDet.failReason) {
              courseDet.failReason = "Certificate remained locked after completion";
            }
          }

          courseDet.updatedAt = new Date().toISOString();
          acct.progress = endProg;
          stats.files = acct.files.slice();
          acct.durationMs = Date.now() - t0;
          saveCache(cache);
          syncRunAccountSummary(acct);
          saveAccountLog(acct);
          saveStatus("running", results);
          tgUpdateLiveProgress("running", false);
          gitPush(`course ${cid} ${st.u}`, false, 60000);
        } catch (cErr) {
          const msg = formatErr(cErr);
          log(`[COURSE ${cid} ERROR] ${msg}`);
          stats.certs[cid] = stats.certs[cid] || "ERROR";
          acct.certs[cid] = stats.certs[cid];
          courseDet.status = "ERROR";
          courseDet.failReason = msg;
          courseDet.lastError = msg;
          courseDet.updatedAt = new Date().toISOString();
          endStep(acct, "error");
          saveCache(cache);
          syncRunAccountSummary(acct);
          saveAccountLog(acct);
          saveStatus("running", results);
        }
      }

      acct.durationMs = Date.now() - t0;
      acct.progress = 100;
      stats.durationMs = acct.durationMs;
      stats.files = acct.files.slice();
      const hasErrCourse = Object.values(acct.certs).some(v => v === "ERROR");
      const hasLockedCourse = Object.values(acct.certs).some(v => v === "LOCKED");
      acct.status = hasErrCourse ? "error" : (hasLockedCourse ? "warning" : "success");
      acct.phase = acct.status === "success" ? "Completed" : (hasLockedCourse ? "Completed with Locked Cert" : "Completed with Course Error");
      acct.failReason = buildFailSummary(acct);
      stats.failReason = acct.failReason;

      beginStep(acct, "summary", "Summary");
      log(`<<< Done ${st.u} in ${formatDur(acct.durationMs)} | Quizzes: ${stats.quizzesDone} | CacheHits: ${stats.cacheHits} | AI Calls: ${stats.aiCalls}`);
      log(`Certificates: ${Object.entries(acct.certs).map(([c, v]) => `Course ${c}=${v}`).join(" | ") || "none"}`);
      if (acct.failReason) log(`Diagnostics: ${acct.failReason}`, { level: "warn" });
      if (acct.files.length > 0) log(`Saved files: ${acct.files.join(", ")}`, { level: "ok" });
      endStep(acct, acct.status);
    } catch (err) {
      const msg = formatErr(err);
      log(`[ERROR] ${st.u}: ${msg}`);
      stats.error = msg;
      stats.failReason = msg;
      acct.error = msg;
      acct.failReason = msg;
      acct.status = "error";
      acct.phase = `Failed: ${msg.slice(0, 60)}`;
      acct.durationMs = Date.now() - t0;
      stats.durationMs = acct.durationMs;
      endStep(acct, "error");
    }

    acct.endedAt = new Date().toISOString();
    acct.durationMs = Date.now() - t0;
    stats.durationMs = acct.durationMs;
    stats.quizzesDone = acct.quizzesDone;
    stats.cacheHits = acct.cacheHits;
    stats.aiCalls = acct.aiCalls;
    stats.files = acct.files.slice();
    stats.failReason = acct.failReason || buildFailSummary(acct);

    ACTIVE_ACCTS.delete(st.u);
    syncRunAccountSummary(acct);
    saveAccountLog(acct);

    results.push(stats);
    saveCache(cache);
    saveStatus("running", results);
    await tgSendStudentSummary(acct);
    await gitPush(`done ${st.u}`, true);
  });
}

// ================= MAIN =================
async function main() {
  loadPersistentIndex();

  const rawStudents = (process.env.STUDENTS || "").trim();
  const courses = (process.env.COURSES || "2,3,4").split(",").map(s => s.trim()).filter(Boolean);
  const expandUser = (rawU) => {
    const u = String(rawU || "").trim();
    return /^\d+$/.test(u) ? `motta_sec${u}_@gmail.com` : u;
  };
  const students = rawStudents.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
    if (line.includes(":")) {
      const [uRaw, ...p] = line.split(":");
      const u = expandUser(uRaw);
      const pw = p.join(":").trim() || u;
      return { u, p: pw };
    }
    const parts = line.split(/\s+/);
    if (parts.length === 2 && !/^\d+$/.test(parts[1])) {
      return { u: expandUser(parts[0]), p: parts[1].trim() };
    }
    const e = expandUser(line);
    return { u: e, p: e };
  });
  TG_RUN_COURSES = courses;

  EFFECTIVE_PARALLEL = Math.max(1, Math.min(ACCOUNT_CONCURRENCY, students.length || 1));
  EFFECTIVE_NOTE_CONC = Math.max(3, Math.min(CONCURRENCY, Math.floor(15 / EFFECTIVE_PARALLEL)));
  EFFECTIVE_QUIZ_CONC = Math.max(1, Math.min(QUIZ_CONCURRENCY, EFFECTIVE_PARALLEL >= 3 ? 2 : 3));

  startGhGroup("Set up & AI Preflight");

  // Pre-seed ALL queued accounts so the UI immediately lists every account in this run
  RUN_ACCOUNTS = students.map(st => ({
    user: st.u,
    file: `${safeLogSlug(st.u)}.json`,
    fullName: "",
    status: "queued",
    phase: "Queued...",
    progress: 0,
    startedAt: "",
    endedAt: "",
    durationMs: 0,
    quizzesDone: 0,
    cacheHits: 0,
    aiCalls: 0,
    certs: {},
    courseDetails: {},
    files: [],
    error: "",
    failReason: "",
    failedCourses: [],
    stepCount: 0,
    warningCount: 0,
    errorCount: 0,
    runId: RUN_ID,
    runNumber: RUN_NUMBER
  }));

  log(`Multi-API Turbo Bot ${BOT_VERSION} | Students: ${students.length} | Parallel Accounts: x${EFFECTIVE_PARALLEL} | Courses: ${courses.join(",")}`);
  log(`Per-Account Concurrency: ${EFFECTIVE_NOTE_CONC} notes / ${EFFECTIVE_QUIZ_CONC} quizzes | MaxCertRetries: ${MAX_CERT_RETRIES}`);
  log(`Telegram Auto-Delivery: ${TG_BOT_TOKEN && TG_ADMIN_ID ? "ON (Grouped Images" + (TG_SEND_PDF ? " + PDF" : " Only") + " -> Admin " + TG_ADMIN_ID + ")" : "OFF"}${PRIVATE_CERTS_ONLY ? " | PrivateCertsOnly: ON" : ""}`);
  log(`AI Config -> Gemini: ${GEMINI_KEYS.length} | Groq: ${GROQ_KEYS.length} | Cerebras: ${CEREBRAS_KEYS.length} | OpenRouter: ${OPENROUTER_KEYS.length} | Ollama: ${USE_OLLAMA ? "ON (" + OLLAMA_MODEL + ")" : "OFF"}`);
  if (USE_OLLAMA) {
    await checkOllamaHealth();
  }
  if (hasAnyAI()) {
    try {
      const pf = await callAnyAI('Return ONLY JSON {"a":[1]}.');
      log(`AI Preflight OK via ${pf.provider}!`, { level: "ok" });
    } catch (e) {
      log(`[AI PREFLIGHT WARN] ${e.message}`);
    }
  } else {
    log("[WARN] No API keys loaded and Ollama is OFF — running in Cache-Only mode!");
  }
  const cache = loadCache();
  log(`Loaded ${Object.keys(cache).length} cached answers.`);
  finalizeStartup("auto");

  const results = [];
  saveStatus("running", results);
  await tgUpdateLiveProgress("running", true);
  await gitPush("start run", true);

  // Live Telegram progress refresher every 10s (edits 1 single message in place!)
  const tgTimer = setInterval(() => {
    try {
      for (const acct of ACTIVE_ACCTS.values()) syncRunAccountSummary(acct);
      tgUpdateLiveProgress("running", false);
    } catch (_) {}
  }, 10000);
  if (typeof tgTimer.unref === "function") tgTimer.unref();

  // Periodic 45s heartbeat so control-panel.html ALWAYS sees live progress during long courses!
  const heartbeat = setInterval(() => {
    try {
      for (const acct of ACTIVE_ACCTS.values()) {
        syncRunAccountSummary(acct);
        saveAccountLog(acct);
      }
      saveCache(cache);
      saveStatus("running", results);
      gitPush("live progress", false, 45000);
    } catch (_) {}
  }, 45000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  try {
    // Run up to EFFECTIVE_PARALLEL accounts AT THE SAME TIME!
    await runPool(students, EFFECTIVE_PARALLEL, async (st) => {
      await processStudent(st, courses, cache, results);
    });
  } finally {
    clearInterval(heartbeat);
    clearInterval(tgTimer);
  }

  writeGhStepSummary(results);
  saveStatus("completed", results);
  await tgUpdateLiveProgress("completed", true);
  await gitPush("all done", true);
  log(`ALL ${students.length} STUDENT(S) COMPLETED!`);
}

main().catch(e => {
  finalizeStartup("error");
  for (const acct of ACTIVE_ACCTS.values()) {
    acct.error = formatErr(e);
    acct.failReason = formatErr(e);
    acct.status = "error";
    endStep(acct, "error");
    saveAccountLog(acct);
  }
  log(`FATAL: ${formatErr(e)}`, { acct: null });
  saveStatus("error");
  tgUpdateLiveProgress("error", true).finally(() => process.exit(1));
});

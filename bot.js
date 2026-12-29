"use strict";

/**
 * ORVIX Pro v4.0-pro-scratch — High-Speed Moodle Automation Engine
 * Built clean from scratch:
 *  - Fast Cert-First Check: skips ALL notes, quizzes & extra section scans
 *    if a course's certificate is already OPEN!
 *  - Cache-First + Multi-API AI (Gemini / Groq / Cerebras / OpenRouter)
 *    + serialized Ollama (qwen2.5:1.5b) fallback
 *  - Self-Healing Review Learning (.rightanswer/.correct locked, .wrong blacklisted)
 *  - Smart Final/Assessment Retries past Moodle grade-to-pass
 *  - Compact, Real-Time Telegram Progress Card (edits 1 message in place)
 *  - Grouped Consecutive Per-Student Delivery (C1 -> C2 -> C3, never mixed)
 *  - PNG Images Only by default + 1-tap [PDF] button + cert_only / pdf modes
 *  - Full control-panel.html compatibility (status.json, logs/, answers-cache.json)
 */

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { AsyncLocalStorage } = require("async_hooks");
const cheerio = require("cheerio");

// ========================== 1. CONFIG & FLAGS ==========================
const BOT_VERSION = "v4.0.1-tgfix";
const BASE_URL = (process.env.BASE_URL || "https://digitalamhara.et/dl").replace(/\/+$/, "");

const parseKeys = (s) =>
  Array.from(new Set(String(s || "").split(/[\s,;]+/).map(x => x.trim()).filter(Boolean)));

const GEMINI_KEYS = parseKeys(process.env.GEMINI_KEYS);
const GROQ_KEYS = parseKeys(process.env.GROQ_KEYS);
const CEREBRAS_KEYS = parseKeys(process.env.CEREBRAS_KEYS);
const OPENROUTER_KEYS = parseKeys(process.env.OPENROUTER_KEYS);

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const GROQ_MODEL = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
const CEREBRAS_MODEL = (process.env.CEREBRAS_MODEL || "llama-3.3-70b").trim();
const OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free").trim();

const USE_OLLAMA =
  String(process.env.USE_OLLAMA || "false").toLowerCase() === "true" ||
  process.env.USE_OLLAMA === "1";
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const OLLAMA_MODEL = (process.env.OLLAMA_MODEL || "qwen2.5:1.5b").trim();

const TG_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || process.env.TG_BOT_TOKEN || "").trim();
const TG_ADMIN_ID = String(process.env.TELEGRAM_CHAT_ID || process.env.TG_ADMIN_ID || "").trim();
const TG_INIT_MSG_ID = Number(process.env.TG_MSG_ID || 0) || 0;
const PRIVATE_CERTS_ONLY = String(process.env.PRIVATE_CERTS_ONLY || "0").trim() === "1";

// Compact mode encoding inside TG_SEND_PDF keeps run-bot.yml at 10 inputs max
function resolveRunMode() {
  const raw = String(process.env.TG_SEND_PDF || "false").trim().toLowerCase();
  const explicitMode = String(process.env.BOT_MODE || "").trim().toLowerCase();
  let mode = explicitMode === "cert_only" ? "cert_only" : "full";
  let delivery = "img";
  if (raw === "cert_img") { mode = "cert_only"; delivery = "img"; }
  else if (raw === "cert_pdf") { mode = "cert_only"; delivery = "pdf"; }
  else if (raw === "cert_both") { mode = "cert_only"; delivery = "both"; }
  else if (raw === "pdf") { delivery = "pdf"; }
  else if (raw === "true" || raw === "1" || raw === "both") { delivery = "both"; }
  return { mode, delivery };
}
const { mode: RUN_MODE, delivery: DELIVERY_MODE } = resolveRunMode();

const ACCOUNT_CONCURRENCY = Math.max(1, Math.min(5, Number(process.env.ACCOUNT_CONCURRENCY || 3)));
const CONCURRENCY = Math.max(1, Math.min(10, Number(process.env.CONCURRENCY || 8)));
const QUIZ_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.QUIZ_CONCURRENCY || 3)));
let EFFECTIVE_PARALLEL = 1;
let EFFECTIVE_NOTE_CONC = CONCURRENCY;
let EFFECTIVE_QUIZ_CONC = QUIZ_CONCURRENCY;

const FETCH_TIMEOUT_MS = Math.max(8000, Number(process.env.FETCH_TIMEOUT_MS || 25000));
const FETCH_RETRIES = Math.max(1, Number(process.env.FETCH_RETRIES || 3));
const AI_TIMEOUT_MS = Math.max(10000, Number(process.env.AI_TIMEOUT_MS || 25000));
const OLLAMA_TIMEOUT_MS = Math.max(15000, Number(process.env.OLLAMA_TIMEOUT_MS || 45000));
const MAX_CERT_RETRIES = Math.max(1, Number(process.env.MAX_CERT_RETRIES || 4));
const DEFAULT_PASS_PERCENT = Math.max(1, Math.min(100, Number(process.env.QUIZ_PASS_PERCENT || 80)));
const GIT_AUTO_COMMIT = process.env.GIT_AUTO_COMMIT === "1";

const CACHE_FILE = path.join(process.cwd(), "answers-cache.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const CERT_DIR = path.join(process.cwd(), "certificates");
const LOG_DIR = path.join(process.cwd(), "logs");
const LOG_INDEX_FILE = path.join(LOG_DIR, "index.json");
const MAX_STEP_LINES = 240;
const MAX_HISTORY_RUNS = 8;

const RUN_ID = String(process.env.GITHUB_RUN_ID || Date.now());
const RUN_NUMBER = String(process.env.GITHUB_RUN_NUMBER || "");
const RUN_STARTED_AT = new Date().toISOString();
const IN_GH_ACTIONS = process.env.GITHUB_ACTIONS === "true";

const acctStore = new AsyncLocalStorage();
const getCurrentAcct = () => acctStore.getStore() || null;

const hasCloudAPI = () =>
  GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length > 0;
const hasAnyAI = () => hasCloudAPI() || USE_OLLAMA;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const toFlat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const stripQ = (s) => norm(s).replace(/^(?:question\s*\d+[:.)\s-]*|q\d+[:.)\s-]*|\d+[.):]\s*)/i, "");
const stripOpt = (s) =>
  norm(s)
    .replace(/^(?:[a-f][.):]\s*|\d+[.):]\s*)/i, "")
    .replace(/\s*this\s+correct\s+answer\s*$/i, "")
    .trim();
const cacheKeyOf = (qText) => toFlat(stripQ(qText)).slice(0, 180);

const courseNum = (id) => ({ "2": "1", "3": "2", "4": "3" }[String(id)] || String(id));
const courseTag = (id) => ({ "2": "Course1", "3": "Course2", "4": "Course3" }[String(id)] || `Course${id}`);
const courseShort = (id) => `C${courseNum(id)}`;
const safeName = (s) =>
  String(s || "")
    .replace(/@.*/, "")
    .replace(/[^a-zA-Z0-9\u1200-\u137F_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "Student";

function extractCodeTag(username) {
  const s = String(username || "").trim();
  const m = s.match(/motta_sec(\d+)_/i);
  if (m) return m[1];
  return s.replace(/@.*/, "").replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 24) || "student";
}

function safeCbData(prefix, value, suffix = "") {
  const raw = `${prefix}${value}${suffix}`;
  if (Buffer.byteLength(raw, "utf8") <= 64) return raw;
  const maxVal = Math.max(1, 64 - Buffer.byteLength(prefix + suffix, "utf8"));
  return `${prefix}${String(value).slice(0, maxVal)}${suffix}`;
}

function formatErr(e) {
  if (!e) return "Unknown error";
  const base = e.message || String(e);
  const c = e.cause;
  return c && (c.code || c.message) ? `${base} (${c.code || c.message})` : base;
}

function isTransientNetErr(e) {
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|UND_ERR|socket|network|timeout|aborted|TimeoutError|AbortError/i.test(
    `${formatErr(e)} ${e?.name || ""}`
  );
}

function formatDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ========================== 2. LOGGING & STATUS ==========================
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
let TG_RUN_COURSES = [];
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
      for (const a of parsed.accounts) if (a && a.user) PERSISTENT_INDEX.set(a.user, a);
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

function classifyLogLevel(msg) {
  const s = String(msg || "");
  if (/\[(?:ERROR|FATAL|COURSE\s+\d+\s+ERROR)\]|\bFATAL:/i.test(s)) return "error";
  if (/\[(?:.*WARN|NET RETRY|QUIZ BLOCKED)\]|\bAPI PREFLIGHT WARN\b/i.test(s)) return "warn";
  if (/\[(?:FAST CERT|CERT PDF|CERT IMG|TG SENT|SCORE|SELF-HEAL|LEARN)\]|UNLOCKED|Preflight OK|COMPLETED|<<< Done/i.test(s)) return "ok";
  return "info";
}

function pushStepLine(step, entry) {
  if (!step) return;
  step.lines.push(entry);
  if (step.lines.length > MAX_STEP_LINES) {
    const keepHead = 25;
    const keepTail = MAX_STEP_LINES - keepHead - 1;
    step.lines = [
      ...step.lines.slice(0, keepHead),
      { ts: entry.ts, level: "dim", text: `... (trimmed; showing latest ${keepTail} lines) ...` },
      ...step.lines.slice(-keepTail)
    ];
  }
}

function startGhGroup(title) {
  if (!IN_GH_ACTIONS || EFFECTIVE_PARALLEL > 1) return;
  if (ghGroupOpen) console.log("::endgroup::");
  console.log(`::group::${String(title || "Step").replace(/[\r\n]+/g, " ").trim()}`);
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
  const prefix = acct && EFFECTIVE_PARALLEL > 1 ? `[${extractCodeTag(acct.user)}] ` : "";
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
  if (acct.currentStep && !acct.currentStep.endedAt) endStep(acct);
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
  s.status =
    forcedStatus ||
    (s.lines.some(l => l.level === "error") ? "error" : s.lines.some(l => l.level === "warn") ? "warning" : "success");
  acct.currentStep = null;
  endGhGroup();
}

function finalizeStartup(status = "auto") {
  STARTUP_STEP.endedAt = new Date().toISOString();
  STARTUP_STEP.durationMs = Math.max(0, Date.parse(STARTUP_STEP.endedAt) - Date.parse(STARTUP_STEP.startedAt));
  STARTUP_STEP.status =
    status === "auto"
      ? STARTUP_STEP.lines.some(l => l.level === "error")
        ? "error"
        : STARTUP_STEP.lines.some(l => l.level === "warn")
        ? "warning"
        : "success"
      : status;
  endGhGroup();
}

function buildFailSummary(acct) {
  const out = [];
  if (acct.error) out.push(acct.error);
  for (const [cid, det] of Object.entries(acct.courseDetails || {})) {
    if (!det) continue;
    if (det.status === "LOCKED" || det.status === "ERROR") {
      out.push(`${courseShort(cid)}: ${det.failReason || (det.status === "LOCKED" ? "Locked" : "Error")}`);
    }
  }
  return out.join(" | ");
}

function getFailedCourses(acct) {
  return Object.entries(acct.certs || {})
    .filter(([, st]) => st === "LOCKED" || st === "ERROR")
    .map(([cid]) => String(cid));
}

function computeAcctProgress(acct) {
  if (["success", "warning", "error"].includes(acct.status)) return 100;
  const totalCourses = Math.max(1, TG_RUN_COURSES.length);
  const cs = acct.courseStates || {};
  let sum = 0;
  for (const cid of TG_RUN_COURSES) {
    sum += Math.max(0, Math.min(100, Number(cs[cid]?.pct || 0)));
  }
  const loginBase = acct.loggedIn ? 5 : 2;
  return Math.max(loginBase, Math.min(99, Math.round(loginBase + (sum / totalCourses) * 0.95)));
}

function setCourseLive(acct, cid, badge, pct, phaseLabel = "", forceTg = false) {
  if (!acct) return;
  if (!acct.courseStates) acct.courseStates = {};
  const prevPct = Number(acct.courseStates[cid]?.pct || 0);
  acct.courseStates[cid] = {
    badge,
    pct: Math.max(prevPct, Math.max(0, Math.min(100, Math.round(Number(pct) || 0))))
  };
  acct.progress = computeAcctProgress(acct);
  if (phaseLabel) acct.phase = phaseLabel;
  syncRunAccountSummary(acct);
  tgUpdateLiveProgress("running", forceTg);
}

function acctSummaryObj(acct) {
  const failReason = acct.failReason || buildFailSummary(acct);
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
    courseStates: acct.courseStates || {},
    files: Array.isArray(acct.files) ? acct.files : [],
    error: acct.error || "",
    failReason,
    failedCourses: getFailedCourses(acct),
    stepCount: Array.isArray(acct.steps) ? acct.steps.length : 0,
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
              lines: Array.isArray(st.lines) ? st.lines.slice(-80) : []
            }))
          });
          prevHistory = prevHistory.slice(0, MAX_HISTORY_RUNS);
        }
      } catch (_) {}
    }

    const mergedFiles = Array.from(new Set([...prevFiles, ...(acct.files || [])]));
    acct.files = mergedFiles;
    const mergedCerts = { ...prevCerts, ...(acct.certs || {}) };
    const mergedCourseDetails = { ...prevCourseDetails, ...(acct.courseDetails || {}) };
    const failReason = buildFailSummary({ ...acct, certs: mergedCerts, courseDetails: mergedCourseDetails });
    acct.failReason = failReason;
    const nowIso = new Date().toISOString();

    const payload = {
      ...acctSummaryObj({ ...acct, certs: mergedCerts, courseDetails: mergedCourseDetails, files: mergedFiles, failReason }),
      botVersion: BOT_VERSION,
      updatedAt: nowIso,
      steps: acct.steps.map(st => ({
        ...st,
        durationMs: st.endedAt ? st.durationMs : Math.max(0, Date.now() - Date.parse(st.startedAt || nowIso))
      })),
      history: prevHistory
    };

    let serialized = JSON.stringify(payload);
    while (serialized.length > 350000 && payload.history.length > 0) {
      payload.history.pop();
      serialized = JSON.stringify(payload);
    }
    fs.writeFileSync(fp, serialized);

    const entry = {
      ...acctSummaryObj({ ...acct, certs: mergedCerts, courseDetails: mergedCourseDetails, files: mergedFiles, failReason }),
      updatedAt: nowIso,
      runsCount: 1 + payload.history.length
    };
    PERSISTENT_INDEX.set(acct.user, entry);
    const allSorted = Array.from(PERSISTENT_INDEX.values()).sort((a, b) =>
      String(b.updatedAt || b.startedAt || "").localeCompare(String(a.updatedAt || a.startedAt || ""))
    );
    fs.writeFileSync(LOG_INDEX_FILE, JSON.stringify({ updatedAt: nowIso, accounts: allSorted }, null, 2));
  } catch (e) {
    console.warn("saveAccountLog warning:", (e.message || "").slice(0, 100));
  }
}

function saveStatus(state, results = []) {
  try {
    const activeList = Array.from(ACTIVE_ACCTS.keys());
    fs.writeFileSync(
      STATUS_FILE,
      JSON.stringify(
        {
          state,
          version: BOT_VERSION,
          mode: RUN_MODE,
          delivery: DELIVERY_MODE,
          courses: TG_RUN_COURSES,
          parallel: EFFECTIVE_PARALLEL,
          runId: RUN_ID,
          runNumber: RUN_NUMBER,
          startedAt: RUN_STARTED_AT,
          updatedAt: new Date().toISOString(),
          currentAccount: activeList[0] || "",
          activeAccounts: activeList,
          startup: {
            ...STARTUP_STEP,
            durationMs: STARTUP_STEP.endedAt
              ? STARTUP_STEP.durationMs
              : Math.max(0, Date.now() - Date.parse(STARTUP_STEP.startedAt))
          },
          accounts: RUN_ACCOUNTS,
          logs: LOGS.slice(-180),
          results
        },
        null,
        2
      )
    );
  } catch (_) {}
}

function writeGhStepSummary(results) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    const lines = [
      `## ORVIX Bot (${BOT_VERSION} • ${RUN_MODE}/${DELIVERY_MODE} • x${EFFECTIVE_PARALLEL})`,
      "",
      "| Student | Status | Time | Qz | Cache | AI | Certs | Note |",
      "| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |"
    ];
    for (const r of results) {
      const icon = r.error ? "❌" : Object.values(r.certs || {}).some(v => v === "LOCKED" || v === "ERROR") ? "⚠️" : "✅";
      const certsTxt = Object.entries(r.certs || {}).map(([c, v]) => `${courseShort(c)}:${v}`).join(" ") || "-";
      const note = String(r.failReason || r.error || "-").replace(/\|/g, "/").slice(0, 90);
      lines.push(`| \`${r.user}\` | ${icon} | ${formatDur(r.durationMs)} | ${r.quizzesDone || 0} | ${r.cacheHits || 0} | ${r.aiCalls || 0} | ${certsTxt} | ${note} |`);
    }
    fs.appendFileSync(summaryPath, lines.join("\n") + "\n");
  } catch (_) {}
}

function gitExec(cmd, timeoutMs = 30000) {
  return execSync(cmd, { stdio: "pipe", timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

function gitPushSync(label, force = true, minIntervalMs = 45000) {
  if (!GIT_AUTO_COMMIT) return;
  if (!force && Date.now() - lastGitPushAt < minIntervalMs) return;
  lastGitPushAt = Date.now();
  const branch = process.env.GITHUB_REF_NAME || "main";
  try {
    try { gitExec("git rebase --abort", 10000); } catch (_) {}
    try { gitExec("git merge --abort", 10000); } catch (_) {}

    const targets = ["status.json"];
    if (fs.existsSync(CACHE_FILE)) targets.push("answers-cache.json");
    if (!PRIVATE_CERTS_ONLY && fs.existsSync(CERT_DIR)) targets.push("certificates");
    if (fs.existsSync(LOG_DIR)) targets.push("logs");
    gitExec(`git add ${targets.join(" ")}`, 20000);
    try { gitExec("git diff --cached --quiet", 10000); return; } catch (_) {}
    const safeLabel = String(label || "").replace(/[^a-zA-Z0-9._:@ -]+/g, "").slice(0, 60);
    gitExec(`git commit -m "bot: ${safeLabel} [skip ci]"`, 20000);

    try {
      gitExec(`git push origin HEAD:${branch}`, 30000);
    } catch (_) {
      try {
        gitExec(`git pull --rebase --autostash origin ${branch}`, 30000);
      } catch (_) {
        try { gitExec("git rebase --abort", 10000); } catch (__) {}
        try { gitExec(`git pull --no-rebase -X ours --no-edit origin ${branch}`, 30000); } catch (__) {}
      }
      gitExec(`git push origin HEAD:${branch}`, 30000);
    }
  } catch (e) {
    console.warn("Git push skipped:", (e.message || "").slice(0, 120));
  }
}

function gitPush(label, force = true, minIntervalMs = 60000) {
  if (!GIT_AUTO_COMMIT) return Promise.resolve();
  gitQueue = gitQueue.then(() => gitPushSync(label, force, minIntervalMs)).catch(() => {});
  return gitQueue;
}

// ========================== 3. SELF-HEALING CACHE ==========================
function cleanRightAnswerText(raw) {
  let s = norm(raw)
    .replace(/^(?:the\s+)?correct\s+answers?\s+(?:is|are)\s*[:\-]?\s*/i, "")
    .replace(/^correct\s+answer\s*[:\-]?\s*/i, "");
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

function findCacheKey(cache, qText) {
  const qClean = toFlat(stripQ(qText));
  const qRaw = toFlat(qText);
  for (const ck of [qClean.slice(0, 180), qClean, qRaw.slice(0, 180), qRaw]) {
    if (ck && cache[ck] !== undefined) return ck;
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
  const exact = flatOpts.indexOf(cf);
  if (exact >= 0) return exact;
  if (cf.length >= 6) {
    const partial = flatOpts.map((o, i) => (o && (o.includes(cf) || cf.includes(o)) ? i : -1)).filter(i => i >= 0);
    if (partial.length === 1) return partial[0];
  }
  return -1;
}

function lookupCacheInfo(cache, qText, opts) {
  const key = findCacheKey(cache, qText);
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
  if (typeof entry === "string") cands.push(entry);
  else if (entry && typeof entry === "object") {
    if (entry.rightanswer) cands.push(entry.rightanswer);
    if (entry.ans) cands.push(entry.ans);
    if (Array.isArray(entry.correct)) cands.push(...entry.correct);
  }

  const idxs = [];
  for (const c of cands) {
    const i = matchOptIndex(flatOpts, c);
    if (i >= 0 && !wrongIndices.includes(i) && !idxs.includes(i)) idxs.push(i);
  }
  return { key, idx: idxs.length ? idxs[0] : -1, idxs, verified, wrongIndices };
}

function storeCache(cache, qText, ansText, verified = false) {
  const k = cacheKeyOf(qText);
  const clean = norm(ansText);
  if (!k || !clean) return;
  const ex = cache[k] && typeof cache[k] === "object" ? cache[k] : null;
  if (!verified && ex && ex.verified === true) return;
  const wrong = ex && Array.isArray(ex.wrong)
    ? ex.wrong.filter(w => toFlat(stripOpt(w)) !== toFlat(stripOpt(clean)))
    : [];
  const next = { rightanswer: clean, correct: [clean] };
  if (verified) next.verified = true;
  if (wrong.length) next.wrong = wrong;
  cache[k] = next;
}

function storeMultiCache(cache, qText, ansList, verified = false) {
  const k = cacheKeyOf(qText);
  const cleanList = Array.from(new Set((ansList || []).map(norm).filter(Boolean)));
  if (!k || !cleanList.length) return;
  const ex = cache[k] && typeof cache[k] === "object" ? cache[k] : null;
  if (!verified && ex && ex.verified === true) return;
  const next = { rightanswer: cleanList[0], correct: cleanList };
  if (verified) next.verified = true;
  if (ex && Array.isArray(ex.wrong) && ex.wrong.length) {
    const goodSet = new Set(cleanList.map(c => toFlat(stripOpt(c))));
    const keptWrong = ex.wrong.filter(w => !goodSet.has(toFlat(stripOpt(w))));
    if (keptWrong.length) next.wrong = keptWrong;
  }
  cache[k] = next;
}

function markWrongAnswer(cache, qText, wrongText) {
  const cleanWrong = norm(wrongText);
  const wrongFlat = toFlat(stripOpt(cleanWrong));
  if (!wrongFlat) return false;
  const key = findCacheKey(cache, qText) || cacheKeyOf(qText);
  if (!key) return false;

  const ex = cache[key] && typeof cache[key] === "object" ? { ...cache[key] } : {};
  const wrongList = Array.isArray(ex.wrong) ? ex.wrong.slice() : [];
  if (!wrongList.some(w => toFlat(stripOpt(w)) === wrongFlat)) wrongList.push(cleanWrong);
  ex.wrong = wrongList;

  let cleared = false;
  if (ex.rightanswer && toFlat(stripOpt(ex.rightanswer)) === wrongFlat) {
    delete ex.rightanswer;
    delete ex.ans;
    delete ex.verified;
    cleared = true;
  }
  if (Array.isArray(ex.correct)) {
    const filtered = ex.correct.filter(c => toFlat(stripOpt(c)) !== wrongFlat);
    if (filtered.length !== ex.correct.length) {
      cleared = true;
      if (filtered.length) ex.correct = filtered;
      else delete ex.correct;
    }
  }
  cache[key] = ex;
  return cleared;
}

// ========================== 4. MULTI-API AI + OLLAMA ==========================
let gIdx = 0;
const groqRef = { v: 0 };
const cerebrasRef = { v: 0 };
const orRef = { v: 0 };
const keyCooldownUntil = new Map();
let ollamaQueue = Promise.resolve();

const isKeyCooling = (k) => Date.now() < (keyCooldownUntil.get(k) || 0);
const coolKey = (k, ms = 45000) => keyCooldownUntil.set(k, Date.now() + ms);
const timeoutSig = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(ms) } : {});

async function checkOllamaHealth() {
  if (!USE_OLLAMA) return false;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, timeoutSig(5000));
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    const models = Array.isArray(data.models) ? data.models.map(m => m.name || m.model || "") : [];
    log(`Ollama online -> ${models.join(", ") || OLLAMA_MODEL}`, { level: "ok" });
    return true;
  } catch (e) {
    log(`[OLLAMA WARN] Unreachable: ${formatErr(e)}`, { level: "warn" });
    return false;
  }
}

async function callGeminiOnce(key, model, prompt, useThinkingZero = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const genCfg = { temperature: 0, responseMimeType: "application/json" };
  if (useThinkingZero && /2\.5/i.test(model)) genCfg.thinkingConfig = { thinkingBudget: 0 };
  return fetch(url, {
    method: "POST",
    ...timeoutSig(AI_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: genCfg })
  });
}

async function callGemini(prompt) {
  const models = Array.from(new Set([GEMINI_MODEL, "gemini-2.5-flash-lite", "gemini-2.0-flash"].filter(Boolean)));
  let lastErr = "";
  for (let tries = 0; tries < GEMINI_KEYS.length; tries++) {
    const key = GEMINI_KEYS[gIdx++ % GEMINI_KEYS.length];
    if (GEMINI_KEYS.length > 1 && isKeyCooling(key)) { lastErr = "Gemini cooling (429)"; continue; }
    for (const model of models) {
      try {
        let res = await callGeminiOnce(key, model, prompt, true);
        if (res.status === 400) {
          const errTxt = await res.text().catch(() => "");
          if (/thinking/i.test(errTxt)) res = await callGeminiOnce(key, model, prompt, false);
          else { lastErr = errTxt.slice(0, 100) || "HTTP 400"; break; }
        }
        if (res.status === 429 || res.status === 404) { lastErr = `Gemini ${model} ${res.status}`; continue; }
        const data = await res.json().catch(() => ({}));
        const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) return { provider: `Gemini(${model})`, text: txt };
        lastErr = data?.error?.message || `HTTP ${res.status}`;
      } catch (e) {
        lastErr = formatErr(e);
      }
    }
    if (/429/.test(lastErr)) coolKey(key);
  }
  throw new Error(`Gemini: ${lastErr}`);
}

async function callOpenAICompat(name, endpoint, model, keys, idxRef, prompt, extraHeaders = {}) {
  let lastErr = "";
  for (let tries = 0; tries < keys.length; tries++) {
    const key = keys[idxRef.v++ % keys.length];
    if (keys.length > 1 && isKeyCooling(key)) { lastErr = `${name} cooling (429)`; continue; }
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        ...timeoutSig(AI_TIMEOUT_MS),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extraHeaders },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }]
        })
      });
      if (res.status === 429) { lastErr = `${name} 429`; coolKey(key); continue; }
      const data = await res.json().catch(() => ({}));
      const txt = data?.choices?.[0]?.message?.content;
      if (txt) return { provider: name, text: txt };
      lastErr = data?.error?.message || `HTTP ${res.status}`;
    } catch (e) {
      lastErr = formatErr(e);
    }
  }
  throw new Error(`${name}: ${lastErr}`);
}

function callOllama(prompt) {
  if (!USE_OLLAMA) return Promise.reject(new Error("Ollama OFF"));
  const run = async () => {
    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: "POST",
      ...timeoutSig(OLLAMA_TIMEOUT_MS),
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
    if (data && data.response) return { provider: `Ollama(${OLLAMA_MODEL})`, text: data.response };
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
  if (OPENROUTER_KEYS.length) providers.push(() => callOpenAICompat("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", OPENROUTER_MODEL, OPENROUTER_KEYS, orRef, prompt, { "HTTP-Referer": "https://github.com", "X-Title": "ORVIX" }));
  const errs = [];
  for (const fn of providers) {
    try { return await fn(); } catch (e) { errs.push(e.message); }
  }
  throw new Error(errs.join(" | ") || "No Cloud API keys");
}

async function callAnyAI(prompt) {
  const errs = [];
  if (hasCloudAPI()) {
    try { return await callCloudAI(prompt); } catch (e) { errs.push(e.message); }
  }
  if (USE_OLLAMA) {
    try { return await callOllama(prompt); } catch (e) { errs.push(e.message); }
  }
  throw new Error(errs.join(" | ") || "No AI configured");
}

function firstValidFallback(it) {
  const wrong = new Set(it.wrongIndices || []);
  for (let i = 0; i < it.o.length; i++) if (!wrong.has(i)) return i;
  return 0;
}

function buildSinglePrompt(items) {
  const list = items
    .map((it, i) => {
      const wrong = it.wrongIndices?.length ? `\nAVOID WRONG index(es): [${it.wrongIndices.join(",")}]` : "";
      return `${i}: ${it.q}\nOptions: ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}${wrong}`;
    })
    .join("\n\n");
  return `Select the single best 0-based option index for each question. Avoid WRONG indices. Return ONLY JSON {"a":[...]} with exactly ${items.length} integers.\n\n${list}`;
}

function parseSingleIndices(raw, items) {
  const m = String(raw || "").match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : raw);
  const arr = Array.isArray(parsed.a) ? parsed.a : Array.isArray(parsed) ? parsed : [];
  return items.map((it, i) => {
    const v = Number(arr[i]);
    const wrong = new Set(it.wrongIndices || []);
    return Number.isInteger(v) && v >= 0 && v < it.o.length && (!wrong.has(v) || wrong.size >= it.o.length)
      ? v
      : firstValidFallback(it);
  });
}

async function askAI(items) {
  let cloudErr = null;
  if (hasCloudAPI()) {
    const prompt = buildSinglePrompt(items);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text } = await callCloudAI(prompt);
        return parseSingleIndices(text, items);
      } catch (e) {
        cloudErr = e;
        if (attempt < 2) await sleep(800);
      }
    }
  }
  if (USE_OLLAMA) {
    const out = [];
    for (let i = 0; i < items.length; i += 3) {
      const sub = items.slice(i, i + 3);
      try {
        const { text } = await callOllama(buildSinglePrompt(sub));
        out.push(...parseSingleIndices(text, sub));
      } catch (oe) {
        log(`  [OLLAMA WARN] ${oe.message}`);
        sub.forEach(it => out.push(firstValidFallback(it)));
      }
    }
    return out;
  }
  throw cloudErr || new Error("No AI available");
}

function buildMultiPrompt(items) {
  const list = items
    .map((it, i) => `${i}: ${it.q}\nOptions (ALL correct): ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}`)
    .join("\n\n");
  return `For each multi-select question pick ALL correct 0-based indices. Return ONLY JSON {"m":[[...],[...]]} with exactly ${items.length} integer arrays.\n\n${list}`;
}

function parseMultiIndices(raw, items) {
  const m = String(raw || "").match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : raw);
  const arr = Array.isArray(parsed.m) ? parsed.m : Array.isArray(parsed.a) ? parsed.a : [];
  return items.map((it, i) => {
    const sub = Array.isArray(arr[i]) ? arr[i] : [arr[i]];
    const valid = Array.from(new Set(sub.map(Number).filter(v => Number.isInteger(v) && v >= 0 && v < it.o.length)));
    return valid.length ? valid : [0];
  });
}

async function askAIMulti(items) {
  let cloudErr = null;
  if (hasCloudAPI()) {
    const prompt = buildMultiPrompt(items);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text } = await callCloudAI(prompt);
        return parseMultiIndices(text, items);
      } catch (e) {
        cloudErr = e;
        if (attempt < 2) await sleep(800);
      }
    }
  }
  if (USE_OLLAMA) {
    const out = [];
    for (let i = 0; i < items.length; i += 2) {
      const sub = items.slice(i, i + 2);
      try {
        const { text } = await callOllama(buildMultiPrompt(sub));
        out.push(...parseMultiIndices(text, sub));
      } catch (oe) {
        log(`  [OLLAMA WARN] (multi) ${oe.message}`);
        sub.forEach(() => out.push([0]));
      }
    }
    return out;
  }
  throw cloudErr || new Error("No AI available");
}

// ========================== 5. MOODLE HTTP SESSION ==========================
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
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")]
        : [];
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
        const res = await fetch(curUrl, { ...fetchOpts, headers, ...timeoutSig(FETCH_TIMEOUT_MS) });
        if ([429, 502, 503, 504].includes(res.status) && attempt < FETCH_RETRIES) {
          try { await res.arrayBuffer(); } catch (_) {}
          const wait = 1200 * Math.pow(2, attempt - 1);
          log(`  [NET RETRY] HTTP ${res.status} on ${labelUrl.slice(0, 50)}...`);
          await sleep(wait);
          continue;
        }
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt < FETCH_RETRIES && isTransientNetErr(e)) {
          await sleep(1200 * Math.pow(2, attempt - 1));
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
    const headers = { "User-Agent": "Mozilla/5.0 Chrome/124.0.0.0", ...(opts.headers || {}) };

    for (let redir = 0; redir < 8; redir++) {
      const h = { ...headers };
      const ck = this.cookieHeader();
      if (ck) h.Cookie = ck;
      const fetchOpts = { method, headers: h, redirect: "manual" };
      if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") fetchOpts.body = body;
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
          log("  [SESSION] Expired — re-logging in...");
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
    const fn = norm(
      res.$(".usertext, #user-menu-toggle .usertext, .logininfo a[href*='user/profile.php']").first().text()
    );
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
          body: JSON.stringify([
            {
              index: 0,
              methodname: "core_completion_update_activity_completion_status_manually",
              args: { cmid: Number(cmid), completed: true }
            }
          ])
        }
      );
      if (res.ok) return true;
    } catch (_) {}
    try {
      await this.postForm(
        `${BASE_URL}/course/togglecompletion.php`,
        new URLSearchParams({ id: String(cmid), completionstate: "1", sesskey: this.sesskey })
      );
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
    if (["submit", "button", "image"].includes(type)) return;
    p.append(name, $el.val() ?? "");
  });
  return p;
}

// ========================== 6. FAST CERT-FIRST SCANNER ==========================
const isFinalQuizName = (name) =>
  /\bfinal\b|final\s*(?:assessment|exam|quiz|test)|course\s*(?:exam|assessment|test)|comprehensive|summative/i.test(name || "");
const isSurveyQuizName = (name) => /survey|feedback|poll|questionnaire/i.test(name || "");
const isCertHref = (href) => /customcert|simplecertificate|coursecertificate|\/mod\/certificate\//i.test(href || "");

function isDone($, $el) {
  const btn = $el.find('button[data-action="toggle-manual-completion"]');
  if (btn.length) return btn.attr("data-toggletype") === "manual:undo";
  const txt = norm(
    $el.find('[data-region="completion-info"], .completioninfo, .automatic-completion-conditions, .activity-completion').text()
  );
  if (/To do|Not completed/i.test(txt)) return false;
  if (/\bDone\b|\bCompleted\b/i.test(txt)) return true;
  return $el.find(".completion_complete, [data-value='1']").length > 0 && !/To do/i.test($el.text());
}

function extractItems($, pageUrl) {
  const items = new Map();
  const cert = { found: false, open: false, href: "" };

  $("li.activity, .activity-item").each((_, li) => {
    const $li = $(li);
    const fullText = norm($li.text());
    const a = $li.find('a[href*="/mod/"][href*="/view.php"]').first();
    const rawHref = a.attr("href") || "";
    const absHref = rawHref ? new URL(rawHref, pageUrl).toString().split("#")[0] : "";
    const isRestricted =
      $li.find(".availabilityinfo, .isrestricted").length > 0 ||
      /not available unless|restricted/i.test(fullText) ||
      $li.hasClass("dimmed");
    const looksCert = /\bcertificate\b/i.test(fullText) || isCertHref(absHref);

    if (looksCert) {
      cert.found = true;
      if (absHref && !isRestricted) {
        cert.open = true;
        cert.href = absHref;
      }
    }
    if (!absHref || isRestricted || !/\/mod\/[^/]+\/view\.php/i.test(absHref)) return;
    const name = norm(a.text()) || "Activity";
    items.set(absHref, {
      href: absHref,
      cmid: new URL(absHref).searchParams.get("id") || "",
      name,
      done: isDone($, $li),
      isQuiz: /\/mod\/quiz\/view\.php/i.test(absHref) && !isSurveyQuizName(name),
      isFinal: /\/mod\/quiz\/view\.php/i.test(absHref) && isFinalQuizName(name),
      isCert: looksCert
    });
  });

  $(".courseindex-item, [data-for='cm']").each((_, ci) => {
    const $ci = $(ci);
    const a = $ci.find('a[href*="/mod/"][href*="/view.php"]').first();
    const rawHref = a.attr("href") || "";
    if (!rawHref) return;
    const absHref = new URL(rawHref, pageUrl).toString().split("#")[0];
    const name = norm(a.text()) || "Activity";
    const locked = $ci.find(".fa-lock, .icon[title*='Restricted']").length > 0;
    const looksCert = /\bcertificate\b/i.test(name) || isCertHref(absHref);
    if (looksCert) {
      cert.found = true;
      if (!locked) { cert.open = true; cert.href = absHref; }
    }
    if (items.has(absHref) || locked) return;
    items.set(absHref, {
      href: absHref,
      cmid: new URL(absHref).searchParams.get("id") || "",
      name,
      done: $ci.find(".completion_complete, [data-value='1']").length > 0,
      isQuiz: /\/mod\/quiz\/view\.php/i.test(absHref) && !isSurveyQuizName(name),
      isFinal: /\/mod\/quiz\/view\.php/i.test(absHref) && isFinalQuizName(name),
      isCert: looksCert
    });
  });

  return { items: Array.from(items.values()), cert };
}

function collectSectionUrls($, pageUrl, courseId) {
  const list = [];
  const seen = new Set();
  $('a[href*="/course/section.php?id="], a[href*="/course/view.php"]').each((_, a) => {
    try {
      const $a = $(a);
      const u = new URL($a.attr("href"), pageUrl);
      u.hash = "";
      const s = u.toString();
      if (seen.has(s)) return;
      const isSec =
        (u.pathname.includes("/course/section.php") && u.searchParams.get("id")) ||
        (u.pathname.includes("/course/view.php") && u.searchParams.get("id") === String(courseId) && u.searchParams.get("section"));
      if (!isSec) return;
      seen.add(s);
      list.push({ url: s, label: norm($a.text()) });
    } catch (_) {}
  });
  return list;
}

/**
 * FAST CERT-FIRST CHECK:
 * Opens main course page ONCE. If Certificate is OPEN there (or in the
 * likely certificate/final sections), returns fastHit=true immediately so
 * ZERO notes or quizzes are scanned or touched!
 */
async function fastCheckCertOpen(session, courseId) {
  const url = `${BASE_URL}/course/view.php?id=${courseId}`;
  let page = null;
  for (let a = 1; a <= 3; a++) {
    try { page = await session.getHtml(url); break; }
    catch (e) { if (a >= 3) throw e; await sleep(1500 * a); }
  }
  if (/\/login\/|\/enrol\//i.test(page.url)) {
    return { ok: false, fastHit: false, cert: { found: false, open: false, href: "" }, page, items: [], scannedSecs: new Map(), secObjs: [] };
  }

  const mainRes = extractItems(page.$, page.url);
  if (mainRes.cert.open) {
    return { ok: true, fastHit: true, cert: mainRes.cert, page, items: mainRes.items, scannedSecs: new Map(), secObjs: [] };
  }

  const secObjs = collectSectionUrls(page.$, page.url, courseId).slice(0, 30);
  const priority = new Set();
  secObjs.forEach((s, idx) => {
    if (/cert|final|award|badge|complete|download|exam/i.test(s.label) || idx >= secObjs.length - 2) {
      priority.add(s.url);
    }
  });

  const scannedSecs = new Map();
  const cert = { ...mainRes.cert };

  if (priority.size > 0) {
    await runPool(Array.from(priority), Math.min(4, EFFECTIVE_NOTE_CONC), async su => {
      if (cert.open) return;
      try {
        const sp = await session.getHtml(su);
        const r = extractItems(sp.$, sp.url);
        scannedSecs.set(su, r);
        if (r.cert.found) {
          cert.found = true;
          if (r.cert.open) { cert.open = true; cert.href = r.cert.href; }
        }
      } catch (_) {}
    });
    if (cert.open) {
      return { ok: true, fastHit: true, cert, page, items: mainRes.items, scannedSecs, secObjs };
    }
  }

  if (RUN_MODE === "cert_only") {
    const rest = secObjs.map(s => s.url).filter(u => !scannedSecs.has(u));
    if (rest.length > 0 && !cert.open) {
      await runPool(rest, EFFECTIVE_NOTE_CONC, async su => {
        if (cert.open) return;
        try {
          const sp = await session.getHtml(su);
          const r = extractItems(sp.$, sp.url);
          scannedSecs.set(su, r);
          if (r.cert.found) {
            cert.found = true;
            if (r.cert.open) { cert.open = true; cert.href = r.cert.href; }
          }
        } catch (_) {}
      });
    }
  }

  return { ok: true, fastHit: cert.open, cert, page, items: mainRes.items, scannedSecs, secObjs };
}

async function scanCourse(session, courseId, seed = null) {
  let page = seed?.page || null;
  const scannedSecs = seed?.scannedSecs || new Map();

  if (!page) {
    const url = `${BASE_URL}/course/view.php?id=${courseId}`;
    for (let a = 1; a <= 3; a++) {
      try { page = await session.getHtml(url); break; }
      catch (e) { if (a >= 3) throw e; await sleep(1500 * a); }
    }
    if (/\/login\/|\/enrol\//i.test(page.url)) return { ok: false, items: [], cert: { found: false, open: false, href: "" } };
  }

  const all = new Map();
  let { items, cert } = extractItems(page.$, page.url);
  items.forEach(it => all.set(it.href, it));

  for (const r of scannedSecs.values()) {
    r.items.forEach(it => { if (!all.has(it.href)) all.set(it.href, it); });
    if (r.cert.found) { cert.found = true; if (r.cert.open) { cert.open = true; cert.href = r.cert.href; } }
  }

  const secObjs = seed?.secObjs || collectSectionUrls(page.$, page.url, courseId).slice(0, 30);
  const todoSecs = secObjs.map(s => s.url).filter(u => !scannedSecs.has(u));

  await runPool(todoSecs, EFFECTIVE_NOTE_CONC, async su => {
    try {
      const sp = await session.getHtml(su);
      const r = extractItems(sp.$, sp.url);
      r.items.forEach(it => { if (!all.has(it.href)) all.set(it.href, it); });
      if (r.cert.found) { cert.found = true; if (r.cert.open) { cert.open = true; cert.href = r.cert.href; } }
    } catch (_) {}
  });

  return { ok: true, items: Array.from(all.values()), cert };
}

// ========================== 7. NOTES & QUIZZES ==========================
async function completeNote(session, note) {
  const deadline = Date.now() + 45000;
  try {
    const res = await session.getHtml(note.href);
    if (res.url.includes("/mod/book/view.php")) {
      const chs = new Set();
      res.$('a[href*="chapterid="]').each((_, a) => {
        try { chs.add(new URL(res.$(a).attr("href"), res.url).toString().split("#")[0]); } catch (_) {}
      });
      await runPool(Array.from(chs).slice(0, 20), EFFECTIVE_NOTE_CONC, async cu => { await session.getHtml(cu).catch(() => {}); });
    }
    if (res.url.includes("/mod/lesson/view.php")) {
      let cur = res;
      for (let s = 0; s < 12 && cur && Date.now() < deadline; s++) {
        const $l = cur.$;
        const nf = $l("#region-main form").filter((_, f) => /next|continue|finish|end/i.test($l(f).text() + " " + $l(f).find("input[type=submit]").val())).first();
        if (nf.length) {
          const p = serializeForm($l, nf);
          if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
          cur = await session.postForm(new URL(nf.attr("action") || cur.url, cur.url).toString(), p).catch(() => null);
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

function parseGradeInfo($) {
  const info = { score: null, max: null, percent: null, passScore: null, passPercent: DEFAULT_PASS_PERCENT };
  const mainText = norm($("#region-main").text());

  const passM = mainText.match(/grade to pass\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)/i);
  if (passM) {
    info.passScore = parseFloat(passM[1]);
    const pMax = parseFloat(passM[2]);
    if (pMax > 0) info.passPercent = (info.passScore / pMax) * 100;
  }

  $("table.quizreviewsummary tr").each((_, tr) => {
    if (!/^grade|marks$/i.test(norm($(tr).find("th").text()))) return;
    const m = norm($(tr).find("td").text()).match(/(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)(?:\s*\(\s*(\d+(?:\.\d+)?)\s*%\s*\))?/i);
    if (m) {
      info.score = parseFloat(m[1]);
      info.max = parseFloat(m[2]);
      info.percent = m[3] ? parseFloat(m[3]) : info.max > 0 ? (info.score / info.max) * 100 : null;
    }
  });

  if (info.score === null) {
    const fgM = mainText.match(/(?:final grade|highest grade)[^0-9]{0,30}(\d+(?:\.\d+)?)\s*(?:out of|\/)\s*(\d+(?:\.\d+)?)/i);
    if (fgM) {
      info.score = parseFloat(fgM[1]);
      info.max = parseFloat(fgM[2]);
      if (info.max > 0) info.percent = (info.score / info.max) * 100;
    }
  }

  if (info.score === null) {
    $("table.quizattemptsummary tbody tr").each((_, tr) => {
      const m = norm($(tr).text()).match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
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
  const out = [];
  const seen = new Set();
  $('a[href*="/mod/quiz/review.php"]').each((_, a) => {
    try {
      const u = new URL($(a).attr("href"), pageUrl);
      u.hash = "";
      const s = u.toString();
      if (!seen.has(s)) { seen.add(s); out.push(s); }
    } catch (_) {}
  });
  return out;
}

async function learnFromReviewPage(session, reviewInput, cache) {
  const summary = { grade: null, learnedRight: 0, verifiedSelected: 0, markedWrong: 0, sawFeedback: false };
  try {
    let page = typeof reviewInput === "string" ? await session.getHtml(reviewInput) : reviewInput;
    if (!page || !page.$ || !/\/mod\/quiz\/review\.php/i.test(page.url)) return summary;

    const showAllLink = page.$('a[href*="showall=1"]').first();
    if (showAllLink.length && showAllLink.attr("href")) {
      const allPage = await session.getHtml(new URL(showAllLink.attr("href"), page.url).toString()).catch(() => null);
      if (allPage && allPage.$ && allPage.$(".que").length >= page.$(".que").length) page = allPage;
    } else if (!page.url.includes("showall=1")) {
      try {
        const u = new URL(page.url);
        u.searchParams.set("showall", "1");
        u.searchParams.delete("page");
        const allPage = await session.getHtml(u.toString()).catch(() => null);
        if (allPage && allPage.$ && allPage.$(".que").length >= page.$(".que").length) page = allPage;
      } catch (_) {}
    }

    summary.grade = parseGradeInfo(page.$);
    const visited = new Set();
    let cur = page;

    for (let rp = 0; rp < 15 && cur && cur.$; rp++) {
      if (visited.has(cur.url)) break;
      visited.add(cur.url);
      const $ = cur.$;

      $(".que").each((_, qEl) => {
        const $q = $(qEl);
        const qText = norm($q.find(".qtext").text());
        if (!qText) return;

        const isCorrect = $q.hasClass("correct");
        const isIncorrect = $q.hasClass("incorrect") || $q.hasClass("notanswered");
        if (isCorrect || isIncorrect || $q.hasClass("partiallycorrect")) summary.sawFeedback = true;

        const radios = $q.find('input[type="radio"]');
        const checkboxes = $q.find('input[type="checkbox"]').filter((__, el) => {
          const nm = String($(el).attr("name") || "");
          return nm && !/flagged/i.test(nm);
        });

        let selectedRadio = "";
        const radioOpts = [];
        radios.each((__, r) => {
          const $r = $(r);
          const id = $r.attr("id");
          const lbl = (id ? norm($q.find(`label[for="${id}"]`).text()) : "") || norm($r.parent().text());
          radioOpts.push(lbl);
          if ($r.attr("checked") !== undefined || $r.is(":checked")) selectedRadio = lbl;
        });

        const selectedChks = [];
        const chkOpts = [];
        checkboxes.each((__, c) => {
          const $c = $(c);
          const id = $c.attr("id");
          const lbl = (id ? norm($q.find(`label[for="${id}"]`).text()) : "") || norm($c.parent().text());
          chkOpts.push(lbl);
          if ($c.attr("checked") !== undefined || $c.is(":checked")) selectedChks.push(lbl);
        });

        const rightRaw = norm($q.find(".rightanswer").first().text());
        if (rightRaw) {
          summary.sawFeedback = true;
          const cleaned = cleanRightAnswerText(rightRaw);
          if (cleaned) {
            if (radios.length) {
              const mIdx = matchOptIndex(radioOpts.map(o => toFlat(stripOpt(o))), cleaned);
              storeCache(cache, qText, mIdx >= 0 ? radioOpts[mIdx] : cleaned, true);
              summary.learnedRight++;
              return;
            }
            if (checkboxes.length) {
              const cf = toFlat(cleaned);
              const matched = chkOpts.filter(o => { const of = toFlat(stripOpt(o)); return of && cf.includes(of); });
              if (matched.length) { storeMultiCache(cache, qText, matched, true); summary.learnedRight++; return; }
            }
            storeCache(cache, qText, cleaned, true);
            summary.learnedRight++;
            return;
          }
        }

        if (isCorrect) {
          if (radios.length && selectedRadio) { storeCache(cache, qText, selectedRadio, true); summary.verifiedSelected++; }
          else if (checkboxes.length && selectedChks.length) { storeMultiCache(cache, qText, selectedChks, true); summary.verifiedSelected++; }
        } else if (isIncorrect && radios.length && selectedRadio) {
          markWrongAnswer(cache, qText, selectedRadio);
          summary.markedWrong++;
        }
      });

      if (cur.url.includes("showall=1")) break;
      const nextA = $('a.mod_quiz-next-nav, a[href*="review.php"][href*="page="]')
        .filter((_, a) => /next/i.test(norm($(a).text())) || $(a).hasClass("mod_quiz-next-nav"))
        .first();
      if (nextA.length && nextA.attr("href")) {
        const nu = new URL(nextA.attr("href"), cur.url).toString();
        if (visited.has(nu)) break;
        cur = await session.getHtml(nu).catch(() => null);
      } else break;
    }
  } catch (e) {
    log(`  [REVIEW WARN] ${formatErr(e)}`);
  }
  return summary;
}

const isNoMoreAttemptsText = (txt) =>
  /no more attempts are allowed|maximum number of attempts|quiz is closed|not allowed to attempt/i.test(txt || "");

async function solveQuiz(session, quiz, cache, stats, opts = {}) {
  const { allowReattempt = false, forceAiForUnverified = false, onPage = null } = opts;
  const intro = await session.getHtml(quiz.href);
  let $ = intro.$;
  let url = intro.url;
  const mainText = norm($("#region-main").text());

  const existingReviews = getReviewLinks($, url);
  if (allowReattempt && existingReviews.length) {
    for (const rLink of existingReviews.slice(-2)) {
      const rv = await learnFromReviewPage(session, rLink, cache);
      if (rv.learnedRight || rv.verifiedSelected || rv.markedWrong) {
        log(`  [LEARN] ${quiz.name}: +${rv.learnedRight}R +${rv.verifiedSelected}V -${rv.markedWrong}W`);
      }
    }
    saveCache(cache);
  }

  let attemptPage = null;
  const contLink = $('a[href*="/mod/quiz/attempt.php"]').first();
  if (contLink.length) {
    attemptPage = await session.getHtml(new URL(contLink.attr("href"), url).toString());
  } else {
    if (isNoMoreAttemptsText(mainText)) {
      log(`  [QUIZ BLOCKED] ${quiz.name}: No more attempts.`);
      return { attempted: false, blocked: true, grade: parseGradeInfo($), sawFeedback: false };
    }
    const startForm = $('form[action*="startattempt.php"]').first();
    if (!startForm.length) return { attempted: false, blocked: true, grade: parseGradeInfo($), sawFeedback: false };
    if (!allowReattempt && /re-?attempt quiz/i.test(mainText)) {
      return { attempted: false, blocked: false, grade: parseGradeInfo($), sawFeedback: false };
    }
    const p = serializeForm($, startForm);
    const btn = startForm.find('input[name="submitbutton"], button[name="submitbutton"]').first();
    if (btn.length) p.set("submitbutton", btn.val() || "Start attempt");
    if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
    attemptPage = await session.postForm(new URL(startForm.attr("action"), url).toString(), p);

    if (attemptPage?.$?.('form[action*="startattempt.php"]').length && !attemptPage.$("#responseform").length) {
      const pf = attemptPage.$('form[action*="startattempt.php"]').first();
      const pp = serializeForm(attemptPage.$, pf);
      const pbtn = pf.find('input[name="submitbutton"], button[name="submitbutton"]').first();
      if (pbtn.length) pp.set("submitbutton", pbtn.val() || "Start attempt");
      if (session.sesskey && !pp.get("sesskey")) pp.set("sesskey", session.sesskey);
      attemptPage = await session.postForm(new URL(pf.attr("action"), attemptPage.url).toString(), pp);
    }
  }

  let prevSig = "";
  const aiBatchSize = hasCloudAPI() ? 15 : 3;

  for (let pageNum = 0; pageNum < 120; pageNum++) {
    if (!attemptPage || /summary\.php|review\.php/i.test(attemptPage.url)) break;
    $ = attemptPage.$;
    url = attemptPage.url;
    const form = $("#responseform").first();
    if (!form.length) break;

    const sig = `${url}|${$('input[name="thispage"]').val() || ""}`;
    if (sig === prevSig) break;
    prevSig = sig;
    if (onPage && (pageNum === 0 || (pageNum + 1) % 5 === 0)) onPage(pageNum + 1);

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
      if (radios.length) {
        const opts = [];
        const vals = [];
        const name = radios.first().attr("name");
        radios.each((__, r) => {
          const $r = $(r);
          const id = $r.attr("id");
          opts.push((id ? norm($q.find(`label[for="${id}"]`).text()) : "") || norm($r.parent().text()));
          vals.push($r.val());
        });
        const info = lookupCacheInfo(cache, qText, opts);
        const bypass = forceAiForUnverified && hasAnyAI() && !info.verified;
        const chosenIdx = !bypass && info.idx >= 0 ? info.idx : -1;
        const item = { q: qText, o: opts, vals, name, idx: chosenIdx, wrongIndices: info.wrongIndices };
        radioQs.push(item);
        if (chosenIdx >= 0) stats.cacheHits++;
        else uncachedRadio.push(item);
        return;
      }

      const checkboxes = $q.find('input[type="checkbox"]').filter((__, el) => {
        const nm = String($(el).attr("name") || "");
        return nm && !/flagged/i.test(nm);
      });
      if (checkboxes.length) {
        const opts = [];
        const names = [];
        const vals = [];
        checkboxes.each((__, c) => {
          const $c = $(c);
          const id = $c.attr("id");
          opts.push((id ? norm($q.find(`label[for="${id}"]`).text()) : "") || norm($c.parent().text()));
          names.push($c.attr("name"));
          vals.push($c.val() || "1");
        });
        const info = lookupCacheInfo(cache, qText, opts);
        const bypass = forceAiForUnverified && hasAnyAI() && !info.verified;
        const chosenIdxs = !bypass && info.idxs.length ? info.idxs : [];
        const item = { q: qText, o: opts, names, vals, idxs: chosenIdxs };
        chkQs.push(item);
        if (chosenIdxs.length) stats.cacheHits++;
        else uncachedChk.push(item);
      }
    });

    for (let i = 0; i < uncachedRadio.length; i += aiBatchSize) {
      const batch = uncachedRadio.slice(i, i + aiBatchSize);
      try {
        const idxs = await askAI(batch);
        batch.forEach((it, bi) => { it.idx = idxs[bi]; storeCache(cache, it.q, it.o[it.idx], false); });
        stats.aiCalls++;
      } catch (e) {
        log(`  [AI WARN] ${e.message}`);
        batch.forEach(it => { it.idx = firstValidFallback(it); });
      }
    }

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

    for (const it of radioQs) {
      if (it.name && it.idx >= 0 && it.vals[it.idx] !== undefined) params.set(it.name, it.vals[it.idx]);
    }
    for (const it of chkQs) {
      for (const nm of it.names) params.delete(nm);
      for (const idx of it.idxs) if (it.names[idx]) params.set(it.names[idx], it.vals[idx]);
    }

    const nextBtn = form.find('input[name="next"], button[name="next"]').first();
    if (nextBtn.length) params.set("next", nextBtn.val() || "Next page");
    attemptPage = await session.postForm(new URL(form.attr("action") || url, url).toString(), params);
  }

  let finishPage = attemptPage;
  if (attemptPage && /summary\.php/i.test(attemptPage.url)) {
    const $s = attemptPage.$;
    let finForm = $s('form[action*="processattempt.php"]')
      .filter((_, f) => $s(f).find('input[name="finishattempt"]').length > 0 || /submit all and finish/i.test($s(f).text()))
      .first();
    if (!finForm.length) finForm = $s('form[action*="processattempt.php"]').last();
    if (finForm.length) {
      const p = serializeForm($s, finForm);
      p.set("finishattempt", "1");
      if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
      finishPage = await session.postForm(new URL(finForm.attr("action"), attemptPage.url).toString(), p);
      stats.quizzesDone++;
    }
  }

  let rv = { grade: null, learnedRight: 0, verifiedSelected: 0, markedWrong: 0, sawFeedback: false };
  if (finishPage && /\/mod\/quiz\/review\.php/i.test(finishPage.url)) {
    rv = await learnFromReviewPage(session, finishPage, cache);
  } else {
    const postIntro = await session.getHtml(quiz.href).catch(() => null);
    if (postIntro?.$) {
      const revLinks = getReviewLinks(postIntro.$, postIntro.url);
      if (revLinks.length) rv = await learnFromReviewPage(session, revLinks[revLinks.length - 1], cache);
      else rv.grade = parseGradeInfo(postIntro.$);
    }
  }

  if (rv.grade && rv.grade.score !== null) {
    log(`  [SCORE] ${quiz.name}: ${rv.grade.score.toFixed(1)}/${rv.grade.max.toFixed(1)} (${rv.grade.percent.toFixed(1)}%)`);
  }
  if (rv.learnedRight || rv.verifiedSelected || rv.markedWrong) {
    log(`  [SELF-HEAL] ${quiz.name}: +${rv.learnedRight}R +${rv.verifiedSelected}V -${rv.markedWrong}W`);
  }

  saveCache(cache);
  return { attempted: true, blocked: false, grade: rv.grade, sawFeedback: rv.sawFeedback };
}

// ========================== 8. COMPACT LIVE TELEGRAM UI ==========================
let TG_LIVE_MSG_ID = TG_INIT_MSG_ID;
let TG_LAST_EDIT_AT = 0;
let TG_LAST_TEXT = "";
let TG_LIVE_LOCK = Promise.resolve();
let TG_DELIVERY_QUEUE = Promise.resolve();

const tgEsc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function makeBar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round((p / 100) * width);
  return "🟩".repeat(filled) + "⬜".repeat(Math.max(0, width - filled));
}

function computeOverallPct(state) {
  if (state === "completed") return 100;
  if (!RUN_ACCOUNTS.length) return 0;
  let sum = 0;
  for (const a of RUN_ACCOUNTS) {
    sum += ["success", "warning", "error"].includes(a.status) ? 100 : Math.max(0, Math.min(99, Number(a.progress) || 0));
  }
  return Math.round(sum / RUN_ACCOUNTS.length);
}

function formatCourseStrip(acct) {
  const cs = acct.courseStates || {};
  return TG_RUN_COURSES.map(cid => `${courseShort(cid)} ${cs[cid]?.badge || "⬜"}`).join("  ");
}

function buildCompactLiveText(state = "running") {
  const total = RUN_ACCOUNTS.length;
  const doneCount = RUN_ACCOUNTS.filter(a => ["success", "warning", "error"].includes(a.status)).length;
  const okCount = RUN_ACCOUNTS.filter(a => a.status === "success").length;
  const pct = computeOverallPct(state);
  const elapsed = formatDur(Date.now() - Date.parse(RUN_STARTED_AT));
  const modeTag = RUN_MODE === "cert_only" ? " • FastCert" : "";
  const icon = state === "completed" ? (okCount === total ? "✅" : "⚠️") : state === "error" ? "❌" : "⚡";

  const lines = [
    `${icon} <b>ORVIX${modeTag} • ${pct}%</b> (${doneCount}/${total}) • ${elapsed}`,
    `${makeBar(pct)}`,
    ``
  ];

  const running = RUN_ACCOUNTS.filter(a => a.status === "running");
  for (const a of running.slice(0, 6)) {
    const code = extractCodeTag(a.user);
    const nm = a.fullName ? ` ${tgEsc(a.fullName.split(" ")[0])}` : "";
    lines.push(`• <code>${tgEsc(code)}</code>${nm} <b>${Math.round(Number(a.progress) || 2)}%</b>`);
    lines.push(`  ${formatCourseStrip(a)}`);
  }

  const fin = RUN_ACCOUNTS.filter(a => ["success", "warning", "error"].includes(a.status));
  const showFin = state === "completed" ? fin.slice(0, 15) : fin.slice(-5);
  if (running.length && showFin.length) lines.push(``);
  for (const a of showFin) {
    const code = extractCodeTag(a.user);
    const nm = a.fullName ? ` ${tgEsc(a.fullName.split(" ")[0])}` : "";
    const ic = a.status === "success" ? "✅" : a.status === "warning" ? "⚠️" : "❌";
    lines.push(`${ic} <code>${tgEsc(code)}</code>${nm} • ${formatCourseStrip(a)}`);
    if (a.status !== "success" && a.failReason) {
      lines.push(`  <i>${tgEsc(String(a.failReason).slice(0, 72))}</i>`);
    }
  }
  if (fin.length > showFin.length) lines.push(`<i>+${fin.length - showFin.length} more</i>`);

  const queued = RUN_ACCOUNTS.filter(a => a.status === "queued").length;
  if (queued && state === "running") lines.push(`⏳ ወረፋ: ${queued}`);

  return lines.join("\n").slice(0, 3950);
}

function buildLiveMarkup(state = "running") {
  if (state === "running") {
    return {
      inline_keyboard: [[
        { text: "🔄 Refresh", callback_data: "ctl_status" },
        { text: "⛔ Stop", callback_data: "ctl_stop" }
      ]]
    };
  }
  const hasFailed = RUN_ACCOUNTS.some(a => a.status === "warning" || a.status === "error");
  const row = [{ text: "🚀 Run", callback_data: "m_pick:full" }];
  if (hasFailed) row.push({ text: "🔄 Retry", callback_data: "ctl_retry" });
  row.push({ text: "🏠 Menu", callback_data: "ctl_menu" });
  return { inline_keyboard: [row] };
}

let TG_BACKOFF_UNTIL = 0;

async function tgApiJson(method, payload, timeoutMs = 15000) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID) return { ok: false, description: "missing_creds" };
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...timeoutSig(timeoutMs),
      body: JSON.stringify(payload)
    });
    return await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  } catch (e) {
    return { ok: false, description: e?.message || "network_error" };
  }
}

function tgUpdateLiveProgress(state = "running", force = false) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID) return Promise.resolve();
  const now = Date.now();
  if (state === "running" && now < TG_BACKOFF_UNTIL) return Promise.resolve();
  if (!force && now - TG_LAST_EDIT_AT < 12000) return Promise.resolve();
  TG_LAST_EDIT_AT = now;

  TG_LIVE_LOCK = TG_LIVE_LOCK.then(async () => {
    if (state === "running" && Date.now() < TG_BACKOFF_UNTIL) return;
    const text = buildCompactLiveText(state);
    if (!force && text === TG_LAST_TEXT) return;
    const reply_markup = buildLiveMarkup(state);

    if (TG_LIVE_MSG_ID > 0) {
      const r = await tgApiJson("editMessageText", {
        chat_id: TG_ADMIN_ID,
        message_id: TG_LIVE_MSG_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup
      });
      const desc = String(r?.description || "");
      if (r?.ok || /not modified/i.test(desc)) {
        TG_LAST_TEXT = text;
        TG_LAST_EDIT_AT = Date.now();
        return;
      }
      if (r?.error_code === 429 || r?.parameters?.retry_after) {
        const waitSec = Math.max(5, Number(r?.parameters?.retry_after) || 15);
        TG_BACKOFF_UNTIL = Date.now() + waitSec * 1000;
        log(`  [TG 429] Waiting ${waitSec}s before next edit...`, { level: "warn" });
        return;
      }
      const msgGone = /message to edit not found|message_id_invalid|message can't be edited|chat not found/i.test(desc);
      if (!msgGone) {
        // Temporary network/timeout error -> keep editing the SAME message next time!
        log(`  [TG EDIT SKIP] ${desc || "unknown error"}`, { level: "warn" });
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
    if (sent?.ok && sent.result?.message_id) {
      TG_LIVE_MSG_ID = sent.result.message_id;
      TG_LAST_TEXT = text;
      TG_LAST_EDIT_AT = Date.now();
    }
  }).catch(() => {});

  return TG_LIVE_LOCK;
}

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
        ...timeoutSig(45000),
        body: form
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        log(`  [TG SENT] ${endpoint} -> ${path.basename(filePath)}`, { level: "ok" });
        return true;
      }
      if (attempt < 2) { await sleep(1500); continue; }
      log(`  [TG WARN] ${endpoint}: ${data.description || "HTTP " + res.status}`, { level: "warn" });
      return false;
    } catch (e) {
      if (attempt < 2) { await sleep(1500); continue; }
      log(`  [TG WARN] ${endpoint}: ${formatErr(e)}`, { level: "warn" });
      return false;
    }
  }
  return false;
}

function queueStudentDelivery(acct) {
  if (!TG_BOT_TOKEN || !TG_ADMIN_ID || !acct) return Promise.resolve();

  const job = async () => {
    const code = extractCodeTag(acct.user);
    const label = acct.fullName
      ? `${tgEsc(acct.fullName)} (<code>${tgEsc(code)}</code>)`
      : `<code>${tgEsc(code)}</code>`;

    const batch = (acct.pendingTgCerts || []).slice().sort((a, b) => (Number(a.courseId) || 99) - (Number(b.courseId) || 99));
    const openCids = batch.map(b => b.courseId).join(",");

    if (batch.length) {
      if (DELIVERY_MODE === "img" || DELIVERY_MODE === "both") {
        const pdfBtn = {
          inline_keyboard: [[{ text: `📄 PDF (${code})`, callback_data: safeCbData("pdf_get:", code, `:${openCids}`) }]]
        };
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          if (item.pngPath && fs.existsSync(item.pngPath)) {
            await tgSendFile(
              "sendPhoto",
              "photo",
              item.pngPath,
              "image/png",
              `<b>${courseTag(item.courseId)}</b> • ${label}`,
              DELIVERY_MODE === "img" && i === batch.length - 1 ? pdfBtn : null
            );
          }
        }
      }
      if (DELIVERY_MODE === "pdf" || DELIVERY_MODE === "both") {
        for (const item of batch) {
          if (item.pdfPath && fs.existsSync(item.pdfPath)) {
            await tgSendFile(
              "sendDocument",
              "document",
              item.pdfPath,
              "application/pdf",
              `📄 <b>${courseTag(item.courseId)}</b> • ${label}`
            );
          }
        }
      }
    }

    if (RUN_MODE === "cert_only") {
      const locked = getFailedCourses(acct);
      if (locked.length) {
        await tgApiJson("sendMessage", {
          chat_id: TG_ADMIN_ID,
          text: `🔒 <b>${tgEsc(code)}</b> • ${locked.map(courseShort).join(", ")} ገና አልተከፈተም።`,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[{ text: `🚀 ሥራ (${locked.map(courseShort).join(",")})`, callback_data: safeCbData("run_one:", code, `:${locked.join(",")}`) }]]
          }
        });
      }
    }

    await tgUpdateLiveProgress("running", true);
  };

  TG_DELIVERY_QUEUE = TG_DELIVERY_QUEUE.then(job, job).catch(() => {});
  return TG_DELIVERY_QUEUE;
}

// ========================== 9. CERTIFICATE DOWNLOADER ==========================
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

async function downloadCert(session, href, courseId) {
  if (!href) return { pdf: null, png: null, warn: "Missing cert URL" };
  try {
    let r = await fetchPdf(session, href);
    if (!r.isPdf && r.html) {
      const $ = cheerio.load(r.html);
      const form = $("#region-main form")
        .filter((_, f) => /cert|download|issue/i.test(($(f).attr("action") || "") + " " + $(f).text()))
        .first();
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
        const u = new URL(href);
        u.searchParams.set("downloadown", "1");
        r = await fetchPdf(session, u.toString());
      }
    }

    if (!r.isPdf) {
      const title = r.html ? norm(cheerio.load(r.html)("title").text()).slice(0, 50) : "";
      return { pdf: null, png: null, warn: `Not PDF (${title || r.url.slice(0, 45)})` };
    }

    fs.mkdirSync(CERT_DIR, { recursive: true });
    const nm = session.fullName ? `${safeName(session.fullName)}_${safeName(session.username)}` : safeName(session.username);
    const baseFn = `${nm}_${courseTag(courseId)}`;
    const pdfRel = `certificates/${baseFn}.pdf`;
    const pngRel = `certificates/${baseFn}.png`;
    const pdfPath = path.join(CERT_DIR, `${baseFn}.pdf`);
    const pngPrefix = path.join(CERT_DIR, baseFn);
    fs.writeFileSync(pdfPath, r.buf);
    log(`  [CERT PDF] ${pdfRel} (${(r.buf.length / 1024).toFixed(0)} KB)`);

    const curAcct = getCurrentAcct();
    if (curAcct && !curAcct.files.includes(pdfRel)) curAcct.files.push(pdfRel);

    let savedPng = null;
    if (DELIVERY_MODE !== "pdf" || !fs.existsSync(`${pngPrefix}.png`)) {
      try {
        execSync(`pdftoppm -png -r 180 -singlefile "${pdfPath}" "${pngPrefix}"`, { stdio: "pipe" });
        if (fs.existsSync(`${pngPrefix}.png`)) {
          log(`  [CERT IMG] ${pngRel}`);
          savedPng = pngRel;
          if (curAcct && !curAcct.files.includes(pngRel)) curAcct.files.push(pngRel);
        }
      } catch (e) {
        log(`  [CERT IMG WARN] ${(e.message || "").slice(0, 70)}`);
      }
    } else {
      savedPng = pngRel;
    }

    if (curAcct) {
      if (!Array.isArray(curAcct.pendingTgCerts)) curAcct.pendingTgCerts = [];
      const rec = { courseId: String(courseId), pngPath: savedPng ? `${pngPrefix}.png` : "", pdfPath };
      const idx = curAcct.pendingTgCerts.findIndex(x => String(x.courseId) === String(courseId));
      if (idx >= 0) curAcct.pendingTgCerts[idx] = rec;
      else curAcct.pendingTgCerts.push(rec);
    }

    return { pdf: pdfRel, png: savedPng, warn: "" };
  } catch (e) {
    return { pdf: null, png: null, warn: formatErr(e) };
  }
}

// ========================== 10. RETRY LOCKED CERTIFICATES ==========================
async function retryLockedCertificate(session, acct, cid, initialScan, cache, stats, results, courseDet) {
  let lastScan = initialScan;
  let forceAiNext = false;
  let roundsRun = 0;
  let noMoreAttempts = false;

  for (let round = 1; round <= MAX_CERT_RETRIES; round++) {
    if (lastScan.cert.open) return { cert: lastScan.cert, scan: lastScan };
    const finalQ = lastScan.items.filter(it => it.isQuiz && it.isFinal);
    const otherQ = lastScan.items.filter(it => it.isQuiz && !it.isFinal && /assessment|exam|quiz/i.test(it.name));
    const targets = finalQ.length ? finalQ : otherQ;
    if (!targets.length) {
      courseDet.failReason = "No Final/Quiz found to retry";
      return { cert: lastScan.cert, scan: lastScan };
    }

    roundsRun = round;
    courseDet.retryRounds = round;
    const scoreTxt = courseDet.finalPercent !== null ? ` ${Math.round(courseDet.finalPercent)}%` : "";
    setCourseLive(acct, cid, `🔁 ${round}/${MAX_CERT_RETRIES}${scoreTxt}`, 88 + Math.min(8, round * 2), `${courseShort(cid)} Retry ${round}/${MAX_CERT_RETRIES}`, true);
    log(`  [${courseShort(cid)}] LOCKED -> Retry ${round}/${MAX_CERT_RETRIES}${forceAiNext ? " (fresh AI)" : ""}`);

    let anyAttempted = false;
    let sawFeedback = false;
    let allFinalsPassed = finalQ.length > 0;

    for (const q of targets) {
      try {
        const res = await solveQuiz(session, q, cache, stats, {
          allowReattempt: true,
          forceAiForUnverified: forceAiNext,
          onPage: (pg) => setCourseLive(acct, cid, `🔁 ${round}/${MAX_CERT_RETRIES} p${pg}`, 90, `${courseShort(cid)} Retry ${round} p${pg}`)
        });
        if (res.attempted) anyAttempted = true;
        if (res.blocked) noMoreAttempts = true;
        if (res.sawFeedback) sawFeedback = true;
        if (res.grade?.score !== null && res.grade?.score !== undefined) {
          if (courseDet.finalScore === null || res.grade.score >= courseDet.finalScore) {
            courseDet.finalQuizName = q.name;
            courseDet.finalScore = res.grade.score;
            courseDet.finalMax = res.grade.max;
            courseDet.finalPercent = Number(res.grade.percent.toFixed(1));
            courseDet.passPercent = Number(res.grade.passPercent.toFixed(0));
          }
        }
        if (finalQ.length && (!res.grade || res.grade.percent === null || res.grade.percent < res.grade.passPercent)) {
          allFinalsPassed = false;
        }
      } catch (e) {
        allFinalsPassed = false;
        courseDet.lastError = formatErr(e);
        log(`  [RETRY WARN] ${q.name}: ${formatErr(e)}`);
      }
    }

    lastScan = await scanCourse(session, cid);
    if (!lastScan.ok) return { cert: lastScan.cert, scan: lastScan };
    if (!lastScan.cert.open) {
      const pendingNotes = lastScan.items.filter(it => !it.done && !it.isQuiz && !it.isCert);
      if (pendingNotes.length) {
        await runPool(pendingNotes, EFFECTIVE_NOTE_CONC, n => completeNote(session, n));
        lastScan = await scanCourse(session, cid);
      }
    }

    saveCache(cache);
    saveStatus("running", results);
    if (lastScan.cert.open) {
      log(`  [${courseShort(cid)}] CERTIFICATE UNLOCKED (Round ${round})!`);
      courseDet.failReason = "";
      return { cert: lastScan.cert, scan: lastScan };
    }

    if (!anyAttempted || allFinalsPassed) {
      if (finalQ.length && otherQ.length) {
        for (const oq of otherQ) {
          const intro = await session.getHtml(oq.href).catch(() => null);
          if (!intro?.$) continue;
          const g = parseGradeInfo(intro.$);
          if (g.percent !== null && g.percent < g.passPercent) {
            await solveQuiz(session, oq, cache, stats, { allowReattempt: true, forceAiForUnverified: true });
          }
        }
        lastScan = await scanCourse(session, cid);
        if (lastScan.cert.open) {
          courseDet.failReason = "";
          return { cert: lastScan.cert, scan: lastScan };
        }
      }
      if (!anyAttempted) { noMoreAttempts = true; break; }
    }

    if (!sawFeedback && hasAnyAI()) forceAiNext = true;
  }

  const parts = [];
  if (courseDet.finalPercent !== null) parts.push(`${Math.round(courseDet.finalPercent)}% < ${courseDet.passPercent}%`);
  if (noMoreAttempts) parts.push("max attempts");
  const nLeft = lastScan.items.filter(it => !it.done && !it.isQuiz && !it.isCert).length;
  const qLeft = lastScan.items.filter(it => !it.done && it.isQuiz).length;
  if (nLeft) parts.push(`${nLeft} notes left`);
  if (qLeft) parts.push(`${qLeft} quizzes left`);
  if (courseDet.lastError) parts.push(courseDet.lastError.slice(0, 40));
  courseDet.failReason = parts.join(" • ") || `Locked (${roundsRun} retries)`;
  return { cert: lastScan.cert, scan: lastScan };
}

// ========================== 11. STUDENT WORKER ==========================
async function processStudent(st, courses, cache, results) {
  const t0 = Date.now();
  const acct = {
    user: st.u,
    file: `${safeLogSlug(st.u)}.json`,
    fullName: "",
    loggedIn: false,
    status: "running",
    phase: "Login...",
    progress: 2,
    startedAt: new Date(t0).toISOString(),
    endedAt: "",
    durationMs: 0,
    quizzesDone: 0,
    cacheHits: 0,
    aiCalls: 0,
    certs: {},
    courseDetails: {},
    courseStates: Object.fromEntries(courses.map(c => [c, { badge: "⬜", pct: 0 }])),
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
    beginStep(acct, "login", "Login");
    const session = new MoodleSession();
    try {
      await session.login(st.u, st.p);
      acct.loggedIn = true;
      acct.fullName = session.fullName || "";
      stats.fullName = acct.fullName;
      acct.progress = 5;
      log(`Logged in: ${acct.fullName || st.u}`, { level: "ok" });
      endStep(acct, "success");
      tgUpdateLiveProgress("running", false);

      for (const cid of courses) {
        const cTag = courseShort(cid);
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

        beginStep(acct, `c${cid}-main`, `${cTag} — Fast Check`);
        setCourseLive(acct, cid, "🔎", 5, `${cTag} Checking cert`);

        try {
          const fast = await fastCheckCertOpen(session, cid);
          if (!fast.ok) {
            stats.certs[cid] = "N/A";
            acct.certs[cid] = "N/A";
            courseDet.status = "N/A";
            courseDet.failReason = "Not enrolled";
            setCourseLive(acct, cid, "—", 100);
            endStep(acct, "warning");
            continue;
          }

          let finalCert = fast.cert;
          let lastScan = { ok: true, items: fast.items, cert: fast.cert };

          if (fast.fastHit && finalCert.open) {
            log(`[FAST CERT] ${cTag} already OPEN — skipped all notes & quizzes!`, { level: "ok" });
          } else if (RUN_MODE === "cert_only") {
            log(`[FAST CERT] ${cTag} not open yet (cert_only — stopped).`, { level: "warn" });
          } else {
            let firstSeed = fast;
            const triedNotes = new Map();
            const triedQuizzes = new Set();

            for (let pass = 1; pass <= 6; pass++) {
              const scan = await scanCourse(session, cid, firstSeed);
              firstSeed = null;
              if (!scan.ok) {
                stats.certs[cid] = "N/A";
                acct.certs[cid] = "N/A";
                courseDet.status = "N/A";
                lastScan = scan;
                break;
              }
              lastScan = scan;
              finalCert = scan.cert;
              if (scan.cert.open) {
                log(`[${cTag}] Certificate unlocked during pass ${pass}!`, { level: "ok" });
                break;
              }

              const notes = scan.items.filter(it => !it.done && !it.isQuiz && !it.isCert && (triedNotes.get(it.href) || 0) < 2);
              const quizzes = scan.items.filter(it => !it.done && it.isQuiz && !triedQuizzes.has(it.href));
              courseDet.notesLeft = notes.length;
              courseDet.quizzesLeft = quizzes.length;
              log(`[${cTag}] Pass ${pass}: ${notes.length} notes | ${quizzes.length} quizzes`);
              if (!notes.length && !quizzes.length) break;

              if (notes.length) {
                let nDone = 0;
                const nTotal = notes.length;
                notes.forEach(n => triedNotes.set(n.href, (triedNotes.get(n.href) || 0) + 1));
                setCourseLive(acct, cid, `⏳ N 0/${nTotal}`, 12);
                await runPool(notes, EFFECTIVE_NOTE_CONC, async n => {
                  await completeNote(session, n);
                  nDone++;
                  if (nDone === nTotal || nDone % 5 === 0) {
                    setCourseLive(acct, cid, `⏳ N ${nDone}/${nTotal}`, 12 + Math.round((nDone / nTotal) * 33));
                  }
                });
              }

              if (quizzes.length) {
                quizzes.forEach(q => triedQuizzes.add(q.href));
                const regularQ = quizzes.filter(q => !q.isFinal);
                const finalQ = quizzes.filter(q => q.isFinal);
                let qDone = 0;
                const qTotal = regularQ.length;

                if (regularQ.length) {
                  setCourseLive(acct, cid, `⏳ Q 0/${qTotal}`, 48);
                  await runPool(regularQ, EFFECTIVE_QUIZ_CONC, async q => {
                    try {
                      log(`[${cTag}] Quiz: ${q.name}`);
                      await solveQuiz(session, q, cache, stats, { allowReattempt: false });
                    } catch (e) {
                      log(`[QUIZ WARN] ${q.name}: ${formatErr(e)}`);
                    } finally {
                      qDone++;
                      setCourseLive(acct, cid, `⏳ Q ${qDone}/${qTotal}`, 48 + Math.round((qDone / qTotal) * 28));
                    }
                  });
                }

                for (const fq of finalQ) {
                  try {
                    setCourseLive(acct, cid, `⏳ Final`, 78);
                    log(`[${cTag}] Final: ${fq.name}`);
                    const fRes = await solveQuiz(session, fq, cache, stats, {
                      allowReattempt: false,
                      onPage: (pg) => setCourseLive(acct, cid, `⏳ Final p${pg}`, 78 + Math.min(10, Math.round(pg / 8)))
                    });
                    if (fRes?.grade?.score !== null && fRes?.grade?.score !== undefined) {
                      courseDet.finalQuizName = fq.name;
                      courseDet.finalScore = fRes.grade.score;
                      courseDet.finalMax = fRes.grade.max;
                      courseDet.finalPercent = Number(fRes.grade.percent.toFixed(1));
                      courseDet.passPercent = Number(fRes.grade.passPercent.toFixed(0));
                    }
                  } catch (e) {
                    courseDet.lastError = formatErr(e);
                    log(`[QUIZ WARN] ${fq.name}: ${formatErr(e)}`);
                  }
                }
              }

              acct.quizzesDone = stats.quizzesDone;
              acct.cacheHits = stats.cacheHits;
              acct.aiCalls = stats.aiCalls;
              saveCache(cache);
              saveAccountLog(acct);
              saveStatus("running", results);
            }
          }
          endStep(acct);

          if (RUN_MODE === "full" && lastScan.ok && finalCert.found && !finalCert.open) {
            beginStep(acct, `c${cid}-retry`, `${cTag} — Retry`);
            const rr = await retryLockedCertificate(session, acct, cid, lastScan, cache, stats, results, courseDet);
            finalCert = rr.cert;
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
            beginStep(acct, `c${cid}-cert`, `${cTag} — Cert`);
            setCourseLive(acct, cid, "📥", 96);
            const dl = await downloadCert(session, finalCert.href, cid);
            if (dl.pdf) courseDet.pdf = dl.pdf;
            if (dl.png) courseDet.png = dl.png;
            if (!dl.pdf && dl.warn) courseDet.failReason = dl.warn;
            setCourseLive(acct, cid, dl.pdf ? "✅" : "⚠️", 100);
            endStep(acct, dl.pdf ? "success" : "warning");
          } else if (lastScan.ok && stats.certs[cid] !== "N/A") {
            const cStat = finalCert.found || RUN_MODE === "cert_only" ? "LOCKED" : "N/A";
            stats.certs[cid] = cStat;
            acct.certs[cid] = cStat;
            courseDet.status = cStat;
            if (cStat === "LOCKED" && !courseDet.failReason) {
              courseDet.failReason = RUN_MODE === "cert_only" ? "Not unlocked yet" : "Locked";
            }
            const scTag = courseDet.finalPercent !== null ? ` ${Math.round(courseDet.finalPercent)}%` : "";
            setCourseLive(acct, cid, cStat === "LOCKED" ? `🔒${scTag}` : "—", 100);
          }

          courseDet.updatedAt = new Date().toISOString();
          stats.files = acct.files.slice();
          saveCache(cache);
          saveAccountLog(acct);
          saveStatus("running", results);
        } catch (cErr) {
          const msg = formatErr(cErr);
          log(`[COURSE ${cid} ERROR] ${msg}`);
          stats.certs[cid] = "ERROR";
          acct.certs[cid] = "ERROR";
          courseDet.status = "ERROR";
          courseDet.failReason = msg;
          courseDet.lastError = msg;
          setCourseLive(acct, cid, "❌", 100);
          endStep(acct, "error");
        }
      }

      acct.durationMs = Date.now() - t0;
      acct.progress = 100;
      stats.durationMs = acct.durationMs;
      stats.files = acct.files.slice();
      const hasErr = Object.values(acct.certs).some(v => v === "ERROR");
      const hasLocked = Object.values(acct.certs).some(v => v === "LOCKED");
      acct.status = hasErr ? "error" : hasLocked ? "warning" : "success";
      acct.phase = acct.status === "success" ? "Done" : hasLocked ? "Locked" : "Error";
      acct.failReason = buildFailSummary(acct);
      stats.failReason = acct.failReason;
      log(`<<< Done ${st.u} (${formatDur(acct.durationMs)}) | Qz:${stats.quizzesDone} Cache:${stats.cacheHits} AI:${stats.aiCalls}`);
    } catch (err) {
      const msg = formatErr(err);
      log(`[ERROR] ${st.u}: ${msg}`);
      stats.error = msg;
      stats.failReason = msg;
      acct.error = msg;
      acct.failReason = msg;
      acct.status = "error";
      acct.phase = msg.slice(0, 50);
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

    await queueStudentDelivery(acct);
    await gitPush(`done ${extractCodeTag(st.u)}`, true);
  });
}

// ========================== 12. MAIN ==========================
async function main() {
  loadPersistentIndex();
  const rawStudents = (process.env.STUDENTS || "").trim();
  const courses = (process.env.COURSES || "2,3,4")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  TG_RUN_COURSES = courses;

  const expandUser = (u) => {
    const t = String(u || "").trim();
    return /^\d+$/.test(t) ? `motta_sec${t}_@gmail.com` : t;
  };
  const students = rawStudents
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(line => {
      if (line.includes(":")) {
        const [uRaw, ...p] = line.split(":");
        const u = expandUser(uRaw);
        return { u, p: p.join(":").trim() || u };
      }
      const parts = line.split(/\s+/);
      if (parts.length === 2 && !/^\d+$/.test(parts[1])) {
        return { u: expandUser(parts[0]), p: parts[1].trim() };
      }
      const e = expandUser(line);
      return { u: e, p: e };
    });

  if (!students.length) {
    console.error("No STUDENTS supplied.");
    process.exit(1);
  }

  EFFECTIVE_PARALLEL = Math.max(1, Math.min(ACCOUNT_CONCURRENCY, students.length));
  EFFECTIVE_NOTE_CONC = Math.max(3, Math.min(CONCURRENCY, Math.floor(15 / EFFECTIVE_PARALLEL)));
  EFFECTIVE_QUIZ_CONC = Math.max(1, Math.min(QUIZ_CONCURRENCY, EFFECTIVE_PARALLEL >= 3 ? 2 : 3));

  startGhGroup("Set up & AI Preflight");
  RUN_ACCOUNTS = students.map(st => ({
    user: st.u,
    file: `${safeLogSlug(st.u)}.json`,
    fullName: "",
    status: "queued",
    phase: "Queued",
    progress: 0,
    startedAt: "",
    endedAt: "",
    durationMs: 0,
    quizzesDone: 0,
    cacheHits: 0,
    aiCalls: 0,
    certs: {},
    courseDetails: {},
    courseStates: Object.fromEntries(courses.map(c => [c, { badge: "⬜", pct: 0 }])),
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

  log(`ORVIX ${BOT_VERSION} | mode=${RUN_MODE} delivery=${DELIVERY_MODE} | Students=${students.length} x${EFFECTIVE_PARALLEL} | Courses=${courses.join(",")}`);
  log(`Telegram: ${TG_BOT_TOKEN && TG_ADMIN_ID ? "ON -> " + TG_ADMIN_ID : "OFF"} | AI: G:${GEMINI_KEYS.length} Q:${GROQ_KEYS.length} C:${CEREBRAS_KEYS.length} OR:${OPENROUTER_KEYS.length} OL:${USE_OLLAMA ? OLLAMA_MODEL : "OFF"}`);

  if (RUN_MODE === "full") {
    if (USE_OLLAMA) await checkOllamaHealth();
    if (hasAnyAI()) {
      try {
        const pf = await callAnyAI('Return ONLY JSON {"a":[1]}.');
        log(`AI Preflight OK via ${pf.provider}`, { level: "ok" });
      } catch (e) {
        log(`[AI PREFLIGHT WARN] ${e.message}`);
      }
    } else {
      log("[WARN] No AI keys & Ollama OFF — Cache-Only mode.");
    }
  }

  const cache = loadCache();
  log(`Loaded ${Object.keys(cache).length} cached answers.`);
  finalizeStartup("auto");

  const results = [];
  saveStatus("running", results);
  await tgUpdateLiveProgress("running", true);
  await gitPush("start", true);

  const tgTimer = setInterval(() => {
    for (const a of ACTIVE_ACCTS.values()) syncRunAccountSummary(a);
    tgUpdateLiveProgress("running", false);
  }, 12000);
  if (typeof tgTimer.unref === "function") tgTimer.unref();

  const heartbeat = setInterval(() => {
    for (const a of ACTIVE_ACCTS.values()) {
      syncRunAccountSummary(a);
      saveAccountLog(a);
    }
    saveCache(cache);
    saveStatus("running", results);
    gitPush("progress", false, 45000);
  }, 45000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  try {
    await runPool(students, EFFECTIVE_PARALLEL, st => processStudent(st, courses, cache, results));
  } finally {
    clearInterval(heartbeat);
    clearInterval(tgTimer);
  }

  writeGhStepSummary(results);
  saveStatus("completed", results);
  await tgUpdateLiveProgress("completed", true);
  await gitPush("done", true);
  log(`ALL ${students.length} STUDENT(S) COMPLETED!`);
}

main().catch(e => {
  finalizeStartup("error");
  for (const a of ACTIVE_ACCTS.values()) {
    a.error = formatErr(e);
    a.failReason = formatErr(e);
    a.status = "error";
    endStep(a, "error");
    saveAccountLog(a);
  }
  log(`FATAL: ${formatErr(e)}`, { acct: null });
  saveStatus("error");
  tgUpdateLiveProgress("error", true).finally(() => process.exit(1));
});

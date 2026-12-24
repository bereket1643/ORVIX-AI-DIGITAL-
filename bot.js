"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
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
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 15));
const QUIZ_CONCURRENCY = Math.max(1, Number(process.env.QUIZ_CONCURRENCY || 4));
const MAX_CERT_RETRIES = Math.max(1, Number(process.env.MAX_CERT_RETRIES || 4));
const DEFAULT_PASS_PERCENT = Math.max(1, Math.min(100, Number(process.env.QUIZ_PASS_PERCENT || 80)));
const GIT_AUTO_COMMIT = process.env.GIT_AUTO_COMMIT === "1";

const CACHE_FILE = path.join(process.cwd(), "answers-cache.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const CERT_DIR = path.join(process.cwd(), "certificates");

const hasAnyAI = () => (GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length > 0) || USE_OLLAMA;
const hasCloudAPI = () => (GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length) > 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ================= LOGGING =================
const LOGS = [];
function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  LOGS.push(line);
  if (LOGS.length > 350) LOGS.shift();
  console.log(line);
}

function saveStatus(state, results = []) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      state,
      updatedAt: new Date().toISOString(),
      logs: LOGS.slice(-180),
      results
    }, null, 2));
  } catch (_) {}
}

function gitPush(label) {
  if (!GIT_AUTO_COMMIT) return;
  const branch = process.env.GITHUB_REF_NAME || "main";
  try {
    const targets = ["answers-cache.json", "status.json"];
    if (fs.existsSync(CERT_DIR)) targets.push("certificates");
    execSync(`git add ${targets.join(" ")}`, { stdio: "pipe" });
    try { execSync("git diff --cached --quiet", { stdio: "pipe" }); return; } catch (_) {}
    execSync(`git commit -m "bot: ${label.replace(/["`$\\]/g, "")} [skip ci]"`, { stdio: "pipe" });
    try { execSync(`git pull --rebase --autostash origin ${branch}`, { stdio: "pipe" }); } catch (_) {}
    execSync(`git push origin HEAD:${branch}`, { stdio: "pipe" });
  } catch (e) {
    console.warn("Git push skipped:", (e.message || "").slice(0, 120));
  }
}

// ================= TEXT & SELF-HEALING CACHE =================
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const toFlat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const stripQ = (s) => norm(s).replace(/^(?:question\s*\d+[:.)\s-]*|q\d+[:.)\s-]*|\d+[.):]\s*)/i, "");
const stripOpt = (s) => norm(s).replace(/^(?:[a-f][.):]\s*|\d+[.):]\s*)/i, "");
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

async function callGemini(prompt) {
  if (GEMINI_KEYS.length === 0) throw new Error("No GEMINI_KEYS");
  let lastErr = "";
  for (let tries = 0; tries < GEMINI_KEYS.length; tries++) {
    const key = GEMINI_KEYS[gIdx++ % GEMINI_KEYS.length];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(key)}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: "application/json" }
        })
      });
      if (res.status === 429) { lastErr = "Gemini 429 rate limit"; continue; }
      const data = await res.json();
      const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (txt) return { provider: "Gemini", text: txt };
      lastErr = data?.error?.message || `HTTP ${res.status}`;
    } catch (e) {
      lastErr = e.message;
    }
  }
  throw new Error(`Gemini failed: ${lastErr}`);
}

async function callOpenAICompat(name, endpoint, model, keys, idxRef, prompt, extraHeaders = {}) {
  if (keys.length === 0) throw new Error(`No ${name} keys`);
  let lastErr = "";
  for (let tries = 0; tries < keys.length; tries++) {
    const key = keys[idxRef.v++ % keys.length];
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extraHeaders },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }]
        })
      });
      if (res.status === 429) { lastErr = `${name} 429`; continue; }
      const data = await res.json();
      const txt = data?.choices?.[0]?.message?.content;
      if (txt) return { provider: name, text: txt };
      lastErr = data?.error?.message || `HTTP ${res.status}`;
    } catch (e) {
      lastErr = e.message;
    }
  }
  throw new Error(`${name} failed: ${lastErr}`);
}

async function callOllama(prompt) {
  const res = await fetch(`${OLLAMA_URL}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      prompt,
      format: "json",
      stream: false,
      options: { temperature: 0 }
    })
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  if (data && data.response) return { provider: `Ollama(${OLLAMA_MODEL})`, text: data.response };
  throw new Error("Ollama empty response");
}

async function callAnyAI(prompt) {
  const providers = [];
  if (GEMINI_KEYS.length) providers.push(() => callGemini(prompt));
  if (GROQ_KEYS.length) providers.push(() => callOpenAICompat("Groq", "https://api.groq.com/openai/v1/chat/completions", GROQ_MODEL, GROQ_KEYS, groqRef, prompt));
  if (CEREBRAS_KEYS.length) providers.push(() => callOpenAICompat("Cerebras", "https://api.cerebras.ai/v1/chat/completions", CEREBRAS_MODEL, CEREBRAS_KEYS, cerebrasRef, prompt));
  if (OPENROUTER_KEYS.length) providers.push(() => callOpenAICompat("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", OPENROUTER_MODEL, OPENROUTER_KEYS, orRef, prompt, { "HTTP-Referer": "https://github.com", "X-Title": "MoodleBot" }));
  if (USE_OLLAMA) providers.push(() => callOllama(prompt));

  if (providers.length === 0) throw new Error("No API keys provided and Ollama is OFF");

  const errs = [];
  for (const fn of providers) {
    try {
      return await fn();
    } catch (e) {
      errs.push(e.message);
    }
  }
  throw new Error(errs.join(" | "));
}

function firstValidFallback(it) {
  const wrong = new Set(it.wrongIndices || []);
  for (let i = 0; i < it.o.length; i++) {
    if (!wrong.has(i)) return i;
  }
  return 0;
}

async function askAI(items) {
  const list = items.map((it, i) => {
    const wrong = Array.isArray(it.wrongIndices) && it.wrongIndices.length > 0
      ? `\nDO NOT pick previously WRONG option index(es): [${it.wrongIndices.join(", ")}]`
      : "";
    return `${i}: ${it.q}\nOptions: ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}${wrong}`;
  }).join("\n\n");

  const prompt = `You are an expert exam solver. Carefully read each question and pick the single most accurate 0-based option index. Avoid any index explicitly marked WRONG. Return ONLY valid JSON: {"a":[...]} with exactly ${items.length} integers.\n\n${list}`;

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { text: raw } = await callAnyAI(prompt);
      const m = raw.match(/\{[\s\S]*\}/);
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
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw lastErr;
}

async function askAIMulti(items) {
  const list = items.map((it, i) => {
    return `${i}: ${it.q}\nOptions (select ALL correct): ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}`;
  }).join("\n\n");

  const prompt = `For each multi-select question, pick ALL correct 0-based option indices. Return ONLY valid JSON: {"m":[[...],[...]]} with exactly ${items.length} arrays of integers.\n\n${list}`;

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { text: raw } = await callAnyAI(prompt);
      const m = raw.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(m ? m[0] : raw);
      const arr = Array.isArray(parsed.m) ? parsed.m : (Array.isArray(parsed.a) ? parsed.a : []);
      return items.map((it, i) => {
        const sub = Array.isArray(arr[i]) ? arr[i] : [arr[i]];
        const valid = Array.from(new Set(sub.map(Number).filter(v => Number.isInteger(v) && v >= 0 && v < it.o.length)));
        return valid.length > 0 ? valid : [0];
      });
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw lastErr;
}

// ================= MOODLE HTTP SESSION =================
class MoodleSession {
  constructor() {
    this.cookies = new Map();
    this.sesskey = "";
    this.username = "";
    this.fullName = "";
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
      const res = await fetch(curUrl, fetchOpts);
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
      return { res, url: curUrl };
    }
    throw new Error("Too many redirects");
  }

  async getHtml(url) {
    const { res, url: finalUrl } = await this.req(url);
    const html = await res.text();
    const sk = html.match(/"sesskey"\s*:\s*"([^"]+)"/) || html.match(/name="sesskey"[^>]*value="([^"]+)"/i);
    if (sk) this.sesskey = sk[1];
    return { status: res.status, url: finalUrl, html, $: cheerio.load(html) };
  }

  async postForm(url, params) {
    const { res, url: finalUrl } = await this.req(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
    const html = await res.text();
    const sk = html.match(/"sesskey"\s*:\s*"([^"]+)"/) || html.match(/name="sesskey"[^>]*value="([^"]+)"/i);
    if (sk) this.sesskey = sk[1];
    return { status: res.status, url: finalUrl, html, $: cheerio.load(html) };
  }

  async login(username, password) {
    this.username = username;
    const lp = await this.getHtml(`${BASE_URL}/login/index.php`);
    const token = lp.$('input[name="logintoken"]').val() || "";
    const form = new URLSearchParams({ username, password });
    if (token) form.set("logintoken", String(token));
    const res = await this.postForm(`${BASE_URL}/login/index.php`, form);
    if (/\/login\/index\.php/i.test(res.url) || res.$('input[name="password"]').length > 0) {
      throw new Error("Login failed (check username/password)");
    }
    const fn = norm(res.$(".usertext, #user-menu-toggle .usertext, .logininfo a[href*='user/profile.php']").first().text());
    if (fn && !/dashboard|home|digital amhara/i.test(fn)) this.fullName = fn;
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
  const page = await session.getHtml(url);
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

  await runPool(Array.from(secUrls).slice(0, 30), CONCURRENCY, async (su) => {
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
  try {
    const res = await session.getHtml(note.href);
    // Book chapters
    if (res.url.includes("/mod/book/view.php")) {
      const chs = new Set();
      res.$('a[href*="chapterid="]').each((_, a) => {
        try { chs.add(new URL(res.$(a).attr("href"), res.url).toString().split("#")[0]); } catch (_) {}
      });
      await runPool(Array.from(chs).slice(0, 20), CONCURRENCY, async (cu) => { await session.getHtml(cu).catch(() => {}); });
    }
    // Lesson Next/Continue
    if (res.url.includes("/mod/lesson/view.php")) {
      let cur = res;
      for (let s = 0; s < 12 && cur; s++) {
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
    log(`  [REVIEW WARN] ${e.message}`);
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
  const aiBatchSize = hasCloudAPI() ? 15 : 5;

  // Support up to 120 quiz pages (handles 70-question 1-per-page final exams!)
  for (let pageNum = 0; pageNum < 120; pageNum++) {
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

async function downloadCert(session, href, courseId) {
  if (!href) return null;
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
      const pdfPath = path.join(CERT_DIR, `${baseFn}.pdf`);
      const pngPrefix = path.join(CERT_DIR, baseFn);
      fs.writeFileSync(pdfPath, r.buf);
      log(`  [CERT PDF SAVED] certificates/${baseFn}.pdf (${(r.buf.length / 1024).toFixed(1)} KB)`);
      try {
        execSync(`pdftoppm -png -r 180 -singlefile "${pdfPath}" "${pngPrefix}"`, { stdio: "pipe" });
        if (fs.existsSync(`${pngPrefix}.png`)) {
          const imgSize = (fs.statSync(`${pngPrefix}.png`).size / 1024).toFixed(1);
          log(`  [CERT IMAGE SAVED] certificates/${baseFn}.png (${imgSize} KB)`);
        }
      } catch (imgErr) {
        log(`  [CERT IMG WARN] Could not convert PDF to PNG: ${(imgErr.message || "").slice(0, 80)}`);
      }
      return `certificates/${baseFn}.pdf`;
    }
  } catch (e) {
    log(`  [CERT WARN] ${e.message}`);
  }
  return null;
}

// ================= UNLOCK LOCKED CERTIFICATE (RETRY FINAL ASSESSMENT) =================
async function retryLockedCertificate(session, cid, initialScan, cache, stats, results) {
  let lastScan = initialScan;
  let forceAiNext = false;

  for (let round = 1; round <= MAX_CERT_RETRIES; round++) {
    if (lastScan.cert.open) return lastScan.cert;

    const finalQuizzes = lastScan.items.filter(it => it.isQuiz && it.isFinal);
    const otherQuizzes = lastScan.items.filter(it => it.isQuiz && !it.isFinal && /assessment|exam|quiz/i.test(it.name));
    const targets = finalQuizzes.length > 0 ? finalQuizzes : otherQuizzes;

    if (targets.length === 0) {
      log(`  [Course ${cid}] Cert LOCKED but no Final/Assessment quiz found to retry.`);
      return lastScan.cert;
    }

    log(`  [Course ${cid}] Cert LOCKED -> Retry Round ${round}/${MAX_CERT_RETRIES} (${finalQuizzes.length > 0 ? "Final Assessment" : "Assessments"}: ${targets.length}${forceAiNext ? ", fresh AI mode" : ""})`);

    let anyAttempted = false;
    let sawAnyFeedback = false;

    for (const q of targets) {
      const res = await solveQuiz(session, q, cache, stats, {
        allowReattempt: true,
        forceAiForUnverified: forceAiNext
      });
      if (res.attempted) anyAttempted = true;
      if (res.sawFeedback) sawAnyFeedback = true;
    }

    // Re-scan course to see if certificate unlocked (and finish any newly unlocked notes)
    lastScan = await scanCourse(session, cid);
    if (!lastScan.ok) return lastScan.cert;

    if (!lastScan.cert.open) {
      const pendingNotes = lastScan.items.filter(it => !it.done && !it.isQuiz && !it.isCert);
      if (pendingNotes.length > 0) {
        log(`  [Course ${cid}] Completing ${pendingNotes.length} newly unlocked note(s)...`);
        await runPool(pendingNotes, CONCURRENCY, n => completeNote(session, n));
        lastScan = await scanCourse(session, cid);
      }
    }

    saveCache(cache);
    saveStatus("running", results);

    if (lastScan.cert.open) {
      log(`  [Course ${cid}] CERTIFICATE UNLOCKED after retry round ${round}!`);
      return lastScan.cert;
    }

    if (!anyAttempted) {
      // If Final Assessment had no attempts left, check if a non-final graded assessment is failing
      if (finalQuizzes.length > 0 && otherQuizzes.length > 0) {
        log(`  [Course ${cid}] Final Assessment blocked/maxed — checking other module assessments...`);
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
          return lastScan.cert;
        }
      }
      log(`  [Course ${cid}] Stopping retry — no more quiz attempts available.`);
      break;
    }

    // If Moodle hid per-question right/wrong feedback, use fresh AI verification on next retry
    if (!sawAnyFeedback && hasAnyAI()) {
      forceAiNext = true;
    }
  }

  return lastScan.cert;
}

// ================= MAIN =================
async function main() {
  const rawStudents = (process.env.STUDENTS || "").trim();
  const courses = (process.env.COURSES || "2,3,4").split(",").map(s => s.trim()).filter(Boolean);
  const students = rawStudents.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
    if (line.includes(":")) { const [u, ...p] = line.split(":"); return { u: u.trim(), p: p.join(":").trim() }; }
    if (/^\d+$/.test(line)) { const e = `motta_sec${line}_@gmail.com`; return { u: e, p: e }; }
    return { u: line, p: line };
  });

  log(`Multi-API Turbo Bot started | Students: ${students.length} | Courses: ${courses.join(",")} | MaxCertRetries: ${MAX_CERT_RETRIES}`);
  log(`AI Config -> Gemini: ${GEMINI_KEYS.length} | Groq: ${GROQ_KEYS.length} | Cerebras: ${CEREBRAS_KEYS.length} | OpenRouter: ${OPENROUTER_KEYS.length} | Ollama: ${USE_OLLAMA ? "ON (" + OLLAMA_MODEL + ")" : "OFF"}`);
  if (hasAnyAI()) {
    try {
      const pf = await callAnyAI('Return ONLY JSON {"a":[1]}.');
      log(`API Preflight OK via ${pf.provider}!`);
    } catch (e) {
      log(`[API PREFLIGHT WARN] ${e.message}`);
    }
  } else {
    log("[WARN] No API keys loaded — running in Cache-Only mode!");
  }
  const cache = loadCache();
  log(`Loaded ${Object.keys(cache).length} cached answers.`);
  saveStatus("running", []);

  const results = [];

  for (const st of students) {
    const t0 = Date.now();
    const stats = { user: st.u, quizzesDone: 0, cacheHits: 0, aiCalls: 0, certs: {} };
    log(`\n>>> Student: ${st.u}`);
    const session = new MoodleSession();
    try {
      await session.login(st.u, st.p);
      log(`  Logged in (${session.fullName || st.u})`);

      for (const cid of courses) {
        const triedNotes = new Map();
        const triedQuizzes = new Set();
        let lastScan = { ok: false, items: [], cert: { found: false, open: false, href: "" } };

        for (let pass = 1; pass <= 6; pass++) {
          const scan = await scanCourse(session, cid);
          if (!scan.ok) { stats.certs[cid] = "N/A"; lastScan = scan; break; }
          lastScan = scan;

          const notes = scan.items.filter(it => !it.done && !it.isQuiz && !it.isCert && (triedNotes.get(it.href) || 0) < 2);
          const quizzes = scan.items.filter(it => !it.done && it.isQuiz && !triedQuizzes.has(it.href));

          log(`  [Course ${cid}] Pass ${pass}: ${notes.length} notes | ${quizzes.length} quizzes | Cert: ${lastScan.cert.found ? (lastScan.cert.open ? "OPEN" : "LOCKED") : "N/A"}`);
          if (notes.length === 0 && quizzes.length === 0) break;

          if (notes.length > 0) {
            notes.forEach(n => triedNotes.set(n.href, (triedNotes.get(n.href) || 0) + 1));
            await runPool(notes, CONCURRENCY, n => completeNote(session, n));
          }
          if (quizzes.length > 0) {
            quizzes.forEach(q => triedQuizzes.add(q.href));
            const regularQ = quizzes.filter(q => !q.isFinal);
            const finalQ = quizzes.filter(q => q.isFinal);

            if (regularQ.length > 0) {
              await runPool(regularQ, QUIZ_CONCURRENCY, async q => {
                log(`  [Course ${cid}] Solving: ${q.name}`);
                await solveQuiz(session, q, cache, stats, { allowReattempt: false });
              });
            }
            for (const fq of finalQ) {
              log(`  [Course ${cid}] Solving Final: ${fq.name}`);
              await solveQuiz(session, fq, cache, stats, { allowReattempt: false });
            }
          }
          saveCache(cache);
          saveStatus("running", results);
        }

        // If certificate is LOCKED, retry Final Assessment (with review learning & self-healing!)
        let finalCert = lastScan.cert;
        if (lastScan.ok && finalCert.found && !finalCert.open) {
          finalCert = await retryLockedCertificate(session, cid, lastScan, cache, stats, results);
        }

        if (finalCert.open) {
          stats.certs[cid] = "OPEN";
          await downloadCert(session, finalCert.href, cid);
        } else if (lastScan.ok) {
          stats.certs[cid] = finalCert.found ? "LOCKED" : "N/A";
        }
      }
      log(`<<< Done ${st.u} in ${((Date.now() - t0) / 1000).toFixed(1)}s | Quizzes: ${stats.quizzesDone} | CacheHits: ${stats.cacheHits} | AI Calls: ${stats.aiCalls}`);
    } catch (err) {
      log(`  [ERROR] ${st.u}: ${err.message}`);
      stats.error = err.message;
    }
    results.push(stats);
    saveCache(cache);
    saveStatus("running", results);
    gitPush(`done ${st.u}`);
  }

  saveStatus("completed", results);
  gitPush("all done");
  log("ALL STUDENTS COMPLETED!");
}

main().catch(e => { log(`FATAL: ${e.message}`); saveStatus("error"); process.exit(1); });

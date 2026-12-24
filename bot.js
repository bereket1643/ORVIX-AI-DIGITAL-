"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const cheerio = require("cheerio");

const BASE_URL = (process.env.BASE_URL || "https://digitalamhara.et/dl").replace(/\/+$/, "");
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const OLLAMA_MODEL = (process.env.OLLAMA_MODEL || "qwen2.5:1.5b").trim();

const GROQ_MODEL = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const CEREBRAS_MODEL = (process.env.CEREBRAS_MODEL || "llama3.1-8b").trim();
const OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free").trim();

const COURSES_RAW = process.env.COURSES || "2,3,4";
const STUDENTS_RAW = process.env.STUDENTS || "";
const TEST_ONLY = process.env.TEST_ONLY === "1" || process.env.TEST_ONLY === "true";
const GIT_AUTO_COMMIT = process.env.GIT_AUTO_COMMIT === "1";
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 12));
const QUIZ_CONCURRENCY = Math.max(1, Number(process.env.QUIZ_CONCURRENCY || 4));
const LOG_PUSH_INTERVAL_SEC = Math.max(30, Number(process.env.LOG_PUSH_INTERVAL_SEC || 60));

const CACHE_FILE = path.join(process.cwd(), "answers-cache.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const WORD_NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };

// Capture live step-by-step logs for HTML terminal screen
const LOG_BUFFER = [];
let LOG_SEQ = 0;
let LAST_PUSHED_SEQ = 0;
function pushLog(prefix, args) {
  const ts = new Date().toISOString().slice(11, 19);
  const msg = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ").replace(/\s+/g, " ").trim();
  if (!msg) return;
  LOG_BUFFER.push(`[${ts}]${prefix ? " " + prefix : ""} ${msg}`);
  LOG_SEQ++;
  if (LOG_BUFFER.length > 250) LOG_BUFFER.shift();
}
const _origLog = console.log.bind(console);
const _origWarn = console.warn.bind(console);
const _origErr = console.error.bind(console);
console.log = (...args) => { pushLog("", args); _origLog(...args); };
console.warn = (...args) => { pushLog("[WARN]", args); _origWarn(...args); };
console.error = (...args) => { pushLog("[ERR]", args); _origErr(...args); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normText = (s) => String(s || "").replace(/\s+/g, " ").trim();
const normKey = (s) => normText(s).toLowerCase();

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (raw) return JSON.parse(raw);
    }
  } catch (err) {
    console.warn(`Warning: failed reading ${path.basename(filePath)}: ${err.message}`);
  }
  return fallback;
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function parseList(raw) {
  return String(raw || "")
    .split(/[\r\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function parseStudents(raw) {
  const entries = parseList(raw);
  const students = [];
  for (const line of entries) {
    const sepIdx = line.includes(":") ? line.indexOf(":") : line.indexOf("|");
    if (sepIdx <= 0) continue;
    const username = line.slice(0, sepIdx).trim();
    const password = line.slice(sepIdx + 1).trim();
    if (username && password) students.push({ username, password });
  }
  return students;
}

function parseCourses(raw) {
  const ids = String(raw || "2,3,4")
    .split(/[\s,;]+/)
    .map((x) => {
      const m = x.match(/id=(\d+)/);
      return m ? m[1] : x.trim();
    })
    .filter((x) => /^\d+$/.test(x) && x !== "1");
  return [...new Set(ids)];
}

// ---------- Hybrid AI Pool (Groq -> Gemini -> Cerebras -> OpenRouter -> Ollama Fallback) ----------
const API_POOL = [];
function initApiPool() {
  const addProvider = (provider, envNames) => {
    const seen = new Set();
    for (const envName of envNames) {
      for (const k of parseList(process.env[envName])) {
        if (!seen.has(k)) {
          seen.add(k);
          API_POOL.push({
            provider,
            key: k,
            cooldownUntil: 0,
            dead: false
          });
        }
      }
    }
  };

  addProvider("groq", ["GROQ_KEYS", "GROQ_API_KEY"]);
  addProvider("gemini", ["GEMINI_KEYS", "GEMINI_API_KEY"]);
  addProvider("cerebras", ["CEREBRAS_KEYS", "CEREBRAS_API_KEY"]);
  addProvider("openrouter", ["OPENROUTER_KEYS", "OPENROUTER_API_KEY"]);
}
initApiPool();

let apiCursor = 0;

async function callSingleApiProvider(entry, prompt, formatJson, maxTokens) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    if (entry.provider === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(entry.key)}`;
      const body = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: Math.max(64, maxTokens)
        }
      };
      if (formatJson) body.generationConfig.responseMimeType = "application/json";

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        const errTxt = await res.text().catch(() => "");
        const err = new Error(`Gemini HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const txt = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
      if (!txt) throw new Error("Empty Gemini response");
      return txt;
    }

    let url = "";
    let model = "";
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${entry.key}`
    };

    if (entry.provider === "groq") {
      url = "https://api.groq.com/openai/v1/chat/completions";
      model = GROQ_MODEL;
    } else if (entry.provider === "cerebras") {
      url = "https://api.cerebras.ai/v1/chat/completions";
      model = CEREBRAS_MODEL;
    } else if (entry.provider === "openrouter") {
      url = "https://openrouter.ai/api/v1/chat/completions";
      model = OPENROUTER_MODEL;
      headers["HTTP-Referer"] = "https://github.com/bereket1643";
      headers["X-Title"] = "Moodle Hybrid Bot";
    }

    const body = {
      model,
      temperature: 0,
      max_tokens: Math.max(64, maxTokens),
      messages: [{ role: "user", content: prompt }]
    };
    if (formatJson && entry.provider !== "openrouter") {
      body.response_format = { type: "json_object" };
    }

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      const err = new Error(`${entry.provider} HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const txt = data?.choices?.[0]?.message?.content?.trim();
    if (!txt) throw new Error(`Empty ${entry.provider} response`);
    return txt;
  } finally {
    clearTimeout(timer);
  }
}

async function callOllamaGenerate(prompt, formatJson = true, maxPredict = 64, numCtx = 1024) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const body = {
        model: OLLAMA_MODEL,
        prompt,
        stream: false,
        keep_alive: "60m",
        options: {
          temperature: 0,
          top_k: 1,
          num_ctx: numCtx,
          num_predict: maxPredict
        }
      };
      if (formatJson) body.format = "json";

      const res = await fetch(`${OLLAMA_URL}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
      const data = await res.json();
      if (data && typeof data.response === "string" && data.response.trim()) {
        return data.response.trim();
      }
      throw new Error("Empty Ollama response");
    } catch (err) {
      if (attempt === 3) throw err;
      console.warn(`  Ollama retry ${attempt}/3: ${err.message}`);
      await sleep(2000);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function callHybridAI(prompt, formatJson = true, maxPredict = 64, numCtx = 1024, stats = null) {
  const now = Date.now();
  const total = API_POOL.length;

  for (let tried = 0; tried < total; tried++) {
    const idx = (apiCursor + tried) % total;
    const entry = API_POOL[idx];
    if (entry.dead || entry.cooldownUntil > now) continue;

    try {
      const txt = await callSingleApiProvider(entry, prompt, formatJson, maxPredict);
      apiCursor = (idx + 1) % total;
      if (stats) {
        stats.apiCalls = (stats.apiCalls || 0) + 1;
        stats.lastEngine = entry.provider.toUpperCase();
      }
      return txt;
    } catch (err) {
      const st = err.status || 0;
      if (st === 401 || st === 403) {
        entry.dead = true;
        console.warn(`  [API] ${entry.provider} key disabled (HTTP ${st}), switching...`);
      } else if (st === 429 || st === 503) {
        entry.cooldownUntil = Date.now() + 65000;
        console.warn(`  [API] ${entry.provider} rate-limited (HTTP ${st}), rotating to next...`);
      } else {
        entry.cooldownUntil = Date.now() + 20000;
        console.warn(`  [API] ${entry.provider} error: ${err.message.slice(0, 90)}`);
      }
    }
  }

  if (total > 0) {
    console.log(`  [FALLBACK] APIs busy/exhausted -> using local Ollama (${OLLAMA_MODEL})`);
  }
  const ollamaTxt = await callOllamaGenerate(prompt, formatJson, maxPredict, numCtx);
  if (stats) {
    stats.ollamaCalls = (stats.ollamaCalls || 0) + 1;
    stats.lastEngine = `OLLAMA (${OLLAMA_MODEL})`;
  }
  return ollamaTxt;
}

async function preflightAICheck() {
  const t0 = Date.now();
  const summary = API_POOL.reduce((acc, e) => {
    acc[e.provider] = (acc[e.provider] || 0) + 1;
    return acc;
  }, {});
  const apiInfo = Object.entries(summary).map(([k, v]) => `${k}:${v}`).join(", ") || "none";
  console.log(`AI Engine Pool -> APIs: [${apiInfo}] | Fallback: Ollama (${OLLAMA_MODEL})`);

  const raw = await callHybridAI('What is 2+2? Return ONLY JSON {"a":[4]}.', true, 16, 256);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`AI preflight OK (${dt}s): ${raw}`);
  return Number(dt);
}

function makeMcqCacheKey(qText, opts) {
  const sortedOpts = opts.map(normKey).sort().join("||");
  return `mcq2|${normKey(qText)}|${sortedOpts}`;
}

function makeCheckCacheKey(qText, opts) {
  const sortedOpts = opts.map(normKey).sort().join("||");
  return `chk2|${normKey(qText)}|${sortedOpts}`;
}

function lookupMcqCache(cache, qText, opts) {
  const normOpts = opts.map(normKey);
  const k2 = makeMcqCacheKey(qText, opts);
  const entry = cache[k2];
  if (entry !== undefined && entry !== null) {
    if (typeof entry === "object" && typeof entry.ans === "string") {
      const foundIdx = normOpts.indexOf(normKey(entry.ans));
      if (foundIdx >= 0) return { idx: foundIdx, hitType: "mcq2" };
    } else if (typeof entry === "string") {
      const foundIdx = normOpts.indexOf(normKey(entry));
      if (foundIdx >= 0) return { idx: foundIdx, hitType: "mcq2-str" };
    }
  }

  const legacyKey = `radio|${normText(qText)}|${opts.map(normText).join("|")}`;
  if (cache[legacyKey] !== undefined && Number.isInteger(Number(cache[legacyKey]))) {
    const idx = Number(cache[legacyKey]);
    if (idx >= 0 && idx < opts.length) return { idx, hitType: "legacy" };
  }

  const qNorm = normKey(qText);
  const prefix = `mcq2|${qNorm}|`;
  for (const [k, v] of Object.entries(cache)) {
    if (!k.startsWith(prefix)) continue;
    const ansNorm = normKey(typeof v === "object" && v ? v.ans : v);
    if (!ansNorm) continue;
    const matches = normOpts.map((o, i) => (o === ansNorm ? i : -1)).filter((i) => i >= 0);
    if (matches.length === 1) return { idx: matches[0], hitType: "mcq2-stem" };
  }

  // Support flat alphanumeric keys (dl_bot_answers.json format) with flexible question & option matching
  const stripQPrefix = (s) => String(s || "").replace(/^\s*(?:question\s*\d+[:.)\s-]*|q\d+[:.)\s-]*|\d+[.):]\s*)/i, "").trim();
  const stripOptPrefix = (s) => String(s || "").replace(/^\s*(?:[a-f][.):]\s*|\d+[.):]\s*)/i, "").trim();
  const toFlat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const qFlatRaw = toFlat(qText);
  const qFlatClean = toFlat(stripQPrefix(qText));
  let dlEntry =
    cache[qFlatClean] ||
    cache[qFlatRaw] ||
    (qFlatClean.length > 180 ? cache[qFlatClean.slice(0, 180)] : null) ||
    (qFlatRaw.length > 180 ? cache[qFlatRaw.slice(0, 180)] : null);

  // Prefix fallback if Moodle added extra trailing text to the question
  if (!dlEntry && qFlatClean.length >= 20) {
    for (const [k, v] of Object.entries(cache)) {
      if (!v || typeof v !== "object" || k.startsWith("mcq2|") || k.startsWith("chk2|") || k.startsWith("radio|")) continue;
      if (k.length >= 18 && (qFlatClean.startsWith(k) || k.startsWith(qFlatClean))) {
        dlEntry = v;
        break;
      }
    }
  }

  if (dlEntry && typeof dlEntry === "object") {
    const candidates = [];
    if (typeof dlEntry.rightanswer === "string" && dlEntry.rightanswer.trim()) candidates.push(dlEntry.rightanswer.trim());
    if (Array.isArray(dlEntry.correct)) {
      for (const c of dlEntry.correct) {
        if (typeof c === "string" && c.trim()) candidates.push(c.trim());
      }
    }
    const cleanOpts = opts.map(stripOptPrefix);
    const flatOpts = cleanOpts.map(toFlat);
    const rawFlatOpts = opts.map(toFlat);

    for (const cand of candidates) {
      const cClean = stripOptPrefix(cand);
      const cNorm = normKey(cClean);
      const exactIdx = cleanOpts.map(normKey).indexOf(cNorm);
      if (exactIdx >= 0) return { idx: exactIdx, hitType: "dl-flat" };
      const cFlat = toFlat(cClean);
      if (cFlat) {
        let flatIdx = flatOpts.indexOf(cFlat);
        if (flatIdx >= 0) return { idx: flatIdx, hitType: "dl-flat-norm" };
        flatIdx = rawFlatOpts.indexOf(cFlat);
        if (flatIdx >= 0) return { idx: flatIdx, hitType: "dl-flat-raw" };
        // Partial match fallback (e.g. extra trailing words)
        if (cFlat.length >= 6) {
          const partialMatches = flatOpts
            .map((o, i) => (o && (o.includes(cFlat) || cFlat.includes(o)) ? i : -1))
            .filter((i) => i >= 0);
          if (partialMatches.length === 1) return { idx: partialMatches[0], hitType: "dl-flat-partial" };
        }
      }
    }
  }

  return null;
}

function storeMcqCache(cache, qText, opts, chosenIdx) {
  const k2 = makeMcqCacheKey(qText, opts);
  const ansText = normText(opts[chosenIdx] || "");
  if (ansText) cache[k2] = { ans: ansText };
}

function lookupCheckCache(cache, qText, opts) {
  const k2 = makeCheckCacheKey(qText, opts);
  const val = cache[k2];
  if (val && Array.isArray(val.ans)) {
    const normOpts = opts.map(normKey);
    const idxs = [];
    for (const ansStr of val.ans) {
      const i = normOpts.indexOf(normKey(ansStr));
      if (i >= 0 && !idxs.includes(i)) idxs.push(i);
    }
    if (idxs.length > 0) return idxs;
  }
  return null;
}

function storeCheckCache(cache, qText, opts, pickedIndices) {
  const k2 = makeCheckCacheKey(qText, opts);
  const ansTexts = pickedIndices.map((i) => normText(opts[i] || "")).filter(Boolean);
  if (ansTexts.length > 0) cache[k2] = { ans: ansTexts };
}

class MoodleSession {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
    this.sesskey = "";
  }

  storeSetCookies(headers) {
    let list = [];
    if (typeof headers.getSetCookie === "function") list = headers.getSetCookie();
    else {
      const single = headers.get("set-cookie");
      if (single) list = [single];
    }
    for (const sc of list) {
      const pair = String(sc).split(";")[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (!val || val === "deleted") this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  getCookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(targetUrl, options = {}, maxRedirects = 8) {
    let url = new URL(targetUrl, this.baseUrl).toString();
    let method = (options.method || "GET").toUpperCase();
    let body = options.body;
    let headers = {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      ...(options.headers || {})
    };

    const maxRetries = options.maxRetries || 5;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const cookieStr = this.getCookieHeader();
      if (cookieStr) headers["Cookie"] = cookieStr;
      else delete headers["Cookie"];

      let res;
      let lastErr;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
        try {
          res = await fetch(url, {
            method,
            headers,
            body: method === "GET" || method === "HEAD" ? undefined : body,
            redirect: "manual",
            signal: controller.signal
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const causeMsg = err.cause ? (err.cause.code || err.cause.message || String(err.cause)) : err.message;
          if (attempt < maxRetries) {
            const waitMs = 800 * attempt;
            console.warn(`  [Retry ${attempt}/${maxRetries} in ${waitMs / 1000}s] ${url} -> ${causeMsg}`);
            await sleep(waitMs);
          }
        } finally {
          clearTimeout(timer);
        }
      }

      if (lastErr) {
        const causeDetail = lastErr.cause ? (lastErr.cause.code || lastErr.cause.message || String(lastErr.cause)) : "";
        throw new Error(`${lastErr.message}${causeDetail ? ` (${causeDetail})` : ""} at ${url}`);
      }

      this.storeSetCookies(res.headers);

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc) return { res, url, status: res.status };
        url = new URL(loc, url).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          delete headers["Content-Type"];
        }
        try { await res.body?.cancel(); } catch (_) {}
        continue;
      }

      return { res, url, status: res.status };
    }
    throw new Error("Too many redirects");
  }

  async getHtml(targetUrl) {
    const { res, url, status } = await this.request(targetUrl, { method: "GET" });
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    if (!ctype.includes("text/html")) {
      try { await res.body?.cancel(); } catch (_) {}
      return { html: "", url, status, isHtml: false, $: null };
    }
    const html = await res.text();
    const sk = extractSesskey(html);
    if (sk) this.sesskey = sk;
    return { html, url, status, isHtml: true, $: cheerio.load(html) };
  }

  async postForm(targetUrl, paramsObj) {
    const params = paramsObj instanceof URLSearchParams ? paramsObj : new URLSearchParams(paramsObj);
    const { res, url, status } = await this.request(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    if (!ctype.includes("text/html")) {
      try { await res.body?.cancel(); } catch (_) {}
      return { html: "", url, status, isHtml: false, $: null };
    }
    const html = await res.text();
    const sk = extractSesskey(html);
    if (sk) this.sesskey = sk;
    return { html, url, status, isHtml: true, $: cheerio.load(html) };
  }

  async acceptPolicyIfRedirected(page) {
    let cur = page;
    for (let step = 0; step < 3; step++) {
      if (!cur || !cur.$) return cur;
      if (!/\/admin\/tool\/policy\/|\/user\/policy\.php/i.test(cur.url)) return cur;

      console.log(`  Auto-accepting site policy page: ${cur.url}`);
      const $ = cur.$;
      const form = $("#region-main form, form[action*='policy']").first();
      if (form.length) {
        const params = serializeForm($, form, /agree|accept|next|continue|submit|yes/i);
        form.find('input[type="checkbox"]').each((_, cb) => {
          const nm = $(cb).attr("name");
          if (nm) params.set(nm, $(cb).val() || "1");
        });
        if (!params.get("sesskey") && this.sesskey) params.set("sesskey", this.sesskey);
        const actionUrl = new URL(form.attr("action") || cur.url, cur.url).toString();
        cur = await this.postForm(actionUrl, params);
        continue;
      }
      const agreeLink = $("a").filter((_, a) => /agree|accept|next|continue/i.test(normText($(a).text()))).first();
      if (agreeLink.length && agreeLink.attr("href")) {
        cur = await this.getHtml(new URL(agreeLink.attr("href"), cur.url).toString());
        continue;
      }
      break;
    }
    return cur;
  }

  async login(username, password) {
    const loginPage = await this.getHtml(`${this.baseUrl}/login/index.php`);
    if (!loginPage.$) throw new Error(`Login page unreachable (HTTP ${loginPage.status})`);
    if (loginPage.$('input[name*="captcha"], .g-recaptcha, iframe[src*="recaptcha"]').length > 0) {
      throw new Error("CAPTCHA detected on login page");
    }

    const token = loginPage.$('input[name="logintoken"]').val() || "";
    const form = new URLSearchParams();
    form.set("username", username);
    form.set("password", password);
    if (token) form.set("logintoken", String(token));

    let res = await this.postForm(`${this.baseUrl}/login/index.php`, form);
    res = await this.acceptPolicyIfRedirected(res);

    if (/\/login\/change_password\.php/i.test(res.url)) {
      throw new Error("Account requires password change");
    }
    if (/\/login\/index\.php/i.test(res.url) || (res.$ && res.$('input[name="password"]').length > 0)) {
      const errMsg = res.$ ? normText(res.$(".loginerrors, .alert-danger").first().text()) : "";
      throw new Error(`Login failed${errMsg ? `: ${errMsg.slice(0, 80)}` : " (wrong username/password)"}`);
    }

    this.username = username;
    if (res.$) {
      const fn = normText(
        res.$(".usertext, .usermenu .userbutton .usertext, #user-menu-toggle .usertext, .logininfo a[href*='user/profile.php'], .page-header-headings h1").first().text()
      );
      if (fn && !/dashboard|my courses|digital amhara|home/i.test(fn)) {
        this.fullName = fn;
      }
    }
    if (!this.sesskey) {
      let dash = await this.getHtml(`${this.baseUrl}/my/`);
      dash = await this.acceptPolicyIfRedirected(dash);
      if (dash.$ && dash.$('input[name="password"]').length > 0) {
        throw new Error("Login verification failed at /my/");
      }
    }
    return true;
  }

  async markDoneManual(cmid, pageHtml = "", fallbackForm = null) {
    const sk = extractSesskey(pageHtml) || this.sesskey;
    if (cmid && sk) {
      try {
        const { res } = await this.request(
          `${this.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(sk)}&info=core_completion_update_activity_completion_status_manually`,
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
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (Array.isArray(data) && data[0] && !data[0].error) return true;
        }
      } catch (_) {}
    }

    if (fallbackForm) {
      try {
        const { actionUrl, params } = fallbackForm;
        if (!params.get("completionstate")) params.set("completionstate", "1");
        if (!params.get("sesskey") && sk) params.set("sesskey", sk);
        const { res } = await this.request(actionUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString()
        });
        return res.ok;
      } catch (_) {}
    } else if (cmid) {
      try {
        const body = new URLSearchParams({ id: String(cmid), completionstate: "1" });
        if (sk) body.set("sesskey", sk);
        const { res } = await this.request(`${this.baseUrl}/course/togglecompletion.php`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString()
        });
        return res.ok;
      } catch (_) {}
    }
    return false;
  }
}

function extractSesskey(html) {
  if (!html) return "";
  const m1 = String(html).match(/"sesskey"\s*:\s*"([^"]+)"/);
  if (m1) return m1[1];
  const m2 = String(html).match(/name="sesskey"[^>]*value="([^"]+)"/i);
  if (m2) return m2[1];
  const m3 = String(html).match(/sesskey=([A-Za-z0-9]+)/);
  if (m3) return m3[1];
  return "";
}

function getParamId(url) {
  const m = String(url || "").match(/[?&]id=(\d+)/);
  return m ? m[1] : "";
}

function isTargetQuiz(name) {
  return !/survey|feedback|poll|questionnaire/i.test(name || "");
}

function quizSortKey(item) {
  let low = (item.name || "").toLowerCase();
  for (const [w, n] of Object.entries(WORD_NUMS)) {
    low = low.replace(new RegExp(`\\b${w}\\b`, "g"), String(n));
  }
  if (low.includes("final")) return [999, 999, item.url];
  const mMatch = low.match(/(?:module|m)\s*[-:]?\s*(\d+)/);
  const mod = mMatch ? parseInt(mMatch[1], 10) : 500;
  let sess = 50;
  if (low.includes("assesment") || low.includes("assessment")) sess = 99;
  else {
    const sMatch = low.match(/session\s*[-:]?\s*(\d+)/);
    if (sMatch) sess = parseInt(sMatch[1], 10);
  }
  return [mod, sess, item.url];
}

function compareSortKeys(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]);
}

function extractCleanText($, el, stripAnswerNum = false) {
  if (!el || !el.length) return "";
  const clone = $(el).clone();
  clone.find(".accesshide, .sr-only, script, style, input").remove();
  if (stripAnswerNum) clone.find(".answernumber").remove();
  return normText(clone.text());
}

function extractOptionText($, $q, inputEl) {
  const $inp = $(inputEl);
  const id = $inp.attr("id");
  if (id) {
    const lbl = $q.find(`label[for="${id}"]`).first();
    const t = extractCleanText($, lbl, true);
    if (t) return t;
  }
  const row = $inp.closest(".r0, .r1, .d-flex, label, div");
  if (row.length) {
    const ansRegion = row.find('[data-region="answer-label"], .flex-fill, label').first();
    const t2 = extractCleanText($, ansRegion, true);
    if (t2) return t2;
    const t3 = extractCleanText($, row, true);
    if (t3) return t3;
  }
  const sib = $inp.next();
  if (sib.length) {
    const t4 = extractCleanText($, sib, true);
    if (t4) return t4;
  }
  return normText($inp.parent().text());
}

function isActivityDone($, container) {
  const toggleBtn = container.find('button[data-action="toggle-manual-completion"]');
  if (toggleBtn.length > 0) return toggleBtn.attr("data-toggletype") === "manual:undo";
  const compArea = container.find('[data-region="completion-info"], .completioninfo, .automatic-completion-conditions, .activity-completion');
  if (compArea.length > 0) {
    const txt = normText(compArea.text());
    if (/To do|Not completed/i.test(txt)) return false;
    if (/\bDone\b|\bCompleted\b/i.test(txt)) return true;
  }
  if (container.find(".completion_complete, .text-success").length > 0 && !/To do/i.test(container.text())) {
    const icon = container.find("[data-value]");
    if (icon.length > 0 && icon.attr("data-value") === "1") return true;
  }
  return false;
}

function checkCertificateStatus($, pageUrl = "") {
  let found = false;
  let open = false;
  let href = "";
  $("li.activity, .activity-item").each((_, li) => {
    const $li = $(li);
    const fullText = normText($li.text());
    if (!/\bcertificate\b/i.test(fullText)) return;
    found = true;
    const a = $li.find('a[href*="/mod/"][href*="/view.php"]').first();
    const isRestricted =
      $li.find(".availabilityinfo, .isrestricted").length > 0 ||
      /not available unless|restricted/i.test(fullText) ||
      $li.hasClass("dimmed");
    if (a.length > 0 && a.attr("href") && !isRestricted) {
      open = true;
      try {
        href = pageUrl ? new URL(a.attr("href"), pageUrl).toString() : a.attr("href");
      } catch (_) {
        href = a.attr("href");
      }
    }
  });
  return { found, open, href };
}

function extractActivitiesFromDoc($, pageUrl) {
  const map = new Map();
  function addLink(aEl, done, manualCmid) {
    const raw = $(aEl).attr("href");
    if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) return;
    let href = "";
    try {
      const u = new URL(raw, pageUrl);
      u.hash = "";
      href = u.toString();
    } catch (_) {
      return;
    }
    if (!/\/mod\/[^/]+\/view\.php/i.test(href)) return;
    if (/\/mod\/quiz\/(attempt|review|summary|report)\.php/i.test(href)) return;
    if (!map.has(href)) {
      map.set(href, {
        href,
        id: getParamId(href),
        name: normText($(aEl).text()) || "Activity",
        done: Boolean(done),
        isQuiz: /\/mod\/quiz\/view\.php/i.test(href),
        manualCmid: manualCmid || "",
        restricted: false
      });
    }
  }

  $("li.activity, .activity-item").each((_, li) => {
    const $li = $(li);
    const a = $li.find('a[href*="/mod/"][href*="/view.php"]').first();
    if (a.length) {
      const mBtn = $li.find('button[data-action="toggle-manual-completion"][data-toggletype="manual:mark-done"]').first();
      addLink(a, isActivityDone($, $li), mBtn.attr("data-cmid") || "");
    }
  });

  $(".courseindex-item, [data-for='cm']").each((_, ci) => {
    const $ci = $(ci);
    const a = $ci.find('a[href*="/mod/"][href*="/view.php"]').first();
    if (a.length) {
      const done = $ci.find(".completion_complete, [data-value='1']").length > 0;
      addLink(a, done, "");
    }
  });

  if (map.size === 0) {
    const scope = $("#region-main").length ? $("#region-main") : $.root();
    scope.find('a[href*="/mod/"][href*="/view.php"]').each((_, a) => addLink(a, false, ""));
  }
  return Array.from(map.values());
}

function extractIndicesFromText(rawText, expectedLen) {
  const s = String(rawText || "").trim();
  const out = new Array(expectedLen).fill(null);

  const assignArr = (arr) => {
    let filled = 0;
    for (let i = 0; i < Math.min(arr.length, expectedLen); i++) {
      const v = Number(arr[i]);
      if (Number.isInteger(v) && v >= 0) {
        out[i] = v;
        filled++;
      }
    }
    return filled;
  };

  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed) && assignArr(parsed) > 0) return out;
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.a) && assignArr(parsed.a) > 0) return out;
      if (Array.isArray(parsed.answers) && assignArr(parsed.answers) > 0) return out;
      const anyArr = Object.values(parsed).find((v) => Array.isArray(v));
      if (anyArr && assignArr(anyArr) > 0) return out;
    }
  } catch (_) {}

  const arrMatch = s.match(/\[\s*-?\d+(?:\s*,\s*-?\d+)*\s*\]/);
  if (arrMatch) {
    try {
      const arr = JSON.parse(arrMatch[0]);
      if (Array.isArray(arr) && assignArr(arr) > 0) return out;
    } catch (_) {}
  }

  if (expectedLen === 1) {
    const m = s.match(/\b(\d+)\b/);
    if (m) out[0] = parseInt(m[1], 10);
  }
  return out;
}

async function solveMcqBatch(items, cache, stats) {
  const results = new Array(items.length).fill(null);
  const uncached = [];
  const positions = [];

  for (let i = 0; i < items.length; i++) {
    const hit = lookupMcqCache(cache, items[i].q, items[i].o);
    if (hit) {
      results[i] = hit.idx;
      stats.cacheHits++;
      continue;
    }
    uncached.push(items[i]);
    positions.push(i);
  }

  if (uncached.length === 0) return results;

  const formatted = uncached
    .map((it, idx) => `${idx}: ${it.q}\nOptions: [${it.o.map((o, oi) => `${oi}: ${o}`).join(" | ")}]`)
    .join("\n\n");

  const n = uncached.length;
  const prompt = n === 1
    ? `You are an expert tutor. Read the question and all options carefully, then pick the single most accurate 0-based option index. Return ONLY JSON like {"a":[0]}.\n\n${formatted}`
    : `You are an expert tutor. Carefully solve all ${n} multiple-choice questions and pick the most accurate 0-based option index for each. Return ONLY JSON {"a":[...]} with exactly ${n} integers in order.\n\n${formatted}`;

  const numCtx = Math.min(4096, Math.max(1024, Math.ceil(prompt.length / 2.2) + 256));
  const raw = await callHybridAI(prompt, true, Math.min(256, Math.max(24, n * 6 + 16)), numCtx, stats);
  const parsed = extractIndicesFromText(raw, n);

  for (let j = 0; j < n; j++) {
    const origIdx = positions[j];
    const maxOpts = items[origIdx].o.length;
    let idx = parsed[j];
    let guessed = false;

    if (idx === null || idx < 0 || idx >= maxOpts) {
      const singleText = `0: ${uncached[j].q}\nOptions: [${uncached[j].o.map((o, oi) => `${oi}: ${o}`).join(" | ")}]`;
      const sRaw = await callHybridAI(
        `Read carefully and pick the single correct 0-based option index. Return ONLY JSON {"a":[0]}.\n\n${singleText}`,
        true,
        16,
        512,
        stats
      );
      const sParsed = extractIndicesFromText(sRaw, 1);
      if (sParsed[0] !== null && sParsed[0] >= 0 && sParsed[0] < maxOpts) {
        idx = sParsed[0];
      } else {
        idx = 0;
        guessed = true;
        stats.fallbackGuesses++;
        console.warn(`  [WARN] Bad AI JSON for Q: "${items[origIdx].q.slice(0, 50)}" -> fallback idx 0 (NOT cached)`);
      }
    }

    results[origIdx] = idx;
    if (!guessed) storeMcqCache(cache, items[origIdx].q, items[origIdx].o, idx);
  }

  saveJson(CACHE_FILE, cache);
  return results;
}

async function solveShortText(cacheKey, prompt, cache, stats) {
  if (cache[cacheKey] !== undefined && String(cache[cacheKey]).trim()) {
    stats.cacheHits++;
    return String(cache[cacheKey]);
  }
  const ans = await callHybridAI(prompt, false, 48, 512, stats);
  cache[cacheKey] = ans;
  saveJson(CACHE_FILE, cache);
  return ans;
}

function serializeForm($, formEl, preferredSubmitRegex) {
  const params = new URLSearchParams();
  $(formEl)
    .find("input, select, textarea")
    .each((_, el) => {
      const $el = $(el);
      const name = $el.attr("name");
      if (!name || $el.is(":disabled")) return;
      const type = ($el.attr("type") || "").toLowerCase();
      if (["submit", "button", "image", "reset", "file"].includes(type)) return;
      if (type === "radio" || type === "checkbox") {
        if ($el.is(":checked")) params.set(name, $el.val() || "1");
      } else {
        params.set(name, $el.val() || "");
      }
    });

  if (preferredSubmitRegex) {
    let chosen = null;
    $(formEl)
      .find('input[type="submit"], button[type="submit"], input[name="submitbutton"], button[name="submitbutton"]')
      .each((_, btn) => {
        if (chosen) return;
        const name = $(btn).attr("name");
        const val = $(btn).val() || $(btn).text() || "";
        if (name && !/cancel/i.test(name + " " + val) && preferredSubmitRegex.test(normText(val))) {
          chosen = { name, val: normText(val) || "Submit" };
        }
      });
    if (chosen) params.set(chosen.name, chosen.val);
  }
  return params;
}

async function markDocDone(session, html, $, pageUrl) {
  const manualBtn = $('button[data-action="toggle-manual-completion"][data-toggletype="manual:mark-done"]').first();
  if (manualBtn.length) {
    const cmid = manualBtn.attr("data-cmid") || getParamId(pageUrl);
    if (cmid) return await session.markDoneManual(cmid, html);
  }
  const toggleForm = $('form[action*="togglecompletion.php"]').first();
  if (toggleForm.length) {
    const compState = toggleForm.find('input[name="completionstate"]').val();
    if (!compState || compState === "1") {
      const actionUrl = new URL(toggleForm.attr("action") || "/course/togglecompletion.php", pageUrl).toString();
      const params = serializeForm($, toggleForm);
      if (!params.get("completionstate")) params.set("completionstate", "1");
      return await session.markDoneManual(params.get("id"), html, { actionUrl, params });
    }
  }
  return false;
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await worker(cur);
    }
  });
  await Promise.all(runners);
}

async function processCourseNotes(session, notes, stats) {
  await runPool(notes, CONCURRENCY, async (note) => {
    try {
      const tasks = [session.getHtml(note.href)];
      if (note.manualCmid) tasks.push(session.markDoneManual(note.manualCmid));
      const [res] = await Promise.all(tasks);

      if (res && res.isHtml && res.$) {
        // Handle Moodle Book chapters
        if (res.url.includes("/mod/book/view.php")) {
          const chUrls = new Set();
          res.$('a[href*="chapterid="]').each((_, a) => {
            try {
              const u = new URL(res.$(a).attr("href"), res.url);
              u.hash = "";
              if (u.toString() !== res.url) chUrls.add(u.toString());
            } catch (_) {}
          });
          if (chUrls.size > 0) {
            await runPool(Array.from(chUrls).slice(0, 20), CONCURRENCY, async (cu) => {
              await session.getHtml(cu).catch(() => {});
            });
          }
        }

        // Handle Moodle Lesson (follow Next / Continue links or forms up to 15 pages)
        if (res.url.includes("/mod/lesson/view.php")) {
          let cur = res;
          const seenLessonUrls = new Set([cur.url]);
          for (let step = 0; step < 15; step++) {
            if (!cur || !cur.$) break;
            const $l = cur.$;
            const nextForm = $l("#region-main form").filter((_, f) => {
              const txt = normText($l(f).find('input[type="submit"], button').map((__, b) => $l(b).val() || $l(b).text()).get().join(" "));
              return /next|continue|end of lesson|finish/i.test(txt);
            }).first();
            if (nextForm.length) {
              const act = new URL(nextForm.attr("action") || cur.url, cur.url).toString();
              const p = serializeForm($l, nextForm, /next|continue|end of lesson|finish/i);
              if (!p.get("sesskey") && session.sesskey) p.set("sesskey", session.sesskey);
              cur = await session.postForm(act, p).catch(() => null);
              continue;
            }
            const nextLink = $l("#region-main a").filter((_, a) => /next|continue|end of lesson|finish/i.test(normText($l(a).text()))).first();
            if (nextLink.length && nextLink.attr("href")) {
              const nu = new URL(nextLink.attr("href"), cur.url).toString();
              if (seenLessonUrls.has(nu)) break;
              seenLessonUrls.add(nu);
              cur = await session.getHtml(nu).catch(() => null);
              continue;
            }
            break;
          }
        }

        // Handle Moodle SCORM (/mod/scorm/view.php) -> launch player & send completed status
        if (res.url.includes("/mod/scorm/view.php")) {
          try {
            const $s = res.$;
            const scormForm = $s('form[action*="player.php"]').first();
            let playerRes = null;
            if (scormForm.length) {
              const act = new URL(scormForm.attr("action"), res.url).toString();
              const p = serializeForm($s, scormForm);
              if (!p.get("mode")) p.set("mode", "normal");
              playerRes = await session.postForm(act, p).catch(() => null);
            } else {
              const scoid = $s('input[name="scoid"]').val() || "";
              const cm = note.id || getParamId(res.url);
              if (cm) {
                playerRes = await session.getHtml(`${session.baseUrl}/mod/scorm/player.php?cm=${cm}&currentorg=&mode=normal${scoid ? `&scoid=${scoid}` : ""}`).catch(() => null);
              }
            }
            if (playerRes && playerRes.html) {
              const scoidMatch = playerRes.html.match(/scoid\s*[:=]\s*['"]?(\d+)/i);
              const scormIdMatch = playerRes.html.match(/scormid\s*[:=]\s*['"]?(\d+)/i) || res.html.match(/scormid\s*[:=]\s*['"]?(\d+)/i);
              const sk = extractSesskey(playerRes.html) || extractSesskey(res.html) || session.sesskey;
              if (scoidMatch && scormIdMatch && sk) {
                const dm = new URLSearchParams({
                  id: String(note.id || ""),
                  a: scormIdMatch[1],
                  sesskey: sk,
                  attempt: "1",
                  scoid: scoidMatch[1],
                  "cmi__core__lesson_status": "completed",
                  "cmi__core__score__raw": "100",
                  "cmi__completion_status": "completed",
                  "cmi__success_status": "passed"
                });
                await session.postForm(`${session.baseUrl}/mod/scorm/datamodel.php`, dm).catch(() => null);
              }
            }
          } catch (_) {}
        }

        // Handle Moodle URL / Resource / Page / H5P redirect or embedded links
        if (res.url.includes("/mod/url/view.php") || res.url.includes("/mod/resource/view.php")) {
          const clickLink = res.$('#region-main .urlworkaround a, #region-main .resourceworkaround a').first();
          if (clickLink.length && clickLink.attr("href")) {
            try {
              const target = new URL(clickLink.attr("href"), res.url).toString();
              if (target.startsWith(session.baseUrl)) {
                await session.getHtml(target).catch(() => {});
              }
            } catch (_) {}
          }
        }

        // Mark manual completion if button/form exists, else try AJAX completion by cmid
        let marked = false;
        if (!note.manualCmid) {
          marked = await markDocDone(session, res.html, res.$, res.url);
          if (!marked && note.id) {
            await session.markDoneManual(note.id, res.html).catch(() => false);
          }
        }
      } else if (note.id && !note.manualCmid) {
        await session.markDoneManual(note.id).catch(() => false);
      }
      stats.notesDone++;
    } catch (err) {
      console.warn(`  Note error (${note.name.slice(0, 30)}): ${err.message}`);
    }
  });
}

async function solveQuiz(session, quiz, cache, stats, allowReattempt = false) {
  const intro = await session.getHtml(quiz.href);
  if (!intro.isHtml || !intro.$) return;
  let $ = intro.$;
  let url = intro.url;
  const mainText = normText($("#region-main").text());

  if (/no more attempts are allowed|maximum number of attempts|quiz is closed|not allowed to attempt/i.test(mainText) && !/continue/i.test(mainText)) return;
  if (!allowReattempt && /re-?attempt quiz/i.test(mainText) && !/continue.*attempt/i.test(mainText)) {
    await markDocDone(session, intro.html, $, url);
    return;
  }

  if ($('form[action*="startattempt.php"] input[type="password"], #mod_quiz_preflight_check_form input[type="password"]').length > 0) {
    console.log(`  Skipping password-gated quiz: ${quiz.name}`);
    stats.skipped++;
    return;
  }

  let attemptPage = null;
  const btnRegex = allowReattempt
    ? /continue.*attempt|attempt quiz|re-?attempt|start attempt/i
    : /continue.*attempt|attempt quiz|start attempt/i;

  const actionLink = $("a")
    .filter((_, a) => {
      const href = $(a).attr("href") || "";
      const txt = normText($(a).text());
      return btnRegex.test(txt) || /\/mod\/quiz\/(attempt|startattempt)\.php/i.test(href);
    })
    .first();

  const actionForm = $("form")
    .filter((_, f) => {
      const action = $(f).attr("action") || "";
      if (/startattempt\.php|attempt\.php/i.test(action) || $(f).attr("id") === "mod_quiz_preflight_check_form") return true;
      const txt = normText($(f).find('input[type="submit"], button').map((__, b) => $(b).val() || $(b).text()).get().join(" "));
      return btnRegex.test(txt);
    })
    .first();

  if (actionLink.length && actionLink.attr("href") && !actionForm.length) {
    attemptPage = await session.getHtml(new URL(actionLink.attr("href"), url).toString());
  } else if (actionForm.length) {
    let actionUrl = new URL(actionForm.attr("action") || "/mod/quiz/startattempt.php", url).toString();
    let params = serializeForm($, actionForm, btnRegex);
    if (!params.get("sesskey") && session.sesskey) params.set("sesskey", session.sesskey);

    const method = (actionForm.attr("method") || "POST").toUpperCase();
    let res = method === "GET"
      ? await session.getHtml((() => { const u = new URL(actionUrl); params.forEach((v, k) => u.searchParams.set(k, v)); return u.toString(); })())
      : await session.postForm(actionUrl, params);

    if (res.$ && !res.url.includes("/mod/quiz/attempt.php")) {
      const preForm = res.$('form#mod_quiz_preflight_check_form, form[action*="startattempt.php"]').first();
      if (preForm.length && preForm.find('input[type="password"]').length === 0) {
        actionUrl = new URL(preForm.attr("action") || actionUrl, res.url).toString();
        params = serializeForm(res.$, preForm, btnRegex);
        preForm.find('input[type="checkbox"]').each((_, cb) => {
          const name = res.$(cb).attr("name");
          if (name) params.set(name, res.$(cb).val() || "1");
        });
        if (!params.get("sesskey") && session.sesskey) params.set("sesskey", session.sesskey);
        res = await session.postForm(actionUrl, params);
      }
    }
    attemptPage = res;
  } else {
    await markDocDone(session, intro.html, $, url);
    return;
  }

  let cur = attemptPage;
  let prevSig = "";

  for (let pageNo = 1; pageNo <= 80; pageNo++) {
    if (!cur || !cur.$) break;
    $ = cur.$;
    url = cur.url;

    if (url.includes("/mod/quiz/summary.php")) {
      const finForm = $('form[action*="processattempt.php"]')
        .filter((_, f) => {
          const hasFin = $(f).find('input[name="finishattempt"]').length > 0;
          const btnTxt = normText($(f).find('input[type="submit"], button').map((__, b) => $(b).val() || $(b).text()).get().join(" "));
          return hasFin || /submit all and finish|finish attempt|submit/i.test(btnTxt);
        })
        .first();
      if (!finForm.length) break;
      const actionUrl = new URL(finForm.attr("action") || "/mod/quiz/processattempt.php", url).toString();
      const params = serializeForm($, finForm, /submit all and finish|finish attempt|submit/i);
      params.set("finishattempt", "1");
      if (!params.get("sesskey") && session.sesskey) params.set("sesskey", session.sesskey);
      await session.postForm(actionUrl, params);
      stats.quizzesDone++;
      console.log(`  Submitted quiz: ${quiz.name}`);
      return;
    }

    if (url.includes("/mod/quiz/review.php")) {
      stats.quizzesDone++;
      return;
    }

    const sig = `${url}|${$('input[name="thispage"]').val() || ""}`;
    if (sig === prevSig) break;
    prevSig = sig;

    const form = $('form#responseform, form[action*="processattempt.php"]').first();
    if (!form.length) break;

    const actionUrl = new URL(form.attr("action") || "/mod/quiz/processattempt.php", url).toString();
    const params = serializeForm($, form);
    const questions = form.find(".que").toArray();

    for (const qEl of questions) {
      if (/\bddwtos\b|\bddimageortext\b|\bddmarker\b/i.test($(qEl).attr("class") || "")) {
        stats.unsupported++;
      }
    }

    const mcqJobs = [];
    for (const qEl of questions) {
      const $q = $(qEl);
      const qText = extractCleanText($, $q.find(".qtext").first());
      if (!qText) continue;
      const radios = $q
        .find('input[type="radio"]:not([disabled])')
        .toArray()
        .filter((r) => $(r).val() !== "-1" && $(r).closest(".qtype_multichoice_clearchoice").length === 0);
      if (radios.length > 0) {
        const opts = radios.map((r) => extractOptionText($, $q, r));
        mcqJobs.push({ radios, q: qText, o: opts });
      }
    }

    if (mcqJobs.length > 0) {
      const chosenIndices = await solveMcqBatch(
        mcqJobs.map((j) => ({ q: j.q, o: j.o })),
        cache,
        stats
      );
      for (let i = 0; i < mcqJobs.length; i++) {
        const target = mcqJobs[i].radios[chosenIndices[i]] || mcqJobs[i].radios[0];
        if (target && $(target).attr("name")) {
          params.set($(target).attr("name"), $(target).val() || "0");
          stats.questionsAnswered++;
        }
      }
    }

    for (const qEl of questions) {
      const $q = $(qEl);
      const qText = extractCleanText($, $q.find(".qtext").first());
      if (!qText) continue;
      if ($q.find('input[type="radio"]:not([disabled])').length > 0) continue;

      const checks = $q.find('input[type="checkbox"]:not([disabled])').toArray();
      if (checks.length > 0) {
        const opts = checks.map((c) => extractOptionText($, $q, c));
        let pickedIdx = lookupCheckCache(cache, qText, opts);
        if (!pickedIdx) {
          const raw = await callHybridAI(
            `Select ALL correct 0-based indices. Return ONLY JSON like {"a":[0,2]}.\nQ: ${qText}\n${opts.map((o, k) => `${k}: ${o}`).join("\n")}`,
            true,
            32,
            512,
            stats
          );
          pickedIdx = [...new Set((raw.match(/\d+/g) || []).map(Number).filter((n) => n >= 0 && n < checks.length))];
          if (pickedIdx.length === 0) {
            pickedIdx = [0];
            stats.fallbackGuesses++;
          } else {
            storeCheckCache(cache, qText, opts, pickedIdx);
            saveJson(CACHE_FILE, cache);
          }
        } else {
          stats.cacheHits++;
        }
        const pickedSet = new Set(pickedIdx);
        checks.forEach((cb, idx) => {
          const nm = $(cb).attr("name");
          if (nm) params.set(nm, pickedSet.has(idx) ? ($(cb).val() || "1") : "0");
        });
        stats.questionsAnswered++;
        continue;
      }

      const selects = $q.find("select:not([disabled])").toArray();
      if (selects.length > 0) {
        for (const sel of selects) {
          const nm = $(sel).attr("name");
          if (!nm) continue;
          const opts = $(sel).find("option").toArray().map((o) => ({ text: normText($(o).text()), val: $(o).val() }));
          const lbl = extractCleanText($, $(sel).closest("tr").length ? $(sel).closest("tr") : $(sel).parent());
          const key = `sel2|${normKey(qText)}|${normKey(lbl)}|${opts.map((o) => normKey(o.text)).sort().join("||")}`;
          const raw = await solveShortText(
            key,
            `Pick matching option index (skip 0 if Choose). Digit ONLY.\nQ: ${qText}\nItem: ${lbl}\n${opts.map((o, k) => `${k}: ${o.text}`).join("\n")}`,
            cache,
            stats
          );
          let idx = parseInt((raw.match(/\d+/) || ["0"])[0], 10);
          if (idx === 0 && opts.length > 1 && /choose|^$/i.test(opts[0].text)) idx = 1;
          if (idx >= opts.length) idx = 0;
          params.set(nm, opts[idx].val || "");
        }
        stats.questionsAnswered++;
        continue;
      }

      const textInp = $q.find('input[type="text"]:not([disabled]), input[type="number"]:not([disabled])').first();
      if (textInp.length && textInp.attr("name")) {
        const ans = await solveShortText(
          `txt2|${normKey(qText)}`,
          `Reply ONLY with the exact short answer. No extra words.\nQ: ${qText}`,
          cache,
          stats
        );
        params.set(textInp.attr("name"), ans);
        stats.questionsAnswered++;
      }
    }

    const nextBtn = form.find('input[name="next"], button[name="next"], input[type="submit"], button[type="submit"]')
      .filter((_, b) => /next|finish|submit/i.test(normText($(b).val() || $(b).text())))
      .first();
    const nextName = nextBtn.attr("name") || "next";
    params.set(nextName, nextBtn.val() || normText(nextBtn.text()) || "Next page");
    if (!params.get("sesskey") && session.sesskey) params.set("sesskey", session.sesskey);

    cur = await session.postForm(actionUrl, params);
  }
}

async function scanCourseAllItems(session, courseId) {
  const courseUrl = `${session.baseUrl}/course/view.php?id=${courseId}`;
  const page = await session.getHtml(courseUrl);
  if (!page.isHtml || !page.$ || /\/login\/|\/enrol\/index\.php/i.test(page.url)) {
    return { accessible: false, items: [], cert: { found: false, open: false } };
  }

  const $ = page.$;
  const allItems = new Map();
  extractActivitiesFromDoc($, page.url).forEach((it) => allItems.set(it.href, it));
  let cert = checkCertificateStatus($, page.url);

  const secUrls = new Set();
  $('a[href*="/course/section.php?id="], a[href*="/course/view.php"]').each((_, a) => {
    try {
      const u = new URL($(a).attr("href"), page.url);
      u.hash = "";
      if (u.pathname.includes("/course/section.php") && u.searchParams.get("id")) {
        secUrls.add(u.toString());
      } else if (u.pathname.includes("/course/view.php") && u.searchParams.get("id") === String(courseId) && u.searchParams.get("section")) {
        secUrls.add(u.toString());
      }
    } catch (_) {}
  });

  await runPool(Array.from(secUrls).slice(0, 40), CONCURRENCY, async (su) => {
    try {
      const sp = await session.getHtml(su);
      if (sp.isHtml && sp.$) {
        extractActivitiesFromDoc(sp.$, sp.url).forEach((it) => {
          if (!allItems.has(it.href)) allItems.set(it.href, it);
        });
        const sc = checkCertificateStatus(sp.$, sp.url);
        if (sc.found) {
          cert.found = true;
          if (sc.open) {
            cert.open = true;
            if (sc.href) cert.href = sc.href;
          }
        }
      }
    } catch (_) {}
  });

  return { accessible: true, items: Array.from(allItems.values()), cert };
}


function sanitizeFilePart(s) {
  return String(s || "")
    .replace(/@.*/, "")
    .replace(/[^a-zA-Z0-9\u1200-\u137F_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "Student";
}

function courseLabel(courseId) {
  const map = { "2": "Course1", "3": "Course2", "4": "Course3" };
  return map[String(courseId)] || `Course${courseId}`;
}

async function fetchPdfBuffer(session, url, method = "GET", body = null) {
  const opts = { method };
  if (body) {
    opts.headers = { "Content-Type": "application/x-www-form-urlencoded" };
    opts.body = body;
  }
  const { res } = await session.request(url, opts);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  const isPdf = ct.includes("application/pdf") || (buf.length > 100 && buf.subarray(0, 4).toString("ascii") === "%PDF");
  return { isPdf, buf, ct, url: res.url || url, html: isPdf ? "" : buf.toString("utf8") };
}

async function downloadCertificate(session, certHref, courseId, stats) {
  if (!certHref) return null;
  try {
    // Ensure we have student's full name if not captured at login
    if (!session.fullName) {
      const prof = await session.getHtml(`${session.baseUrl}/user/profile.php`).catch(() => null);
      if (prof && prof.$) {
        const fn = normText(prof.$(".page-header-headings h1, .userprofile h2, .usertext").first().text());
        if (fn && !/profile|dashboard/i.test(fn)) session.fullName = fn;
      }
    }

    let attempt = await fetchPdfBuffer(session, certHref, "GET");

    if (!attempt.isPdf && attempt.html) {
      const $ = cheerio.load(attempt.html);
      // 1) Try form submit (customcert / simplecertificate / certificate)
      const certForm = $("#region-main form").filter((_, f) => {
        const act = String($(f).attr("action") || "");
        const txt = normText($(f).text() + " " + $(f).find('input[type="submit"], button').map((__, b) => $(b).val() || $(b).text()).get().join(" "));
        return /certificate|customcert|simplecertificate|download|issue/i.test(act + " " + txt);
      }).first();

      if (certForm.length) {
        const act = new URL(certForm.attr("action") || attempt.url, attempt.url).toString();
        const method = String(certForm.attr("method") || "POST").toUpperCase();
        const params = serializeForm($, certForm);
        if (!params.get("sesskey") && session.sesskey) params.set("sesskey", session.sesskey);
        if (method === "GET") {
          const u = new URL(act);
          for (const [k, v] of params.entries()) u.searchParams.set(k, v);
          attempt = await fetchPdfBuffer(session, u.toString(), "GET");
        } else {
          attempt = await fetchPdfBuffer(session, act, "POST", params.toString());
        }
      }

      // 2) Try direct download links if still not PDF
      if (!attempt.isPdf) {
        const dlLink = $('#region-main a[href*="downloadown=1"], #region-main a[href*="action=get"], #region-main a[href*=".pdf"], #region-main a').filter((_, a) => {
          const h = String($(a).attr("href") || "");
          const t = normText($(a).text());
          return /downloadown=1|action=get|\.pdf/i.test(h) || /download|get.*certificate|view.*certificate/i.test(t);
        }).first();
        if (dlLink.length && dlLink.attr("href")) {
          const dlUrl = new URL(dlLink.attr("href"), attempt.url).toString();
          attempt = await fetchPdfBuffer(session, dlUrl, "GET");
        }
      }

      // 3) Fallback: append downloadown=1 for mod_customcert
      if (!attempt.isPdf && /mod\/customcert\/view\.php/i.test(certHref)) {
        const u = new URL(certHref);
        u.searchParams.set("downloadown", "1");
        attempt = await fetchPdfBuffer(session, u.toString(), "GET");
      }
    }

    if (attempt.isPdf) {
      const certDir = path.join(process.cwd(), "certificates");
      fs.mkdirSync(certDir, { recursive: true });
      const namePart = session.fullName ? `${sanitizeFilePart(session.fullName)}_${sanitizeFilePart(session.username)}` : sanitizeFilePart(session.username);
      const fileName = `${namePart}_${courseLabel(courseId)}.pdf`;
      const fullPath = path.join(certDir, fileName);
      fs.writeFileSync(fullPath, attempt.buf);
      const relPath = `certificates/${fileName}`;
      stats.certFiles = stats.certFiles || [];
      if (!stats.certFiles.includes(relPath)) stats.certFiles.push(relPath);
      console.log(`  [CERT SAVED] ${relPath} (${(attempt.buf.length / 1024).toFixed(1)} KB)`);
      return relPath;
    } else {
      console.warn(`  [CERT WARN] Course ${courseId} cert page opened but PDF not returned (${attempt.ct || "unknown"}).`);
      return null;
    }
  } catch (err) {
    console.warn(`  [CERT ERROR] Course ${courseId}: ${err.message}`);
    return null;
  }
}

async function runCourse(session, courseId, cache, stats) {
  const maxCertRounds = 1;
  let finalCert = { found: false, open: false };

  for (let round = 1; round <= maxCertRounds; round++) {
    const noteAttempts = new Map();
    const attemptedQuizzes = new Set();
    const allowReattempt = round > 1;
    let lastCert = { found: false, open: false };

    if (round > 1) {
      console.log(`  [Course ${courseId}] Certificate still locked — recovery round ${round}/${maxCertRounds}...`);
    }

    for (let pass = 1; pass <= 8; pass++) {
      const scan = await scanCourseAllItems(session, courseId);
      if (!scan.accessible) {
        console.log(`  Course ${courseId}: unavailable / not enrolled.`);
        stats.certs[String(courseId)] = "N/A";
        return;
      }
      lastCert = scan.cert;
      finalCert = lastCert;

      const pendingNotes = scan.items.filter((it) => !it.done && !it.isQuiz && (noteAttempts.get(it.href) || 0) < 3);
      const pendingQuizzes = scan.items
        .filter((it) => !it.done && it.isQuiz && isTargetQuiz(it.name) && !attemptedQuizzes.has(it.href))
        .sort((a, b) => compareSortKeys(quizSortKey(a), quizSortKey(b)));

      if (TEST_ONLY) {
        console.log(`  [TEST_ONLY] Course ${courseId}: ${scan.items.length} items | ${pendingNotes.length} notes | ${pendingQuizzes.length} quizzes | Cert: ${lastCert.found ? (lastCert.open ? "OPEN" : "LOCKED") : "N/A"}`);
        stats.certs[String(courseId)] = finalCert.found ? (finalCert.open ? "OPEN" : "LOCKED") : "N/A";
        return;
      }

      console.log(`  [Course ${courseId}] R${round} Pass ${pass} scan: ${scan.items.length} total | ${pendingNotes.length} notes | ${pendingQuizzes.length} quizzes | Cert: ${lastCert.found ? (lastCert.open ? "OPEN" : "LOCKED") : "N/A"}`);
      if (pendingNotes.length === 0 && pendingQuizzes.length === 0) break;

      if (pendingNotes.length > 0) {
        console.log(`  [Course ${courseId}] R${round} Pass ${pass}: ${pendingNotes.length} note(s) (x${CONCURRENCY})...`);
        pendingNotes.forEach((n) => noteAttempts.set(n.href, (noteAttempts.get(n.href) || 0) + 1));
        if (pass === 2 && pendingNotes.length > 0) {
          const sample = pendingNotes.slice(0, 3).map((n) => `${n.name.slice(0, 28)} (${n.href.replace(session.baseUrl, "")})`).join(" | ");
          console.log(`  [Course ${courseId}] Still undone sample: ${sample}`);
        }
        await processCourseNotes(session, pendingNotes, stats);
      }

      const regularQuizzes = pendingQuizzes.filter((q) => !/final/i.test(q.name || ""));
      const finalQuizzes = pendingQuizzes.filter((q) => /final/i.test(q.name || ""));

      if (regularQuizzes.length > 0) {
        console.log(`  [Course ${courseId}] R${round} Pass ${pass}: solving ${regularQuizzes.length} quiz(zes) in parallel (x${QUIZ_CONCURRENCY})...`);
        regularQuizzes.forEach((q) => attemptedQuizzes.add(q.href));
        await runPool(regularQuizzes, QUIZ_CONCURRENCY, async (quiz) => {
          console.log(`  [Course ${courseId}] Quiz: ${quiz.name}`);
          try {
            await solveQuiz(session, quiz, cache, stats, allowReattempt);
          } catch (err) {
            console.warn(`  Quiz error (${quiz.name}): ${err.message}`);
          }
        });
      }

      for (const quiz of finalQuizzes) {
        attemptedQuizzes.add(quiz.href);
        console.log(`  [Course ${courseId}] Final Quiz: ${quiz.name}`);
        try {
          await solveQuiz(session, quiz, cache, stats, allowReattempt);
        } catch (err) {
          console.warn(`  Quiz error (${quiz.name}): ${err.message}`);
        }
      }
    }

    if (!lastCert.found || lastCert.open) {
      if (lastCert.open) {
        console.log(`  [Course ${courseId}] Certificate is OPEN! Downloading PDF...`);
        await downloadCertificate(session, lastCert.href, courseId, stats);
      }
      break;
    }
  }

  stats.certs[String(courseId)] = finalCert.found ? (finalCert.open ? "OPEN" : "LOCKED") : "N/A";
}

let isPushing = false;
function gitSaveProgress(label, quiet = false) {
  if (!GIT_AUTO_COMMIT || isPushing) return { ok: true, pushed: false };
  isPushing = true;
  const branch = process.env.GITHUB_REF_NAME || "main";
  try {
    execSync("git add answers-cache.json status.json" + (fs.existsSync(path.join(process.cwd(), "certificates")) ? " certificates" : ""), { stdio: "pipe" });
    try {
      execSync("git diff --cached --quiet", { stdio: "pipe" });
      return { ok: true, pushed: false };
    } catch (_) {}

    const safeLabel = label.replace(/["`$\\]/g, "");
    execSync(`git commit -m "chore: save progress (${safeLabel}) [skip ci]"`, { stdio: "pipe" });
    try {
      execSync(`git pull --rebase --autostash origin ${branch}`, { stdio: "pipe", shell: "/bin/sh" });
    } catch (pullErr) {
      if (!quiet) _origWarn(`  [WARN] git pull --rebase: ${(pullErr.stderr || pullErr.message).toString().slice(0, 160)}`);
    }
    execSync(`git push origin HEAD:${branch}`, { stdio: "pipe" });
    LAST_PUSHED_SEQ = LOG_SEQ;
    if (!quiet) console.log(`  [OK] Pushed progress to ${branch} (${label})`);
    return { ok: true, pushed: true };
  } catch (err) {
    const detail = (err.stderr ? err.stderr.toString() : err.message).trim().slice(0, 260);
    if (!quiet) console.error(`  [GIT PUSH ERROR] (${label}): ${detail}`);
    return { ok: false, pushed: false, error: detail };
  } finally {
    isPushing = false;
  }
}

async function main() {
  const students = parseStudents(STUDENTS_RAW);
  const courses = parseCourses(COURSES_RAW);
  if (students.length === 0) {
    throw new Error("No valid students provided. Format: username:password (one per line)");
  }

  console.log(`HYBRID FAST BOT | Mode: ${TEST_ONLY ? "TEST_ONLY" : "LIVE"} | Concurrency: ${CONCURRENCY} | Courses: ${courses.join(", ")} | Students: ${students.length}`);

  const aiSec = await preflightAICheck();
  const cache = loadJson(CACHE_FILE, {});
  const status = {
    mode: TEST_ONLY ? "TEST_ONLY" : "LIVE",
    engine: "HYBRID (API + Ollama Fallback)",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    running: true,
    currentStudent: "",
    currentStep: "Starting...",
    aiPreflightSec: aiSec,
    courses,
    totalStudents: students.length,
    completedStudents: 0,
    cacheSize: Object.keys(cache).length,
    gitWarnings: [],
    logs: LOG_BUFFER,
    results: []
  };
  saveJson(STATUS_FILE, status);
  gitSaveProgress("started", true);


    for (let i = 0; i < students.length; i++) {
      const st = students[i];
      const tag = `S${i + 1}/${students.length} (${st.username})`;
      const t0 = Date.now();
      const stats = {
        notesDone: 0,
        quizzesDone: 0,
        questionsAnswered: 0,
        cacheHits: 0,
        apiCalls: 0,
        ollamaCalls: 0,
        lastEngine: "",
        fallbackGuesses: 0,
        unsupported: 0,
        skipped: 0,
        certs: {}
      };
      const resultEntry = { student: st.username, ok: false, durationSec: 0, ...stats, error: "" };

      status.currentStudent = st.username;
      status.currentStep = `Logging in (${i + 1}/${students.length})...`;
      status.updatedAt = new Date().toISOString();
      status.logs = LOG_BUFFER;
      saveJson(STATUS_FILE, status);

      console.log(`\n=== ${tag} ===`);
      try {
        const session = new MoodleSession(BASE_URL);
        await session.login(st.username, st.password);
        console.log(`  Login OK (sesskey: ${session.sesskey ? "found" : "missing"})`);
        for (const cid of courses) {
          status.currentStep = `Course ${cid} (${stats.lastEngine || "AI"})...`;
          await runCourse(session, cid, cache, stats);
          status.updatedAt = new Date().toISOString();
          status.cacheSize = Object.keys(cache).length;
          status.logs = LOG_BUFFER;
          saveJson(CACHE_FILE, cache);
          saveJson(STATUS_FILE, status);
          gitSaveProgress(`${st.username}-c${cid}`);
        }
        resultEntry.ok = true;
      } catch (err) {
        resultEntry.error = err.message;
        console.error(`  ${tag} failed: ${err.message}`);
      }

      resultEntry.durationSec = Math.round((Date.now() - t0) / 1000);
      Object.assign(resultEntry, stats);
      status.results.push(resultEntry);
      status.completedStudents = i + 1;
      status.cacheSize = Object.keys(cache).length;
      status.updatedAt = new Date().toISOString();
      status.logs = LOG_BUFFER;

      saveJson(CACHE_FILE, cache);
      saveJson(STATUS_FILE, status);
      const g = gitSaveProgress(`${st.username}`);
      if (!g.ok) {
        status.gitWarnings.push(`S${i + 1} (${st.username}): ${g.error}`);
        saveJson(STATUS_FILE, status);
      }
    }


  status.running = false;
  status.currentStudent = "";
  status.currentStep = "Completed";
  status.finishedAt = new Date().toISOString();
  status.updatedAt = status.finishedAt;
  status.cacheSize = Object.keys(cache).length;
  status.logs = LOG_BUFFER;
  saveJson(STATUS_FILE, status);
  const gFinal = gitSaveProgress("batch-complete");
  if (!gFinal.ok) {
    status.gitWarnings.push(`final: ${gFinal.error}`);
    saveJson(STATUS_FILE, status);
    process.exitCode = 1;
  }

  console.log(`\nDone! ${status.completedStudents}/${status.totalStudents} processed | Cache: ${status.cacheSize}`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  try {
    const st = loadJson(STATUS_FILE, {});
    st.running = false;
    st.error = err.message;
    st.logs = LOG_BUFFER;
    st.updatedAt = new Date().toISOString();
    saveJson(STATUS_FILE, st);
    gitSaveProgress("fatal-error", true);
  } catch (_) {}
  process.exit(1);
});

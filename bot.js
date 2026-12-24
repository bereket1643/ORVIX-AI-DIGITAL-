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
const GIT_AUTO_COMMIT = process.env.GIT_AUTO_COMMIT === "1";

const CACHE_FILE = path.join(process.cwd(), "answers-cache.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const CERT_DIR = path.join(process.cwd(), "certificates");

// ================= LOGGING =================
const LOGS = [];
function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  LOGS.push(line);
  if (LOGS.length > 300) LOGS.shift();
  console.log(line);
}

function saveStatus(state, results = []) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      state,
      updatedAt: new Date().toISOString(),
      logs: LOGS.slice(-150),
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

// ================= TEXT & CACHE =================
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const toFlat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const stripQ = (s) => norm(s).replace(/^(?:question\s*\d+[:.)\s-]*|q\d+[:.)\s-]*|\d+[.):]\s*)/i, "");
const stripOpt = (s) => norm(s).replace(/^(?:[a-f][.):]\s*|\d+[.):]\s*)/i, "");

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch (_) { return {}; }
}
function saveCache(cache) {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch (_) {}
}

function lookupCache(cache, qText, opts) {
  const qClean = toFlat(stripQ(qText));
  const qRaw = toFlat(qText);
  let entry = cache[qClean] || cache[qRaw] ||
    (qClean.length > 180 ? cache[qClean.slice(0, 180)] : null) ||
    (qRaw.length > 180 ? cache[qRaw.slice(0, 180)] : null);

  if (!entry && qClean.length >= 20) {
    for (const [k, v] of Object.entries(cache)) {
      if (k.length >= 18 && v && typeof v === "object" && (qClean.startsWith(k) || k.startsWith(qClean))) {
        entry = v;
        break;
      }
    }
  }
  if (!entry) return -1;

  const cands = [];
  if (typeof entry === "string") cands.push(entry);
  else {
    if (entry.rightanswer) cands.push(entry.rightanswer);
    if (entry.ans) cands.push(entry.ans);
    if (Array.isArray(entry.correct)) cands.push(...entry.correct);
  }

  const flatOpts = opts.map(o => toFlat(stripOpt(o)));
  for (const c of cands) {
    const cf = toFlat(stripOpt(c));
    if (!cf) continue;
    const idx = flatOpts.indexOf(cf);
    if (idx >= 0) return idx;
    if (cf.length >= 6) {
      const part = flatOpts.map((o, i) => (o && (o.includes(cf) || cf.includes(o)) ? i : -1)).filter(i => i >= 0);
      if (part.length === 1) return part[0];
    }
  }
  return -1;
}

function storeCache(cache, qText, ansText) {
  const k = toFlat(stripQ(qText));
  if (k && ansText) {
    cache[k] = { rightanswer: norm(ansText), correct: [norm(ansText)] };
  }
}

// ================= MULTI-PROVIDER AI (GEMINI / GROQ / CEREBRAS / OPENROUTER) =================
let gIdx = 0, qIdx = 0, cIdx = 0, oIdx = 0;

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

const groqRef = { v: 0 }, cerebrasRef = { v: 0 }, orRef = { v: 0 };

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

async function askAI(items) {
  const list = items.map((it, i) => `${i}: ${it.q}\nOptions: ${it.o.map((o, oi) => `[${oi}] ${o}`).join(" | ")}`).join("\n\n");
  const prompt = `Pick the single best 0-based option index for each question. Return ONLY valid JSON: {"a":[...]} with exactly ${items.length} integers.\n\n${list}`;

  const { text: raw } = await callAnyAI(prompt);
  const m = raw.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : raw);
  const arr = Array.isArray(parsed.a) ? parsed.a : (Array.isArray(parsed) ? parsed : []);
  return items.map((it, i) => {
    const v = Number(arr[i]);
    return Number.isInteger(v) && v >= 0 && v < it.o.length ? v : 0;
  });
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
      const res = await fetch(curUrl, { method, headers: h, body, redirect: "manual" });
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
    items.set(href, {
      href,
      cmid,
      name: norm(a.text()) || "Activity",
      done: isDone($, $li),
      isQuiz: /\/mod\/quiz\/view\.php/i.test(href),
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
    items.set(href, {
      href,
      cmid: new URL(href).searchParams.get("id") || "",
      name: norm(a.text()) || "Activity",
      done,
      isQuiz: /\/mod\/quiz\/view\.php/i.test(href),
      isCert: /\bcertificate\b/i.test(a.text())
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
    // Manual completion button or cmid fallback
    if (note.cmid) await session.markDone(note.cmid);
  } catch (_) {}
}

// ================= SOLVE QUIZ =================
async function solveQuiz(session, quiz, cache, stats) {
  const intro = await session.getHtml(quiz.href);
  let $ = intro.$;
  let url = intro.url;

  // Start or continue attempt
  let attemptPage = null;
  const contLink = $('a[href*="/mod/quiz/attempt.php"]').first();
  if (contLink.length) {
    attemptPage = await session.getHtml(new URL(contLink.attr("href"), url).toString());
  } else {
    const startForm = $('form[action*="startattempt.php"]').first();
    if (!startForm.length) return;
    const act = new URL(startForm.attr("action"), url).toString();
    const p = serializeForm($, startForm);
    if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
    attemptPage = await session.postForm(act, p);
  }

  for (let pageNum = 0; pageNum < 25; pageNum++) {
    if (!attemptPage || /summary\.php|review\.php/i.test(attemptPage.url)) break;
    $ = attemptPage.$;
    url = attemptPage.url;
    const form = $("#responseform").first();
    if (!form.length) break;

    const params = serializeForm($, form);
    const uncached = [];
    const qs = [];

    $(".que").each((_, qEl) => {
      const $q = $(qEl);
      const qText = norm($q.find(".qtext").text());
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
        const cachedIdx = lookupCache(cache, qText, opts);
        const item = { q: qText, o: opts, vals, name, idx: cachedIdx };
        qs.push(item);
        if (cachedIdx >= 0) stats.cacheHits++;
        else uncached.push(item);
      }
    });

    if (uncached.length > 0) {
      // Batch 15 questions per Gemini call
      for (let i = 0; i < uncached.length; i += 15) {
        const batch = uncached.slice(i, i + 15);
        try {
          const idxs = await askAI(batch);
          batch.forEach((it, bi) => {
            it.idx = idxs[bi];
            storeCache(cache, it.q, it.o[it.idx]);
          });
          stats.aiCalls++;
        } catch (e) {
          log(`  [AI WARN] ${e.message}`);
          batch.forEach(it => { it.idx = 0; });
        }
      }
    }

    for (const it of qs) {
      if (it.name && it.idx >= 0 && it.vals[it.idx] !== undefined) {
        params.set(it.name, it.vals[it.idx]);
      }
    }

    const nextBtn = form.find('input[name="next"], button[name="next"]').first();
    if (nextBtn.length) params.set("next", nextBtn.val() || "Next page");
    const act = new URL(form.attr("action") || url, url).toString();
    attemptPage = await session.postForm(act, params);
  }

  // Finish & submit on summary.php
  if (attemptPage && /summary\.php/i.test(attemptPage.url)) {
    const $s = attemptPage.$;
    const finForm = $s('form[action*="processattempt.php"]').first();
    if (finForm.length) {
      const act = new URL(finForm.attr("action"), attemptPage.url).toString();
      const p = serializeForm($s, finForm);
      p.set("finishattempt", "1");
      if (session.sesskey && !p.get("sesskey")) p.set("sesskey", session.sesskey);
      await session.postForm(act, p);
      stats.quizzesDone++;
    }
  }
}

// ================= CERTIFICATE DOWNLOADER =================
const safeName = (s) => String(s || "").replace(/@.*/, "").replace(/[^a-zA-Z0-9\u1200-\u137F_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "Student";
const courseTag = (id) => ({ "2": "Course1", "3": "Course2", "4": "Course3" }[String(id)] || `Course${id}`);

async function fetchPdf(session, url, method = "GET", body = null) {
  const m = String(method || "GET").toUpperCase();
  const opts = { method: m };
  if (body && m !== "GET" && m !== "HEAD") { opts.headers = { "Content-Type": "application/x-www-form-urlencoded" }; opts.body = body; }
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

// ================= MAIN =================
async function main() {
  const rawStudents = (process.env.STUDENTS || "").trim();
  const courses = (process.env.COURSES || "2,3,4").split(",").map(s => s.trim()).filter(Boolean);
  const students = rawStudents.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
    if (line.includes(":")) { const [u, ...p] = line.split(":"); return { u: u.trim(), p: p.join(":").trim() }; }
    if (/^\d+$/.test(line)) { const e = `motta_sec${line}_@gmail.com`; return { u: e, p: e }; }
    return { u: line, p: line };
  });

  log(`Multi-API Turbo Bot started | Students: ${students.length} | Courses: ${courses.join(",")}`);
  log(`AI Config -> Gemini: ${GEMINI_KEYS.length} | Groq: ${GROQ_KEYS.length} | Cerebras: ${CEREBRAS_KEYS.length} | OpenRouter: ${OPENROUTER_KEYS.length} | Ollama: ${USE_OLLAMA ? "ON (" + OLLAMA_MODEL + ")" : "OFF"}`);
  if (GEMINI_KEYS.length + GROQ_KEYS.length + CEREBRAS_KEYS.length + OPENROUTER_KEYS.length > 0 || USE_OLLAMA) {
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
        let lastCert = { found: false, open: false, href: "" };

        for (let pass = 1; pass <= 6; pass++) {
          const scan = await scanCourse(session, cid);
          if (!scan.ok) { stats.certs[cid] = "N/A"; break; }
          lastCert = scan.cert;

          const notes = scan.items.filter(it => !it.done && !it.isQuiz && !it.isCert && (triedNotes.get(it.href) || 0) < 2);
          const quizzes = scan.items.filter(it => !it.done && it.isQuiz && !triedQuizzes.has(it.href));

          log(`  [Course ${cid}] Pass ${pass}: ${notes.length} notes | ${quizzes.length} quizzes | Cert: ${lastCert.found ? (lastCert.open ? "OPEN" : "LOCKED") : "N/A"}`);
          if (notes.length === 0 && quizzes.length === 0) break;

          if (notes.length > 0) {
            notes.forEach(n => triedNotes.set(n.href, (triedNotes.get(n.href) || 0) + 1));
            await runPool(notes, CONCURRENCY, n => completeNote(session, n));
          }
          if (quizzes.length > 0) {
            quizzes.forEach(q => triedQuizzes.add(q.href));
            await runPool(quizzes, QUIZ_CONCURRENCY, async q => {
              log(`  [Course ${cid}] Solving: ${q.name}`);
              await solveQuiz(session, q, cache, stats);
            });
          }
          saveCache(cache);
          saveStatus("running", results);
        }

        if (lastCert.open) {
          stats.certs[cid] = "OPEN";
          await downloadCert(session, lastCert.href, cid);
        } else {
          stats.certs[cid] = lastCert.found ? "LOCKED" : "N/A";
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

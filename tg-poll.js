"use strict";

/**
 * ORVIX Pro — GitHub-Only Telegram Listener (Zero External Server!)
 * Runs on schedule (every 5 min) via .github/workflows/tg-listen.yml
 *
 * Features:
 *  - Reads new messages & button taps from your OLD personal Telegram bot
 *  - Acknowledges Telegram updates cleanly via offset (no git spam!)
 *  - Strict private lock to TELEGRAM_CHAT_ID only
 *  - Smartly batches /do, /run, ዱ, ራን, code:password, or bare student codes
 *  - Dispatches run-bot.yml with tg_msg_id so bot.js edits the Live % card!
 *  - Supports /status, /stop, /retry, /certs <code>, /settings, /start
 *  - Zero npm dependencies (Node.js 20 built-ins only -> finishes in ~5s!)
 */

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TG_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();
const GH_TOKEN = String(process.env.GH_PAT || process.env.GITHUB_TOKEN || "").trim();
const GH_REPO_FULL = String(process.env.GITHUB_REPOSITORY || "bereket1643/ORVIX-AI-DIGITAL-").trim();
const GH_BRANCH = String(process.env.GITHUB_REF_NAME || "main").trim();

const STATE_FILE = path.join(process.cwd(), "tg-state.json");
const STATUS_FILE = path.join(process.cwd(), "status.json");
const LOG_INDEX_FILE = path.join(process.cwd(), "logs", "index.json");
const CERT_DIR = path.join(process.cwd(), "certificates");

const tgEsc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function makeBar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round((p / 100) * width);
  return "🟩".repeat(filled) + "⬜".repeat(Math.max(0, width - filled)) + ` <b>${p}%</b>`;
}

function expandUser(u) {
  const s = String(u || "").trim();
  return /^\d+$/.test(s) ? `motta_sec${s}_@gmail.com` : s;
}

function shortCode(u) {
  const s = String(u || "").trim();
  const m = s.match(/motta_sec(\d+)_/i);
  if (m) return m[1];
  return s.replace(/@.*/, "");
}

function loadState() {
  const def = { courses: "2,3,4", parallel: 3, use_ollama: false, await_mode: "" };
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        courses: String(parsed.courses || "2,3,4"),
        parallel: Math.max(1, Math.min(5, Number(parsed.parallel) || 3)),
        use_ollama: Boolean(parsed.use_ollama),
        await_mode: String(parsed.await_mode || "")
      };
    }
  } catch (_) {}
  return def;
}

function saveStateAndPush(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
  if (process.env.GITHUB_ACTIONS !== "true") return;
  try {
    const execOpts = { stdio: "pipe", timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
    execSync('git config user.name "github-actions[bot]"', execOpts);
    execSync('git config user.email "github-actions[bot]@users.noreply.github.com"', execOpts);
    execSync(`git add "${STATE_FILE}"`, execOpts);
    try { execSync("git diff --cached --quiet", execOpts); return; } catch (_) {}
    execSync('git commit -m "tg: update settings [skip ci]"', execOpts);
    try {
      execSync(`git push origin HEAD:${GH_BRANCH}`, execOpts);
    } catch (_) {
      execSync(`git pull --rebase --autostash origin ${GH_BRANCH}`, execOpts);
      execSync(`git push origin HEAD:${GH_BRANCH}`, execOpts);
    }
  } catch (e) {
    console.warn("State push skipped:", (e.message || "").slice(0, 120));
  }
}

function parseStudentsInput(rawText, defaultCourses = "2,3,4") {
  let courses = defaultCourses;
  let sendPdf = false;
  const out = [];
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    const cm = line.match(/\bc=([0-9,]+)\b/i);
    if (cm) {
      courses = cm[1].split(",").map(x => x.trim()).filter(Boolean).join(",");
      line = (line.slice(0, cm.index) + " " + line.slice(cm.index + cm[0].length)).trim();
      if (!line) continue;
    }
    const pm = line.match(/\bpdf=(1|true|on|yes)\b/i);
    if (pm) {
      sendPdf = true;
      line = (line.slice(0, pm.index) + " " + line.slice(pm.index + pm[0].length)).trim();
      if (!line) continue;
    }
    if (line.includes(":")) {
      const idx = line.indexOf(":");
      const u = expandUser(line.slice(0, idx).trim());
      const p = line.slice(idx + 1).trim() || u;
      if (u) out.push(`${u}:${p}`);
      continue;
    }
    const tokens = line.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean);
    if (!tokens.length) continue;
    // "583 MyPass" (2 tokens where 2nd is not a pure student number and not an email)
    if (tokens.length === 2 && !/^\d{2,6}$/.test(tokens[1]) && !tokens[1].includes("@")) {
      const u = expandUser(tokens[0]);
      out.push(`${u}:${tokens[1]}`);
      continue;
    }
    for (const tok of tokens) {
      if (tok.includes(":")) {
        const idx = tok.indexOf(":");
        const u = expandUser(tok.slice(0, idx));
        const p = tok.slice(idx + 1) || u;
        out.push(`${u}:${p}`);
      } else {
        const e = expandUser(tok);
        out.push(`${e}:${e}`);
      }
    }
  }
  return { students: Array.from(new Set(out)), courses, sendPdf };
}

// ================= TELEGRAM API =================
async function tgCall(method, payload = {}, timeoutMs = 20000) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      body: JSON.stringify(payload)
    });
    return await res.json().catch(() => ({ ok: false }));
  } catch (e) {
    console.warn(`[TG ERR] ${method}:`, e.message);
    return { ok: false, description: e.message };
  }
}

async function sendMsg(text, reply_markup = undefined) {
  const payload = { chat_id: TG_CHAT_ID, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (reply_markup) payload.reply_markup = reply_markup;
  return tgCall("sendMessage", payload);
}

async function editMsg(msgId, text, reply_markup = undefined) {
  const payload = { chat_id: TG_CHAT_ID, message_id: msgId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (reply_markup) payload.reply_markup = reply_markup;
  return tgCall("editMessageText", payload);
}

async function sendLocalFile(endpoint, fieldName, filePath, mimeType, caption) {
  try {
    const buf = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("chat_id", TG_CHAT_ID);
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    form.append(fieldName, new Blob([buf], { type: mimeType }), path.basename(filePath));
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${endpoint}`, {
      method: "POST",
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(45000) } : {}),
      body: form
    });
    return await res.json().catch(() => ({ ok: false }));
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

// ================= GITHUB API =================
async function ghReq(apiPath, method = "GET", body = null) {
  const url = `https://api.github.com${apiPath}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${GH_TOKEN}`,
    "User-Agent": "ORVIX-GitHub-TG-Listener"
  };
  const opts = {
    method,
    headers,
    ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(20000) } : {})
  };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const raw = await res.text().catch(() => "");
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { raw }; }
  return { status: res.status, ok: res.ok, data };
}

async function dispatchBot(studentLines, courses, state, sendPdf = false) {
  const preview = studentLines.slice(0, 8).map(x => shortCode(x.split(":")[0])).join(", ") +
    (studentLines.length > 8 ? ` (+${studentLines.length - 8})` : "");

  const initRes = await sendMsg(
    `🚀 <b>ORVIX Bot — GitHub Actions እየተነሳ ነው...</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `📊 ${makeBar(5)}\n` +
    `👥 ተማሪዎች (${studentLines.length}): <code>${tgEsc(preview)}</code>\n` +
    `📚 Courses: <code>${tgEsc(courses)}</code> | ⚡ ${state.parallel}x | 🦙 ${state.use_ollama ? "ON" : "OFF"}\n` +
    `⏳ <i>ከ20–40 ሰከንድ በኋላ Live % እና ሰርተፍኬቶች እዚሁ ይወጣሉ...</i>`,
    liveKb()
  );
  const msgId = initRes?.result?.message_id ? String(initRes.result.message_id) : "";

  const baseInputs = {
    students: studentLines.join("\n"),
    courses,
    parallel_accounts: String(state.parallel),
    use_ollama: state.use_ollama ? "true" : "false",
    gemini_keys: "",
    groq_keys: "",
    cerebras_keys: "",
    openrouter_keys: ""
  };

  let res = await ghReq(`/repos/${GH_REPO_FULL}/actions/workflows/run-bot.yml/dispatches`, "POST", {
    ref: GH_BRANCH,
    inputs: { ...baseInputs, tg_msg_id: msgId, send_pdf: sendPdf ? "true" : "false" }
  });
  if (res.status === 422 && /tg_msg_id|send_pdf/i.test(JSON.stringify(res.data))) {
    res = await ghReq(`/repos/${GH_REPO_FULL}/actions/workflows/run-bot.yml/dispatches`, "POST", {
      ref: GH_BRANCH,
      inputs: baseInputs
    });
  }

  if (!res.ok) {
    const err = `❌ <b>ማስነሳት አልተቻለም (HTTP ${res.status})</b>\n` +
      `<code>${tgEsc(res.data?.message || JSON.stringify(res.data).slice(0, 160))}</code>\n\n` +
      `💡 <i>GitHub Secrets ላይ <code>GH_PAT</code> (repo + workflow) መኖሩን አረጋግጥ።</i>`;
    if (msgId) await editMsg(Number(msgId), err, menuKb());
    else await sendMsg(err, menuKb());
    return false;
  }
  return true;
}

async function cancelRunningWorkflows() {
  const res = await ghReq(`/repos/${GH_REPO_FULL}/actions/workflows/run-bot.yml/runs?per_page=5`);
  if (!res.ok) return { count: 0, err: `HTTP ${res.status}` };
  let count = 0;
  for (const r of (res.data.workflow_runs || [])) {
    if (["in_progress", "queued", "waiting"].includes(r.status)) {
      const c = await ghReq(`/repos/${GH_REPO_FULL}/actions/runs/${r.id}/cancel`, "POST");
      if (c.status === 200 || c.status === 202) count++;
    }
  }
  return { count, err: "" };
}

async function buildStatusMessage() {
  const gh = await ghReq(`/repos/${GH_REPO_FULL}/actions/workflows/run-bot.yml/runs?per_page=1`);
  const run = gh.ok ? (gh.data.workflow_runs || [])[0] : null;

  const lines = ["📊 <b>ORVIX Live Status</b>", "━━━━━━━━━━━━━━━━━━━━"];
  if (run) {
    const st = run.status === "completed" ? (run.conclusion || "completed") : run.status;
    const ic = ["in_progress", "queued"].includes(run.status) ? "🏃" : (st === "success" ? "✅" : "❌");
    lines.push(`${ic} <b>GH Actions #${run.run_number}:</b> <code>${tgEsc(st)}</code>`);
  }

  let stJson = null;
  try { if (fs.existsSync(STATUS_FILE)) stJson = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); } catch (_) {}

  if (!stJson) {
    lines.push("\n<i>status.json ገና አልተገኘም።</i>");
    return { text: lines.join("\n"), active: Boolean(run && ["in_progress", "queued"].includes(run.status)) };
  }

  const accts = Array.isArray(stJson.accounts) ? stJson.accounts : [];
  const total = accts.length;
  const pct = stJson.state === "completed" ? 100 : (total ? Math.round(accts.reduce((s, a) => s + (["success", "warning", "error"].includes(a.status) ? 100 : Number(a.progress || 0)), 0) / total) : 0);
  const doneOk = accts.filter(a => a.status === "success").length;
  const doneBad = accts.filter(a => a.status === "warning" || a.status === "error").length;
  const running = accts.filter(a => a.status === "running");

  lines.push(`📈 ${makeBar(pct)}`);
  lines.push(`👥 ጠቅላላ: <b>${total}</b> | ✅ <b>${doneOk}</b> | ⚠️/❌ <b>${doneBad}</b> | 🏃 <b>${running.length}</b>`);

  if (running.length) {
    lines.push("\n<b>🏃 አሁን እየሠሩ ያሉ፦</b>");
    for (const a of running.slice(0, 6)) {
      lines.push(`• <code>${tgEsc(shortCode(a.user))}</code> — <b>${Math.round(Number(a.progress) || 5)}%</b>\n   └ <i>${tgEsc(a.phase || "Working...")}</i>`);
    }
  }
  const fin = accts.filter(a => ["success", "warning", "error"].includes(a.status));
  if (fin.length) {
    lines.push(`\n<b>📋 ውጤቶች (${fin.length}/${total})፦</b>`);
    for (const a of fin.slice(-8)) {
      const ic = a.status === "success" ? "✅" : (a.status === "warning" ? "⚠️" : "❌");
      const cb = Object.entries(a.certs || {}).map(([c, v]) => `C${c}:${v}`).join(" ");
      lines.push(`${ic} <code>${tgEsc(shortCode(a.user))}</code>${cb ? ` (${tgEsc(cb)})` : ""}`);
    }
  }
  const active = stJson.state === "running" || Boolean(run && ["in_progress", "queued"].includes(run.status));
  return { text: lines.join("\n").slice(0, 3950), active };
}

function findFailedAccounts() {
  try {
    if (!fs.existsSync(LOG_INDEX_FILE)) return { students: [], courses: "2,3,4" };
    const idx = JSON.parse(fs.readFileSync(LOG_INDEX_FILE, "utf8"));
    const users = [];
    const badC = new Set();
    for (const a of (idx.accounts || [])) {
      const cBad = Object.entries(a.certs || {}).filter(([, v]) => v === "LOCKED" || v === "ERROR").map(([k]) => String(k));
      if (a.status === "error" || a.status === "warning" || a.error || cBad.length) {
        if (a.user) {
          users.push(`${a.user}:${a.user}`);
          cBad.forEach(c => badC.add(c));
        }
      }
    }
    const courses = badC.size ? Array.from(badC).sort((a, b) => Number(a) - Number(b)).join(",") : "2,3,4";
    return { students: Array.from(new Set(users)), courses };
  } catch (_) {
    return { students: [], courses: "2,3,4" };
  }
}

function courseOrderNum(fn) {
  const m = String(fn || "").match(/course(\d+)/i);
  return m ? Number(m[1]) : 99;
}

async function sendLocalCerts(rawInput, mode = "img") {
  const codes = Array.from(new Set(
    String(rawInput || "")
      .split(/[\s,;]+/)
      .map(s => shortCode(s).toLowerCase().replace(/^_+|_+$/g, ""))
      .filter(Boolean)
  ));
  if (!codes.length || !fs.existsSync(CERT_DIR)) {
    await sendMsg(`🔍 ለ <code>${tgEsc(rawInput)}</code> የተቀመጠ ${mode === "pdf" ? "PDF" : "ምስል"} አልተገኘም።`);
    return;
  }

  const allFiles = fs.readdirSync(CERT_DIR);
  const extRe = mode === "pdf" ? /\.pdf$/i : /\.(png|jpg|jpeg)$/i;

  for (const code of codes) {
    const safeEsc = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const files = allFiles.filter(fn => {
      const low = fn.toLowerCase();
      return extRe.test(fn) && (low.includes(`motta_sec${code}_`) || new RegExp(`(^|[^0-9])${safeEsc}([^0-9]|$)`).test(low));
    });
    if (!files.length) {
      await sendMsg(`🔍 ለኮድ <code>${tgEsc(code)}</code> የተቀመጠ ${mode === "pdf" ? "PDF ሰርተፍኬት" : "ምስል (PNG)"} አልተገኘም።`);
      continue;
    }
    // Sort strictly Course 1 -> Course 2 -> Course 3 per student!
    files.sort((a, b) => courseOrderNum(a) - courseOrderNum(b) || a.localeCompare(b));
    for (const fn of files) {
      const fp = path.join(CERT_DIR, fn);
      if (mode === "pdf") {
        await sendLocalFile("sendDocument", "document", fp, "application/pdf", `📄 <code>${tgEsc(fn)}</code>`);
      } else {
        await sendLocalFile("sendPhoto", "photo", fp, "image/png", `🖼 <code>${tgEsc(fn)}</code>`);
      }
    }
  }
}

// ================= KEYBOARDS =================
function menuKb() {
  return {
    inline_keyboard: [
      [{ text: "📊 Live Status", callback_data: "ctl_status" }, { text: "🔄 Retry Failed", callback_data: "ctl_retry" }],
      [{ text: "⚙️ Settings", callback_data: "ctl_settings" }, { text: "⛔ Stop Bot", callback_data: "ctl_stop" }]
    ]
  };
}
function liveKb() {
  return {
    inline_keyboard: [[
      { text: "🔄 አድስ (Refresh)", callback_data: "ctl_status" },
      { text: "⛔ አቁም (Stop)", callback_data: "ctl_stop" }
    ]]
  };
}
function settingsKb(s) {
  const cs = new Set(s.courses.split(","));
  return {
    inline_keyboard: [
      [
        { text: `${cs.has("2") ? "✅" : "⬜"} C1 (2)`, callback_data: "set_c:2" },
        { text: `${cs.has("3") ? "✅" : "⬜"} C2 (3)`, callback_data: "set_c:3" },
        { text: `${cs.has("4") ? "✅" : "⬜"} C3 (4)`, callback_data: "set_c:4" }
      ],
      [1, 2, 3, 4, 5].map(p => ({ text: `${s.parallel === p ? "🟢" : "⚪"} ${p}x`, callback_data: `set_p:${p}` })),
      [
        { text: `🦙 Ollama: ${s.use_ollama ? "ON ✅" : "OFF ⬜"}`, callback_data: "set_ol" },
        { text: "🏠 Menu", callback_data: "ctl_menu" }
      ]
    ]
  };
}

function dashboardText(s) {
  return (
    `⚡ <b>ORVIX Pro — GitHub-Only Bot Controller</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `📦 Repo: <code>${tgEsc(GH_REPO_FULL)}</code>\n` +
    `📚 Courses: <code>${tgEsc(s.courses)}</code> | ⚡ Parallel: <b>${s.parallel}x</b> | 🦙 Ollama: <b>${s.use_ollama ? "ON" : "OFF"}</b>\n\n` +
    `💡 <b>ትዕዛዞች (GitHub Actions በየ ~5 ደቂቃ ይፈትሻል)፦</b>\n` +
    `• <code>/do 583</code> ወይም <code>/run 583</code> (ወይም ቁጥሩን ብቻ ላክ)\n` +
    `• <code>/do 583:mypass</code> (ኮድ + ፓስወርድ)\n` +
    `• <code>/run 583 624 1051</code> (ብዙ ተማሪዎች)\n` +
    `• <code>/run c=2 583</code> (1 ኮርስ ብቻ)\n` +
    `• <code>/pdf 583</code> (PDF ሲያስፈልግህ ብቻ) | <code>/certs 583</code> (PNG ብቻ)\n` +
    `• <code>/status</code> | <code>/stop</code> | <code>/retry</code> | <code>/settings</code>`
  );
}

// ================= MAIN POLLING CYCLE (SINGLE PASS) =================
async function main() {
  if (!TG_TOKEN || !TG_CHAT_ID) {
    console.log("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured — exiting cleanly.");
    return;
  }

  // Clear webhook if any was left over so getUpdates works
  await tgCall("deleteWebhook", { drop_pending_updates: false });

  const updRes = await tgCall("getUpdates", {
    timeout: 0,
    limit: 50,
    allowed_updates: ["message", "callback_query"]
  });

  if (!updRes.ok) {
    console.log("getUpdates failed:", updRes.description || updRes.error_code);
    return;
  }

  const updates = Array.isArray(updRes.result) ? updRes.result : [];
  if (updates.length === 0) {
    console.log("No new Telegram commands.");
    return;
  }

  // Immediately acknowledge all updates on Telegram so they NEVER run twice!
  const lastId = updates[updates.length - 1].update_id;
  await tgCall("getUpdates", { offset: lastId + 1, timeout: 0, limit: 1 });
  console.log(`Received ${updates.length} update(s); confirmed offset=${lastId + 1}`);

  const state = loadState();
  let stateDirty = false;
  const queuedStudents = [];
  let batchCourses = state.courses;
  let batchSendPdf = false;

  for (const upd of updates) {
    // Handle Callback Query (Buttons)
    if (upd.callback_query) {
      const cb = upd.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
      if (chatId !== TG_CHAT_ID) continue; // Strict Admin Lock!
      const data = String(cb.data || "");
      const msgId = cb.message?.message_id;
      await tgCall("answerCallbackQuery", { callback_query_id: cb.id });

      if (data === "ctl_menu") {
        await sendMsg(dashboardText(state), menuKb());
      } else if (data === "ctl_prompt_run") {
        await sendMsg("🚀 የተማሪ ኮድ ወይም <code>ኮድ:ፓስወርድ</code> ላክ (ምሳሌ <code>/do 583</code> ወይም <code>583:mypass</code>)፦");
      } else if (data === "ctl_status") {
        const st = await buildStatusMessage();
        await sendMsg(st.text, st.active ? liveKb() : menuKb());
      } else if (data === "ctl_stop") {
        const { count, err } = await cancelRunningWorkflows();
        await sendMsg(count ? `⛔ <b>${count}</b> Run ቆሟል!` : `ℹ️ ምንም እየሮጠ ያለ Run የለም${err ? ` (${tgEsc(err)})` : ""}።`, menuKb());
      } else if (data === "ctl_retry") {
        const f = findFailedAccounts();
        if (!f.students.length) await sendMsg("✅ የወደቀ ወይም Locked የሆነ አካውንት የለም!", menuKb());
        else {
          queuedStudents.push(...f.students);
          batchCourses = f.courses;
        }
      } else if (data === "ctl_settings") {
        await sendMsg("⚙️ <b>Settings — Courses / Parallel / Ollama</b>", settingsKb(state));
      } else if (data.startsWith("set_c:")) {
        const cid = data.split(":")[1];
        const cur = state.courses.split(",").filter(Boolean);
        if (cur.includes(cid) && cur.length > 1) cur.splice(cur.indexOf(cid), 1);
        else if (!cur.includes(cid)) cur.push(cid);
        cur.sort((a, b) => Number(a) - Number(b));
        state.courses = cur.join(",");
        batchCourses = state.courses;
        stateDirty = true;
        if (msgId) await editMsg(msgId, "⚙️ <b>Settings — Courses / Parallel / Ollama</b>", settingsKb(state));
      } else if (data.startsWith("set_p:")) {
        state.parallel = Math.max(1, Math.min(5, Number(data.split(":")[1]) || 3));
        stateDirty = true;
        if (msgId) await editMsg(msgId, "⚙️ <b>Settings — Courses / Parallel / Ollama</b>", settingsKb(state));
      } else if (data === "set_ol") {
        state.use_ollama = !state.use_ollama;
        stateDirty = true;
        if (msgId) await editMsg(msgId, "⚙️ <b>Settings — Courses / Parallel / Ollama</b>", settingsKb(state));
      } else if (data.startsWith("ctl_pdf:")) {
        const codeArg = data.slice(8).trim();
        if (codeArg) await sendLocalCerts(codeArg, "pdf");
      }
      continue;
    }

    // Handle Text Message
    if (upd.message && upd.message.text) {
      const msg = upd.message;
      const chatId = String(msg.chat?.id || "");
      if (chatId !== TG_CHAT_ID) continue; // Strict Admin Lock!
      const text = String(msg.text || "").trim();
      const low = text.toLowerCase();

      if (low.startsWith("/start") || low.startsWith("/menu") || low.startsWith("/help")) {
        await sendMsg(dashboardText(state), menuKb());
      } else if (low.startsWith("/status")) {
        const st = await buildStatusMessage();
        await sendMsg(st.text, st.active ? liveKb() : menuKb());
      } else if (low.startsWith("/stop")) {
        const { count, err } = await cancelRunningWorkflows();
        await sendMsg(count ? `⛔ <b>${count}</b> Run ቆሟል!` : `ℹ️ ምንም እየሮጠ ያለ Run የለም${err ? ` (${tgEsc(err)})` : ""}።`, menuKb());
      } else if (low.startsWith("/settings")) {
        await sendMsg("⚙️ <b>Settings — Courses / Parallel / Ollama</b>", settingsKb(state));
      } else if (low.startsWith("/retry")) {
        const f = findFailedAccounts();
        if (!f.students.length) await sendMsg("✅ የወደቀ ወይም Locked የሆነ አካውንት የለም!", menuKb());
        else {
          queuedStudents.push(...f.students);
          batchCourses = f.courses;
        }
      } else if (low.startsWith("/pdf") || /^pdf\s+/i.test(text)) {
        const arg = text.replace(/^\/?pdf(?:@\S+)?/i, "").trim();
        if (!arg) await sendMsg("📄 PDF የምትፈልገውን ኮድ ጻፍ (ለምሳሌ <code>/pdf 583</code> ወይም <code>/pdf 583 624</code>)");
        else await sendLocalCerts(arg, "pdf");
      } else if (low.startsWith("/certs") || low.startsWith("/img")) {
        const arg = text.replace(/^\/(?:certs|img)(?:@\S+)?/i, "").trim();
        if (!arg) await sendMsg("🖼 ኮድ ጻፍ (ለምሳሌ <code>/certs 583</code>)");
        else await sendLocalCerts(arg, "img");
      } else if (/^\/(?:run|do)(?:@\S+)?$/i.test(text)) {
        await sendMsg("🚀 ኮድ ጨምርበት (ለምሳሌ <code>/do 583</code> ወይም <code>/do 583 624</code>)");
      } else {
        // Check /run, /do, ዱ, ራን, OR bare student codes / code:password!
        const mCmd = text.match(/^(?:\/(?:run|do)(?:@\S+)?|(?:run|do|ዱ|ራን))\s+([\s\S]+)$/i);
        const rawPayload = mCmd ? mCmd[1] : (!text.startsWith("/") ? text : "");
        if (rawPayload) {
          const parsed = parseStudentsInput(rawPayload, batchCourses);
          if (parsed.students.length) {
            queuedStudents.push(...parsed.students);
            batchCourses = parsed.courses;
            if (parsed.sendPdf) batchSendPdf = true;
          }
        }
      }
    }
  }

  if (stateDirty) {
    saveStateAndPush(state);
  }

  // Batch all queued student codes into ONE clean run-bot.yml dispatch!
  const uniqueStudents = Array.from(new Set(queuedStudents));
  if (uniqueStudents.length > 0) {
    console.log(`Dispatching ${uniqueStudents.length} student(s) | courses=${batchCourses}`);
    await dispatchBot(uniqueStudents, batchCourses, state, batchSendPdf);
  }
}

main().catch(e => {
  console.error("tg-poll error:", e);
  process.exit(1);
});

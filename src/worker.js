/**
 * Free uptime monitoring + public status page on Cloudflare Workers and D1.
 * Guide: https://sysopstechnix.com/free-uptime-monitoring-cloudflare-workers/
 *
 * - A Cron Trigger runs this Worker every minute and checks each monitor over HTTPS
 *   (status code, optional page content, timeout, response time).
 * - Results are stored in a D1 database (one row per monitor per UTC day).
 * - Incidents open and resolve automatically; you can also post maintenance notices.
 * - The same Worker serves the status page at your custom domain.
 *
 * Bindings: DB (D1 database).
 * Optional secrets: ADMIN_TOKEN (admin API), WEBHOOK_URL (Slack/Discord alerts),
 *                   CHECK_TOKEN (sent as X-Status-Check so a WAF rule can let checks through).
 */

// ─── 1. Configuration ─────────────────────────────────────────────────────
const CONFIG = {
  siteName: "Example",                       // shown in the banner: "Example: All systems operational"
  siteUrl: "https://example.com",
  footerLinks: [
    { label: "Home", href: "https://example.com/" },
    { label: "Privacy policy", href: "https://example.com/privacy-policy/" },
  ],

  failThreshold: 3,        // consecutive failed checks before an outage incident opens
  recoveryThreshold: 2,    // consecutive good checks before the incident resolves
  slowThresholdMs: 4000,   // a 200 response slower than this counts as "slow"
  slowConsecutive: 5,      // consecutive slow checks before a degraded incident opens
  timeoutMs: 10000,        // no response within this time = down
  historyDays: 90,         // days shown in the bar chart and incident list

  // What to monitor. Don't rename an id once it's live (its history is stored under it).
  monitors: [
    {
      id: "website",
      name: "example.com",
      description: "Main website",
      url: "https://example.com/",
      expectStatus: [200],
      bodyIncludes: "</html>",   // text that must be on a working page, e.g. your footer copyright
    },
    // { id: "api", name: "API", description: "Public REST API", url: "https://api.example.com/health", expectStatus: [200] },
  ],
};

const DAY_MS = 86400000;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// ─── 2. Database schema (created automatically on first run) ─────────────
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS daily_stats (service_id TEXT NOT NULL, day TEXT NOT NULL, checks INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, slow INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (service_id, day))`,
  `CREATE TABLE IF NOT EXISTS state (service_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'up', fail_count INTEGER NOT NULL DEFAULT 0, slow_count INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0, incident_id TEXT, incident_impact TEXT, last_ms INTEGER, last_error TEXT, last_checked INTEGER)`,
  `CREATE TABLE IF NOT EXISTS incidents (id TEXT PRIMARY KEY, title TEXT NOT NULL, impact TEXT NOT NULL, status TEXT NOT NULL, service_ids TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'auto', started_at INTEGER NOT NULL, resolved_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_incidents_started ON incidents(started_at)`,
  `CREATE TABLE IF NOT EXISTS incident_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_updates_incident ON incident_updates(incident_id)`,
  `CREATE TABLE IF NOT EXISTS check_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL, error TEXT, ms INTEGER)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  schemaReady = true;
}

// ─── 3. The checks ────────────────────────────────────────────────────────
async function checkMonitor(m, env) {
  const timeoutMs = m.timeoutMs ?? CONFIG.timeoutMs;
  const slowMs = m.slowThresholdMs ?? CONFIG.slowThresholdMs;
  const url = new URL(m.url);
  url.searchParams.set("_sc", Date.now().toString(36)); // bypass page caches so the origin is really tested
  const headers = { "User-Agent": "UptimeMonitor/1.0 (+Cloudflare Workers)", "Cache-Control": "no-cache" };
  if (env.CHECK_TOKEN) headers["X-Status-Check"] = env.CHECK_TOKEN;

  const start = Date.now();
  try {
    const res = await fetch(url.toString(), {
      method: m.method || "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - start;
    let error = null;
    if (!(m.expectStatus || [200]).includes(res.status)) error = `HTTP ${res.status}`;
    else if (m.bodyIncludes) {
      const body = await res.text();
      if (!body.includes(m.bodyIncludes)) error = "Expected content missing";
    } else {
      await res.body?.cancel();
    }
    if (error) return { id: m.id, outcome: "down", ms, error };
    return { id: m.id, outcome: ms > slowMs ? "slow" : "up", ms, error: null };
  } catch (e) {
    const ms = Date.now() - start;
    const error = e?.name === "TimeoutError" ? `Timed out after ${timeoutMs} ms` : String(e?.message || e);
    return { id: m.id, outcome: "down", ms, error };
  }
}

async function notify(env, text) {
  if (!env.WEBHOOK_URL) return;
  try {
    await fetch(env.WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text }), // Slack uses "text", Discord uses "content"
    });
  } catch (_) {}
}

async function runChecks(env, ctx) {
  const now = Date.now();
  const day = utcDay(now);
  const results = await Promise.all(CONFIG.monitors.map((m) => checkMonitor(m, env)));
  const { results: rows } = await env.DB.prepare("SELECT * FROM state").all();
  const states = Object.fromEntries(rows.map((r) => [r.service_id, r]));
  const byId = Object.fromEntries(CONFIG.monitors.map((m) => [m.id, m]));
  const stmts = [];
  const messages = [];
  const insertUpdate = (id, status, message) =>
    env.DB.prepare("INSERT INTO incident_updates (incident_id, status, message, created_at) VALUES (?, ?, ?, ?)").bind(id, status, message, now);

  for (const r of results) {
    const m = byId[r.id];
    const st = states[r.id] || { fail_count: 0, slow_count: 0, ok_count: 0, incident_id: null, incident_impact: null };
    let { fail_count, slow_count, ok_count, incident_id, incident_impact } = st;

    // Daily totals: one row per monitor per day
    stmts.push(
      env.DB.prepare(
        `INSERT INTO daily_stats (service_id, day, checks, failures, slow, total_ms) VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(service_id, day) DO UPDATE SET checks = checks + 1, failures = failures + excluded.failures,
         slow = slow + excluded.slow, total_ms = total_ms + excluded.total_ms`
      ).bind(r.id, day, r.outcome === "down" ? 1 : 0, r.outcome === "slow" ? 1 : 0, r.ms)
    );

    // Log every failed or slow check (kept 90 days) for troubleshooting
    if (r.outcome !== "up")
      stmts.push(env.DB.prepare("INSERT INTO check_failures (service_id, at, outcome, error, ms) VALUES (?, ?, ?, ?, ?)")
        .bind(r.id, now, r.outcome, r.error || `Slow response (${r.ms} ms)`, r.ms));

    const openIncident = (impact, title, message) => {
      incident_id = crypto.randomUUID();
      incident_impact = impact;
      stmts.push(
        env.DB.prepare("INSERT INTO incidents (id, title, impact, status, service_ids, source, started_at) VALUES (?, ?, ?, 'investigating', ?, 'auto', ?)")
          .bind(incident_id, title, impact, JSON.stringify([r.id]), now),
        insertUpdate(incident_id, "investigating", message)
      );
      messages.push(`🔴 ${title}: ${message}`);
    };

    if (r.outcome === "down") {
      fail_count++; slow_count = 0; ok_count = 0;
      if (fail_count >= CONFIG.failThreshold) {
        if (!incident_id) {
          openIncident("outage", `${m.name} is unavailable`,
            `Our monitoring detected that ${m.name} is not responding (${r.error}). We are investigating.`);
        } else if (incident_impact === "degraded") {
          incident_impact = "outage";
          stmts.push(
            env.DB.prepare("UPDATE incidents SET impact = 'outage', title = ? WHERE id = ?").bind(`${m.name} is unavailable`, incident_id),
            insertUpdate(incident_id, "investigating", `${m.name} is now not responding (${r.error}).`)
          );
          messages.push(`🔴 ${m.name} escalated to outage (${r.error})`);
        }
      }
    } else if (r.outcome === "slow") {
      slow_count++; fail_count = 0; ok_count = 0;
      if (slow_count >= CONFIG.slowConsecutive && !incident_id) {
        openIncident("degraded", `Degraded performance on ${m.name}`,
          `${m.name} is responding slowly (${r.ms} ms). We are investigating.`);
      }
    } else {
      ok_count++; fail_count = 0; slow_count = 0;
      if (incident_id && ok_count >= CONFIG.recoveryThreshold) {
        stmts.push(
          env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?").bind(now, incident_id),
          insertUpdate(incident_id, "resolved", `${m.name} has recovered and is operating normally. This incident has been resolved.`)
        );
        messages.push(`🟢 ${m.name} recovered`);
        incident_id = null; incident_impact = null;
      }
    }

    stmts.push(
      env.DB.prepare(
        `INSERT INTO state (service_id, status, fail_count, slow_count, ok_count, incident_id, incident_impact, last_ms, last_error, last_checked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(service_id) DO UPDATE SET status = excluded.status, fail_count = excluded.fail_count,
         slow_count = excluded.slow_count, ok_count = excluded.ok_count, incident_id = excluded.incident_id,
         incident_impact = excluded.incident_impact, last_ms = excluded.last_ms, last_error = excluded.last_error,
         last_checked = excluded.last_checked`
      ).bind(r.id, r.outcome, fail_count, slow_count, ok_count, incident_id, incident_impact, r.ms, r.error, now)
    );
  }

  stmts.push(env.DB.prepare("INSERT INTO meta (key, value) VALUES ('last_checked', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(now)));

  // Once a day: trim old data
  const d = new Date(now);
  if (d.getUTCHours() === 3 && d.getUTCMinutes() === 0) {
    stmts.push(env.DB.prepare("DELETE FROM check_failures WHERE at < ?").bind(now - 90 * DAY_MS));
    stmts.push(env.DB.prepare("DELETE FROM daily_stats WHERE day < ?").bind(utcDay(now - 400 * DAY_MS)));
  }

  await env.DB.batch(stmts);
  // Rebuild the cached page data when something changed, and every 5 minutes
  if (messages.length || d.getUTCMinutes() % 5 === 0) await refreshSnapshot(env);
  if (messages.length) ctx.waitUntil(notify(env, `[${CONFIG.siteName} status] ` + messages.join("\n")));
  return results;
}

// ─── 4. Status data (uptime %, daily bars, incidents) ────────────────────
const RANK = { nodata: 0, operational: 1, maintenance: 2, degraded: 3, outage: 4 };
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);

async function loadIncidents(env, since, limit = 200) {
  const { results: incidents } = await env.DB.prepare(
    "SELECT * FROM incidents WHERE started_at >= ? OR resolved_at IS NULL ORDER BY started_at DESC LIMIT ?"
  ).bind(since, limit).all();
  if (!incidents.length) return [];
  const ids = incidents.map((i) => i.id);
  const { results: updates } = await env.DB.prepare(
    `SELECT * FROM incident_updates WHERE incident_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at DESC`
  ).bind(...ids).all();
  const names = Object.fromEntries(CONFIG.monitors.map((m) => [m.id, m.name]));
  return incidents.map((i) => {
    const sids = JSON.parse(i.service_ids || "[]");
    return {
      id: i.id, title: i.title, impact: i.impact, status: i.status,
      startedAt: i.started_at, resolvedAt: i.resolved_at, serviceIds: sids,
      services: sids.length ? sids.map((s) => names[s] || s) : ["All services"],
      updates: updates.filter((u) => u.incident_id === i.id).map((u) => ({ status: u.status, message: u.message, at: u.created_at })),
    };
  });
}

async function buildStatus(env) {
  const now = Date.now();
  const [statsRes, incidents] = await Promise.all([
    env.DB.prepare("SELECT service_id, day, checks, failures FROM daily_stats WHERE day >= ?").bind(utcDay(now - 364 * DAY_MS)).all(),
    loadIncidents(env, now - CONFIG.historyDays * DAY_MS),
  ]);
  const stats = {};
  for (const r of statsRes.results) (stats[r.service_id] ||= {})[r.day] = r;
  const active = incidents.filter((i) => i.status !== "resolved" && i.startedAt <= now);
  const affects = (inc, id) => !inc.serviceIds.length || inc.serviceIds.includes(id);

  const uptime = (id, days) => {
    let c = 0, f = 0;
    for (let k = 0; k < days; k++) {
      const s = stats[id]?.[utcDay(now - k * DAY_MS)];
      if (s) { c += s.checks; f += s.failures; }
    }
    return c ? ((c - f) / c) * 100 : null;
  };

  // One bar per UTC day, coloured by the worst incident that touched it
  const days = [];
  for (let k = CONFIG.historyDays - 1; k >= 0; k--) {
    const date = utcDay(now - k * DAY_MS);
    const start = Date.parse(date + "T00:00:00Z"), end = start + DAY_MS;
    let status = CONFIG.monitors.some((m) => stats[m.id]?.[date]?.checks) ? "operational" : "nodata";
    const dayInc = incidents.filter((i) => i.startedAt < end && (i.resolvedAt ?? now) >= start && i.startedAt <= now);
    for (const i of dayInc) status = worst(status, i.impact);
    days.push({ date, status, incidents: dayInc.map((i) => ({ title: i.title, impact: i.impact })) });
  }

  const monitors = CONFIG.monitors.map((m) => {
    let status = "operational";
    for (const i of active) if (affects(i, m.id)) status = worst(status, i.impact);
    return {
      id: m.id, name: m.name, description: m.description || "", status,
      uptime: { d7: uptime(m.id, 7), d30: uptime(m.id, 30), d90: uptime(m.id, 90), d365: uptime(m.id, 365) },
    };
  });

  const down = monitors.filter((m) => m.status === "outage").length;
  let overall = { status: "operational", label: "All systems operational" };
  if (down && down === monitors.length) overall = { status: "outage", label: "Major outage" };
  else if (down) overall = { status: "outage", label: "Partial outage" };
  else if (monitors.some((m) => m.status === "degraded")) overall = { status: "degraded", label: "Degraded performance" };
  else if (monitors.some((m) => m.status === "maintenance")) overall = { status: "maintenance", label: "Under maintenance" };

  return {
    site: { name: CONFIG.siteName, url: CONFIG.siteUrl, footerLinks: CONFIG.footerLinks },
    generatedAt: now, overall, days, monitors, incidents,
    upcoming: incidents.filter((i) => i.status !== "resolved" && i.startedAt > now),
  };
}

// The page reads one saved snapshot row instead of a year of stats (keeps D1 reads tiny)
async function refreshSnapshot(env) {
  const data = await buildStatus(env);
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('snapshot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(data)).run();
  return data;
}

async function getStatus(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN ('snapshot', 'last_checked')").all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const data = m.snapshot ? JSON.parse(m.snapshot) : await refreshSnapshot(env);
  if (m.last_checked) data.lastChecked = Number(m.last_checked);
  return data;
}

// ─── 5. The status page (HTML + CSS + a little JavaScript) ───────────────
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function renderPage(data, history) {
  const boot = JSON.stringify({ data, history }).replace(/</g, "\\u003c");
  const name = esc(data.site.name);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} Status</title>
<meta name="description" content="Live uptime and incident history for ${name}.">
<style>
:root{--bg:#f5f6f8;--card:#fff;--border:#dde1e6;--text:#16191d;--muted:#5b6370;--faint:#8a929e;--rule:#d9dde3;
--ok:#4f9a55;--ok-text:#22703a;--ok-bg:#eaf5ec;--ok-border:#58a065;--deg:#c3842e;--deg-text:#9a5a0c;--deg-bg:#fbf2e4;--deg-border:#d39a4a;
--out:#cf3f2c;--out-text:#b02d1c;--out-bg:#fbeceb;--out-border:#dd6b5c;--mnt:#4a7fd1;--mnt-text:#2d5fae;--mnt-bg:#eaf1fb;--mnt-border:#6f98da;--nodata:#c9ced6}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#191d22;--border:#2b3138;--text:#e9ecef;--muted:#a3abb6;--faint:#7d8590;--rule:#2b3138;
--ok-text:#7fcf8a;--ok-bg:#16261a;--ok-border:#3c7a47;--deg-text:#e8b06a;--deg-bg:#2a2112;--deg-border:#8a6125;
--out-text:#f08b7d;--out-bg:#2c1714;--out-border:#8f3a2e;--mnt-text:#8db3f0;--mnt-bg:#14203a;--mnt-border:#38609f;--nodata:#3a414a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
a{color:inherit}
.wrap{max-width:1000px;margin:0 auto;padding:28px 16px 40px}
.banner{border:1.5px solid var(--ok-border);background:var(--ok-bg);border-radius:20px;padding:24px 28px 22px}
.banner .row{display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:14px}
.banner .ico{width:34px;height:34px;color:var(--ok-text)}
.banner h1{margin:0;font-size:26px;line-height:1.2;font-weight:800;color:var(--ok-text)}
.banner h1 .lbl{margin-left:.35em}
.banner .checked{margin:6px 0 0;color:var(--muted);font-size:14px}
.banner.degraded{border-color:var(--deg-border);background:var(--deg-bg)}.banner.degraded .ico,.banner.degraded h1{color:var(--deg-text)}
.banner.outage{border-color:var(--out-border);background:var(--out-bg)}.banner.outage .ico,.banner.outage h1{color:var(--out-text)}
.banner.maintenance{border-color:var(--mnt-border);background:var(--mnt-bg)}.banner.maintenance .ico,.banner.maintenance h1{color:var(--mnt-text)}
.card{background:var(--card);border:1px solid var(--border);border-radius:20px;padding:44px 24px 26px;margin-top:24px}
.bars{display:flex;gap:2px;height:22px}
.bar{flex:1 1 0;min-width:2px;border-radius:2px;background:var(--ok);cursor:pointer;border:0;padding:0}
.bar:hover,.bar:focus-visible,.bar.sel{opacity:.7;outline:none}
.bar.degraded{background:var(--deg)}.bar.outage{background:var(--out)}.bar.maintenance{background:var(--mnt)}
.bar.nodata{background:repeating-linear-gradient(135deg,var(--nodata) 0 2px,transparent 2px 4px)}
.caption{display:flex;justify-content:space-between;gap:12px;margin-top:8px;font-size:13px;color:var(--muted)}
.caption .d{margin-right:10px}
.note{text-align:center;color:var(--muted);font-size:13px;margin:18px 0 8px}
.legend{display:flex;flex-wrap:wrap;justify-content:center;gap:6px 22px;font-size:13px;color:var(--muted)}
.legend span{display:inline-flex;align-items:center;gap:7px}
.sw{width:9px;height:15px;border-radius:2px;display:inline-block;background:var(--ok)}
.sw.out{background:var(--out)}.sw.deg{background:var(--deg)}.sw.mnt{background:var(--mnt)}
.sw.nd{background:repeating-linear-gradient(135deg,var(--faint) 0 2px,transparent 2px 4px)}
h2{font-size:24px;margin:44px 0 6px}
.sub{color:var(--muted);font-size:12.5px;margin:0 0 14px}
.grid{display:grid;grid-template-columns:minmax(0,1fr) 76px 76px 76px 76px 170px;align-items:center}
.thead{color:var(--muted);font-size:14px;padding:10px 0;border-bottom:1px solid var(--rule)}
.thead div,.num{text-align:center}
.mon{padding:16px 0 6px}
.mon .n b{font-size:17px;display:block}.mon .n small{color:var(--muted);font-size:12.5px}
.mon .num{font-weight:700;font-size:16px}
.st{display:inline-flex;align-items:center;gap:8px;font-weight:600;padding-left:20px}
.st svg{width:22px;height:22px;flex:none}
.c-operational{color:var(--ok-text)}.c-degraded{color:var(--deg-text)}.c-outage{color:var(--out-text)}.c-maintenance{color:var(--mnt-text)}
.lead{color:var(--muted);margin:0 0 18px}.empty{color:var(--muted)}
.inc{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:16px 18px;margin:0 0 12px}
.inc h3{margin:0;font-size:16px;display:flex;align-items:flex-start;gap:8px}
.dot{width:10px;height:10px;border-radius:50%;flex:none;margin-top:5px;background:var(--out)}
.dot.degraded{background:var(--deg)}.dot.maintenance{background:var(--mnt)}
.meta{color:var(--muted);font-size:13px;margin:4px 0 8px 18px}
.upd{margin:0 0 0 18px;padding:0;list-style:none}
.upd li{padding:6px 0;border-top:1px solid var(--rule);font-size:14px}.upd li:first-child{border-top:0}
.upd b{text-transform:capitalize}.upd time{display:block;color:var(--faint);font-size:12.5px}
.pill{font-size:11.5px;font-weight:600;padding:1px 8px;border-radius:99px;background:var(--rule);color:var(--muted);margin-left:auto;white-space:nowrap;text-transform:capitalize}
.pill.outage{background:var(--out-bg);color:var(--out-text)}.pill.degraded{background:var(--deg-bg);color:var(--deg-text)}.pill.maintenance{background:var(--mnt-bg);color:var(--mnt-text)}
footer{margin-top:64px;text-align:center;font-size:13px;color:var(--muted)}
footer nav{display:flex;flex-wrap:wrap;justify-content:center;gap:6px 26px;margin-bottom:14px}
footer p{margin:4px 0}
@media (max-width:720px){.grid{grid-template-columns:minmax(0,1fr) 68px 68px 36px}.c7,.c12,.st span{display:none}
.st{padding-left:8px}.mon .num{font-size:13.5px}.banner{padding:20px}.banner h1{font-size:21px}.card{padding:30px 16px 20px}}
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script id="boot" type="application/json">${boot}</script>
<script>
(function(){
  var BOOT = JSON.parse(document.getElementById("boot").textContent);
  var data = BOOT.data, history = BOOT.history, selected = null;
  var esc = function(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); };
  var LABEL = {operational:"Operational", degraded:"Degraded performance", outage:"Service outage", maintenance:"Maintenance"};
  var SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/>';
  var ICON = {operational: SVG + '<path d="M8 12.3l2.7 2.7L16.2 9.5"/></svg>', degraded: SVG + '<path d="M12 7v6M12 16.5v.1"/></svg>',
    outage: SVG + '<path d="M9 9l6 6M15 9l-6 6"/></svg>', maintenance: SVG + '<path d="M12 7v5l3 2"/></svg>'};
  var pct = function(v){ return v == null ? "-" : (v >= 100 ? "100%" : (Math.floor(v * 100) / 100).toFixed(2) + "%"); };
  var dayFmt = function(d){ return new Date(d + "T00:00:00Z").toLocaleDateString("en-US", {month:"short", day:"numeric", year:"numeric", timeZone:"UTC"}); };
  var dtFmt = function(ms){ return new Date(ms).toLocaleString(undefined, {month:"short", day:"numeric", year:"numeric", hour:"numeric", minute:"2-digit"}); };
  function ago(ms){ if (!ms) return "not yet"; var m = Math.floor((Date.now() - ms) / 60000);
    return m < 1 ? "just now" : m < 60 ? m + (m === 1 ? " min ago" : " mins ago") : Math.floor(m / 60) + " h ago"; }
  function dur(a, b){ var m = Math.max(1, Math.round(((b || Date.now()) - a) / 60000));
    return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min"; }
  function barCount(){ var w = document.getElementById("app").clientWidth; return w >= 640 ? 90 : w >= 420 ? 60 : 30; }
  function summary(d){ return d.incidents.length ? d.incidents.map(function(i){ return i.title; }).join(" / ") : (d.status === "nodata" ? "No data" : "No incidents"); }

  function renderBars(){
    var el = document.getElementById("bars"), cap = document.getElementById("capL");
    var days = data.days.slice(-barCount());
    var show = function(d){ cap.innerHTML = '<span class="d">' + esc(dayFmt(d.date)) + '</span>' + esc(summary(d)); };
    el.innerHTML = days.map(function(d, i){ return '<button class="bar ' + d.status + (selected === d.date ? ' sel' : '') + '" data-i="' + i + '" aria-label="' + esc(dayFmt(d.date) + ": " + summary(d)) + '"></button>'; }).join("");
    show(days.filter(function(d){ return d.date === selected; })[0] || days[0]);
    el.querySelectorAll(".bar").forEach(function(b){
      var d = days[+b.dataset.i];
      b.onmouseenter = b.onfocus = function(){ show(d); };
      b.onclick = function(){ selected = selected === d.date ? null : d.date; renderBars(); };
    });
  }

  function incidentCard(i){
    var resolved = i.status === "resolved", last = i.updates[0];
    var when = i.startedAt > Date.now() ? "Scheduled for " + dtFmt(i.startedAt)
      : dtFmt(i.startedAt) + (resolved ? " / Lasted " + dur(i.startedAt, i.resolvedAt) : " / Ongoing for " + dur(i.startedAt));
    return '<article class="inc"><h3><span class="dot ' + esc(i.impact) + '"></span><span>' + esc(i.title) + '</span>' +
      '<span class="pill' + (resolved ? '' : ' ' + esc(i.impact)) + '">' + esc((last ? last.status : i.status).replace("_", " ")) + '</span></h3>' +
      '<div class="meta">Affected: ' + esc(i.services.join(", ")) + ' / ' + esc(when) + '</div><ul class="upd">' +
      i.updates.map(function(u){ return '<li><b>' + esc(u.status.replace("_", " ")) + '</b>: ' + esc(u.message) + '<time>' + esc(dtFmt(u.at)) + '</time></li>'; }).join("") + '</ul></article>';
  }

  function render(){
    var s = data.overall.status;
    var rows = data.monitors.map(function(v){
      return '<div class="mon"><div class="grid"><div class="n"><b>' + esc(v.name) + '</b><small>' + esc(v.description) + '</small></div>' +
        '<div class="num c7">' + pct(v.uptime.d7) + '</div><div class="num">' + pct(v.uptime.d30) + '</div>' +
        '<div class="num">' + pct(v.uptime.d90) + '</div><div class="num c12">' + pct(v.uptime.d365) + '</div>' +
        '<div class="st c-' + v.status + '">' + ICON[v.status] + '<span>' + LABEL[v.status] + '</span></div></div></div>';
    }).join("");
    var recent = data.incidents.filter(function(i){ return i.startedAt <= Date.now(); });
    var inc = history
      ? '<h2>Incident history</h2><p class="lead">All recorded incidents. <a href="/">Back to current status</a></p>' + (history.length ? history.map(incidentCard).join("") : '<p class="empty">No incidents reported.</p>')
      : (data.upcoming.length ? '<h2>Scheduled maintenance</h2>' + data.upcoming.map(incidentCard).join("") : '') +
        '<h2>Recent incidents</h2><p class="lead">The last ' + data.days.length + ' days. <a href="/history">Older incidents</a></p>' +
        (recent.length ? recent.map(incidentCard).join("") : '<p class="empty">No incidents reported.</p>');
    document.getElementById("app").innerHTML =
      '<section class="banner ' + s + '"><div class="row"><span class="ico">' + ICON[s] + '</span><div>' +
      '<h1>' + esc(data.site.name) + ':<span class="lbl">' + esc(data.overall.label) + '</span></h1>' +
      '<p class="checked">Status checked <span id="ago">' + ago(data.lastChecked) + '</span></p></div></div></section>' +
      '<section class="card"><div class="bars" id="bars"></div><div class="caption"><span id="capL"></span><span>Today</span></div>' +
      '<p class="note">Each bar is one UTC day.</p><div class="legend"><span><i class="sw out"></i>Service outage</span>' +
      '<span><i class="sw deg"></i>Degraded performance</span><span><i class="sw mnt"></i>Maintenance</span>' +
      '<span><i class="sw"></i>No incidents</span><span><i class="sw nd"></i>No data</span></div></section>' +
      '<h2>Uptime</h2><p class="sub">Checked every minute. Uptime counts failed checks only.</p>' +
      '<div class="grid thead"><div></div><div class="c7">7d</div><div>30d</div><div>90d</div><div class="c12">12mo</div><div></div></div>' +
      rows + inc + '<footer><nav>' + data.site.footerLinks.map(function(l){ return '<a href="' + esc(l.href) + '">' + esc(l.label) + '</a>'; }).join("") +
      '</nav><p>Times are shown in your local time zone unless marked UTC.</p></footer>';
    renderBars();
  }

  render();
  window.addEventListener("resize", renderBars);
  setInterval(function(){ var a = document.getElementById("ago"); if (a) a.textContent = ago(data.lastChecked); }, 15000);
  setInterval(function(){ fetch("/api/status", {cache: "no-store"}).then(function(r){ return r.ok ? r.json() : null; }).then(function(j){ if (j) { data = j; render(); } }).catch(function(){}); }, 60000);
})();
</script>
</body>
</html>`;
}

// ─── 6. Admin API (manual incidents and maintenance) ─────────────────────
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...extra } });

function authorized(request, env) {
  const h = request.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!env.ADMIN_TOKEN || token.length !== env.ADMIN_TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ env.ADMIN_TOKEN.charCodeAt(i);
  return diff === 0;
}

const IMPACTS = ["outage", "degraded", "maintenance"];
const STATUSES = ["investigating", "identified", "monitoring", "scheduled", "in_progress", "resolved"];

async function handleAdmin(request, env, url) {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  const body = await request.json().catch(() => ({}));
  const now = Date.now();

  // POST /api/admin/incidents  → create an incident or a maintenance window
  if (url.pathname === "/api/admin/incidents") {
    const { title, impact = "outage", message, status, service_ids = [], starts_at } = body;
    if (!title || !message || !IMPACTS.includes(impact)) return json({ error: "title, message and a valid impact are required" }, 400);
    const startedAt = starts_at ? Date.parse(starts_at) : now;
    if (Number.isNaN(startedAt)) return json({ error: "starts_at must be an ISO date" }, 400);
    const st = status || (startedAt > now ? "scheduled" : impact === "maintenance" ? "in_progress" : "investigating");
    if (!STATUSES.includes(st)) return json({ error: "invalid status" }, 400);
    const id = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO incidents (id, title, impact, status, service_ids, source, started_at, resolved_at) VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)")
        .bind(id, title, impact, st, JSON.stringify(service_ids), startedAt, st === "resolved" ? now : null),
      env.DB.prepare("INSERT INTO incident_updates (incident_id, status, message, created_at) VALUES (?, ?, ?, ?)").bind(id, st, message, now),
    ]);
    await refreshSnapshot(env);
    return json({ id }, 201);
  }

  // POST /api/admin/incidents/:id/updates  → add an update ("resolved" closes it)
  const m = url.pathname.match(/^\/api\/admin\/incidents\/([\w-]+)\/updates$/);
  if (m) {
    const { message, status = "monitoring" } = body;
    if (!message || !STATUSES.includes(status)) return json({ error: "message and a valid status are required" }, 400);
    const inc = await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(m[1]).first();
    if (!inc) return json({ error: "not found" }, 404);
    const stmts = [
      env.DB.prepare("INSERT INTO incident_updates (incident_id, status, message, created_at) VALUES (?, ?, ?, ?)").bind(inc.id, status, message, now),
      env.DB.prepare("UPDATE incidents SET status = ?, resolved_at = ? WHERE id = ?").bind(status, status === "resolved" ? now : null, inc.id),
    ];
    if (status === "resolved") stmts.push(env.DB.prepare("UPDATE state SET incident_id = NULL, incident_impact = NULL WHERE incident_id = ?").bind(inc.id));
    await env.DB.batch(stmts);
    await refreshSnapshot(env);
    return json({ ok: true });
  }

  // POST /api/admin/run-checks  → run one check cycle now
  if (url.pathname === "/api/admin/run-checks") return json({ results: await runChecks(env, { waitUntil: () => {} }) });
  return json({ error: "not found" }, 404);
}

// ─── 7. Entry points ──────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    await ensureSchema(env);
    if (request.method === "POST" && url.pathname.startsWith("/api/admin/")) return handleAdmin(request, env, url);
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method not allowed" }, 405);

    if (url.pathname === "/api/status") return json(await getStatus(env), 200, { "Cache-Control": "public, max-age=30" });
    if (url.pathname === "/") {
      return new Response(renderPage(await getStatus(env), null), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=30" },
      });
    }
    if (url.pathname === "/history") {
      const history = await loadIncidents(env, 0, 500);
      return new Response(renderPage(await getStatus(env), history), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    ctx.waitUntil(runChecks(env, ctx));
  },
};

# Cloudflare Workers Uptime Monitor

**Free uptime monitoring and a public status page that run entirely on Cloudflare's free plan.**
One Cloudflare Worker checks your websites over HTTPS every minute, stores the results in a D1 (SQLite) database, opens and resolves incidents automatically, and serves a clean status page on your own subdomain. You don't need a server or a container, and it costs nothing to run.

📖 **Full step-by-step guide (setup, screenshots, troubleshooting):**
👉 [How to Build Free Uptime Monitoring and a Status Page with Cloudflare Workers](https://sysopstechnix.com/free-uptime-monitoring-cloudflare-workers/)

🟢 **Live example:** [status.sysopstechnix.com](https://status.sysopstechnix.com/)

---

## Features

- **1-minute HTTPS checks** for one or more URLs, using a Cloudflare Cron Trigger
- **Smart check rules** on every request:
  - status code
  - optional page-content check (`bodyIncludes`)
  - 10-second timeout
  - slow-response detection
- **Automatic incidents:**
  - 3 failed checks in a row open an outage
  - 5 slow checks in a row open a "degraded performance" incident
  - 2 good checks resolve it
- **Status page** showing:
  - an overall status banner
  - 90 daily bars
  - uptime for 7 days, 30 days, 90 days and 12 months
  - recent incidents and full incident history
  - dark mode and a mobile layout
- **Maintenance notices and manual incident updates** through a token-protected admin API
- **Failed-check log** kept for 90 days, so you can trace short outages with SQL
- **Optional Slack / Discord alerts** through a webhook
- **JSON endpoint** at `/api/status`
- **Zero dependencies:** the whole thing is a single `src/worker.js` file

## How it works

```
Cron Trigger (every minute)
        │
        ▼
Cloudflare Worker ──HTTPS GET──▶ your websites / APIs
   │        ▲
   │ write  │ read snapshot
   ▼        │
D1 database (daily_stats, state, incidents, check_failures, meta)
        ▲
        │  GET /  /history  /api/status
Visitors ──▶ status.example.com (custom domain + WAF rate limit)
```

Each check goes through these steps in order. The first step that fails decides the result:

1. Response within 10 s, otherwise **down**
2. Expected status code (default `200`), otherwise **down**
3. Page contains `bodyIncludes` (optional), otherwise **down**
4. Response slower than 4 s → **slow**, otherwise **up**

Uptime = (total checks − failed checks) ÷ total checks.

## Free plan usage

| Cloudflare free limit | Allowance | This project (1 monitor) |
|---|---|---|
| Workers requests | 100,000 / day | ~1,440 cron runs + page views |
| D1 rows written | 100,000 / day | ~4,300 / day |
| D1 rows read | 5 million / day | 2 per page view + ~120,000 / day for snapshots |
| Cron Triggers | 5 / account | 1 |

Each extra monitor adds about 2 writes a minute, so you can watch roughly 30 URLs on the free plan.
Limits change over time, so check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

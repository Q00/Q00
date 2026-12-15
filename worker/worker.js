import { DurableObject } from "cloudflare:workers";

const GITHUB_USER = "Q00";
const POMI_URL = "https://go.pomi.to/r/a91fe67585?lang=ko";
const RAW_BASE = `https://raw.githubusercontent.com/${GITHUB_USER}/${GITHUB_USER}/main/assets`;
const VALID_CLIPS = new Set(["walk", "cheer", "wave", "deliver", "sleep"]);
const GH_REFRESH_MS = 5 * 60_000;

function escXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getKstParts(nowMs = Date.now()) {
  const kst = new Date(nowMs + 9 * 3600_000);
  const year = kst.getUTCFullYear();
  const month = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(kst.getUTCDate()).padStart(2, "0");
  const hour = kst.getUTCHours();
  const minute = String(kst.getUTCMinutes()).padStart(2, "0");
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    timeStr: `${String(hour).padStart(2, "0")}:${minute}`,
  };
}

function resolveClip(nowMs = Date.now()) {
  const { hour } = getKstParts(nowMs);
  if (hour >= 1 && hour < 7) return "sleep";
  return "walk";
}

export class PomiState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          acorns INTEGER NOT NULL DEFAULT 0,
          waves INTEGER NOT NULL DEFAULT 0,
          deliveries INTEGER NOT NULL DEFAULT 0,
          mood TEXT NOT NULL DEFAULT 'walk',
          mood_until INTEGER NOT NULL DEFAULT 0,
          last_action_at INTEGER NOT NULL DEFAULT 0,
          gh_commits_today INTEGER,
          gh_checked_at INTEGER NOT NULL DEFAULT 0,
          version INTEGER NOT NULL DEFAULT 1
        )
      `);
      const rows = this.ctx.storage.sql.exec("SELECT id FROM state WHERE id = 1").toArray();
      if (rows.length === 0) {
        this.ctx.storage.sql.exec(
          `INSERT INTO state (id, acorns, waves, deliveries, mood, mood_until, last_action_at, gh_commits_today, gh_checked_at, version)
           VALUES (1, 0, 0, 0, 'walk', 0, 0, NULL, 0, 1)`
        );
      }
    });
  }

  async getState() {
    const r = this.ctx.storage.sql.exec("SELECT gh_commits_today, gh_checked_at, version FROM state WHERE id = 1").one();
    return {
      ghCommitsToday: r.gh_commits_today === null || r.gh_commits_today === undefined ? null : Number(r.gh_commits_today),
      ghCheckedAt: Number(r.gh_checked_at || 0),
      version: Number(r.version || 1),
    };
  }

  async setCommits(commits, checkedAt) {
    this.ctx.storage.sql.exec(
      "UPDATE state SET gh_commits_today = ?, gh_checked_at = ?, version = version + 1 WHERE id = 1",
      commits, checkedAt
    );
    return this.getState();
  }
}

async function fetchTodayContributions(dateStr) {
  const res = await fetch(`https://github.com/users/${GITHUB_USER}/contributions`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; pomi-readme-worker/3.0)",
      Accept: "text/html",
    },
  });
  if (!res.ok) return null;
  const html = await res.text();
  const idMatch = html.match(new RegExp(`data-date="${dateStr}"[^>]*id="([^"]+)"`));
  if (!idMatch) return null;
  const cid = idMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tipMatch = html.match(new RegExp(`for="${cid}"[^>]*>([^<]+)<`));
  if (!tipMatch) return 0;
  const text = tipMatch[1].trim();
  if (/^No\b/i.test(text)) return 0;
  const numMatch = text.match(/([\d,]+)\s+contribution/i);
  return numMatch ? Number(numMatch[1].replace(/,/g, "")) : 0;
}

async function refreshContributions(stub) {
  try {
    const { dateStr } = getKstParts();
    const count = await fetchTodayContributions(dateStr);
    if (typeof count === "number") {
      return await stub.setCommits(count, Date.now());
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "gh_contrib_error", error: String(err) }));
  }
  return null;
}

async function getClipBytes(env, ctx, clip) {
  const safeClip = VALID_CLIPS.has(clip) ? clip : "walk";
  const kvKey = `asset:${safeClip}`;
  try {
    const cached = await env.POMI_KV.get(kvKey, { type: "arrayBuffer", cacheTtl: 86400 });
    if (cached && cached.byteLength > 1024) return cached;
  } catch {}
  const rawUrl = `${RAW_BASE}/pomi-${safeClip}.webp`;
  const upstream = await fetch(rawUrl, { headers: { "User-Agent": "pomi-readme-worker/3.0" } });
  if (!upstream.ok) throw new Error(`Failed to fetch ${rawUrl}: ${upstream.status}`);
  const buf = await upstream.arrayBuffer();
  ctx.waitUntil(env.POMI_KV.put(kvKey, buf).catch(() => {}));
  return buf;
}

function buildStatusSvg(state, theme) {
  const dark = theme !== "light";
  const nowMs = Date.now();
  const clip = resolveClip(nowMs);
  const { timeStr } = getKstParts(nowMs);

  const speech = clip === "sleep"
    ? `서울 ${timeStr}, 꼬리 덮고 자는 중… 💤`
    : `서울 ${timeStr}, 포미 산책 중 ✨`;
  const dotColor = clip === "sleep" ? "#9B8AE0" : "#32E69F";

  const bg = dark ? "#161B22" : "#F6F8FA";
  const border = dark ? "#30363D" : "#D0D7DE";
  const textMain = dark ? "#E6EDF3" : "#1F2328";
  const textSub = dark ? "#8B949E" : "#57606A";
  const badgeBg = dark ? "rgba(50, 230, 159, 0.14)" : "rgba(16, 163, 108, 0.12)";
  const badgeText = dark ? "#32E69F" : "#0D7A52";

  const commitText = typeof state.ghCommitsToday === "number"
    ? `오늘 커밋 ${state.ghCommitsToday.toLocaleString("en-US")}`
    : "오늘 커밋 집계 중";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="560" height="46" viewBox="0 0 560 46" role="img" aria-label="${escXml(speech)}">
  <style>
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.42; } }
    .dot { animation: pulse 2.2s ease-in-out infinite; }
    .txt { font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Segoe UI", sans-serif; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  </style>
  <rect x="0.5" y="0.5" width="559" height="45" rx="22.5" fill="${bg}" stroke="${border}"/>
  <circle class="dot" cx="24" cy="23" r="4.5" fill="${dotColor}"/>
  <text class="txt" x="39" y="28" font-size="14" font-weight="600" fill="${textMain}">${escXml(speech)}</text>

  <text class="txt" x="454" y="28" font-size="13" font-weight="600" fill="${textSub}" text-anchor="end">${escXml(commitText)}</text>

  <rect x="470" y="10" width="76" height="26" rx="13" fill="${badgeBg}"/>
  <text class="mono" x="508" y="27.5" font-size="12" font-weight="700" fill="${badgeText}" text-anchor="middle">Pomi ↗</text>
</svg>`;
}

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const stub = env.POMI_STATE.getByName(GITHUB_USER);

    if (path === "/pomi.webp" || path === "/stage.webp") {
      const forcedClip = url.searchParams.get("clip");
      const clip = forcedClip && VALID_CLIPS.has(forcedClip) ? forcedClip : resolveClip();
      try {
        const bytes = await getClipBytes(env, ctx, clip);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ETag: `"pomi-${clip}"`,
            "X-Pomi-Clip": clip,
            ...NO_CACHE_HEADERS,
          },
        });
      } catch (err) {
        console.error(JSON.stringify({ event: "pomi_webp_error", clip, error: String(err) }));
        return new Response("Asset unavailable", { status: 502, headers: NO_CACHE_HEADERS });
      }
    }

    if (path === "/status.svg") {
      let state = await stub.getState();
      const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
      const nowMs = Date.now();
      if (state.ghCommitsToday === null) {
        const fresh = await refreshContributions(stub);
        if (fresh) state = fresh;
      } else if (nowMs - (state.ghCheckedAt || 0) > GH_REFRESH_MS) {
        ctx.waitUntil(refreshContributions(stub));
      }
      const clip = resolveClip(nowMs);
      return new Response(buildStatusSvg(state, theme), {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          ETag: `"status-${theme}-${clip}-${state.ghCommitsToday}-${Math.floor(nowMs / 60000)}"`,
          ...NO_CACHE_HEADERS,
        },
      });
    }

    if (path === "/state.json") {
      let state = await stub.getState();
      if (url.searchParams.get("refresh") === "1" || state.ghCommitsToday === null || Date.now() - state.ghCheckedAt > GH_REFRESH_MS) {
        const fresh = await refreshContributions(stub);
        if (fresh) state = fresh;
      }
      return Response.json({ ...state, currentClip: resolveClip(), kst: getKstParts() }, { headers: NO_CACHE_HEADERS });
    }

    return Response.redirect(POMI_URL, 302);
  },
};

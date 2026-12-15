const GITHUB_USER = "Q00";
const PROFILE_URL = `https://github.com/${GITHUB_USER}`;
const RAW_BASE = `https://raw.githubusercontent.com/${GITHUB_USER}/${GITHUB_USER}/main/assets`;
const STATE_KEY = `state:${GITHUB_USER}`;
const VALID_CLIPS = new Set(["walk", "cheer", "wave", "deliver", "sleep"]);
const ACTION_TTL_MS = 45_000;
const GH_REFRESH_MS = 10 * 60_000;

const DEFAULT_STATE = {
  acorns: 0,
  waves: 0,
  deliveries: 0,
  mood: "walk",
  moodUntil: 0,
  lastActionAt: 0,
  ghCommitsToday: null,
  ghCheckedAt: 0,
  version: 1,
};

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

function resolveClip(state, nowMs = Date.now()) {
  if (nowMs < (state.moodUntil || 0) && VALID_CLIPS.has(state.mood)) {
    return { clip: state.mood, activeAction: true };
  }
  const { hour } = getKstParts(nowMs);
  if (hour >= 1 && hour < 7) {
    return { clip: "sleep", activeAction: false };
  }
  return { clip: "walk", activeAction: false };
}

function computeBondLevel(state) {
  const score = (state.acorns || 0) * 2 + (state.waves || 0) + (state.deliveries || 0);
  if (score >= 80) return 5;
  if (score >= 35) return 4;
  if (score >= 15) return 3;
  if (score >= 5) return 2;
  return 1;
}

async function readState(env) {
  try {
    const raw = await env.POMI_KV.get(STATE_KEY, { type: "json" });
    if (raw && typeof raw === "object") {
      return { ...DEFAULT_STATE, ...raw };
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "kv_read_error", error: String(err) }));
  }
  return { ...DEFAULT_STATE };
}

async function refreshGitHubCommits(env, state) {
  try {
    const res = await fetch(`https://api.github.com/users/${GITHUB_USER}/events/public?per_page=30`, {
      headers: {
        "User-Agent": "pomi-readme-worker/1.0",
        Accept: "application/vnd.github+json",
      },
    });
    if (!res.ok) return;
    const events = await res.json();
    if (!Array.isArray(events)) return;
    const { dateStr } = getKstParts();
    let commits = 0;
    for (const ev of events) {
      if (ev?.type === "PushEvent" && ev?.created_at) {
        const evKst = getKstParts(Date.parse(ev.created_at)).dateStr;
        if (evKst === dateStr) {
          commits += Number(ev.payload?.size || ev.payload?.commits?.length || 1);
        }
      }
    }
    const latest = await readState(env);
    latest.ghCommitsToday = commits;
    latest.ghCheckedAt = Date.now();
    await env.POMI_KV.put(STATE_KEY, JSON.stringify(latest));
  } catch (err) {
    console.error(JSON.stringify({ event: "gh_refresh_error", error: String(err) }));
  }
}

async function getClipBytes(env, ctx, clip) {
  const safeClip = VALID_CLIPS.has(clip) ? clip : "walk";
  const kvKey = `asset:${safeClip}`;

  // 1. Fast edge-cached KV lookup
  try {
    const cached = await env.POMI_KV.get(kvKey, { type: "arrayBuffer", cacheTtl: 86400 });
    if (cached && cached.byteLength > 1024) {
      return cached;
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "asset_kv_read_error", clip: safeClip, error: String(err) }));
  }

  // 2. Fetch from GitHub raw and warm KV in background
  const rawUrl = `${RAW_BASE}/pomi-${safeClip}.webp`;
  const upstream = await fetch(rawUrl, {
    headers: { "User-Agent": "pomi-readme-worker/1.0" },
  });
  if (!upstream.ok) {
    throw new Error(`Failed to fetch ${rawUrl}: ${upstream.status}`);
  }
  const buf = await upstream.arrayBuffer();
  ctx.waitUntil(
    env.POMI_KV.put(kvKey, buf).catch((err) => {
      console.error(JSON.stringify({ event: "asset_kv_write_error", clip: safeClip, error: String(err) }));
    })
  );
  return buf;
}

function buildStatusSvg(state, theme) {
  const dark = theme !== "light";
  const nowMs = Date.now();
  const { clip, activeAction } = resolveClip(state, nowMs);
  const { timeStr } = getKstParts(nowMs);
  const bond = computeBondLevel(state);

  let speech = "";
  let dotColor = "#32E69F";
  if (activeAction && clip === "cheer") {
    speech = "방금 도토리 받았어요! 빙글빙글 🌰";
    dotColor = "#F5C451";
  } else if (activeAction && clip === "wave") {
    speech = "안녕! 반가워요 👋";
    dotColor = "#C5A3F7";
  } else if (activeAction && clip === "deliver") {
    speech = "포미가 편지를 들고 왔어요 💌";
    dotColor = "#32E69F";
  } else if (clip === "sleep") {
    speech = `서울 ${timeStr}, 꼬리 덮고 자는 중… 💤`;
    dotColor = "#9B8AE0";
  } else if (typeof state.ghCommitsToday === "number" && state.ghCommitsToday > 0) {
    speech = `서울 ${timeStr}, 오늘 커밋 ${state.ghCommitsToday}개 산책 중 ✨`;
  } else {
    speech = `서울 ${timeStr}, 포미 산책 중 ✨`;
  }

  const bg = dark ? "#161B22" : "#F6F8FA";
  const border = dark ? "#30363D" : "#D0D7DE";
  const textMain = dark ? "#E6EDF3" : "#1F2328";
  const textSub = dark ? "#8B949E" : "#57606A";
  const badgeBg = dark ? "rgba(50, 230, 159, 0.14)" : "rgba(16, 163, 108, 0.12)";
  const badgeText = dark ? "#32E69F" : "#0D7A52";

  const acorns = Number(state.acorns || 0).toLocaleString("en-US");
  const waves = Number(state.waves || 0).toLocaleString("en-US");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="48" viewBox="0 0 640 48" role="img" aria-label="${escXml(speech)}">
  <style>
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.42; } }
    .dot { animation: pulse 2.2s ease-in-out infinite; }
    .txt { font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Segoe UI", sans-serif; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  </style>
  <rect x="0.5" y="0.5" width="639" height="47" rx="23.5" fill="${bg}" stroke="${border}"/>
  <circle class="dot" cx="24" cy="24" r="4.5" fill="${dotColor}"/>
  <text class="txt" x="39" y="29" font-size="14" font-weight="600" fill="${textMain}">${escXml(speech)}</text>

  <text class="mono" x="424" y="29" font-size="13" font-weight="600" fill="${textSub}" text-anchor="end">🌰 ${escXml(acorns)}</text>
  <text class="mono" x="518" y="29" font-size="13" font-weight="600" fill="${textSub}" text-anchor="end">👋 ${escXml(waves)}</text>

  <rect x="540" y="11" width="84" height="26" rx="13" fill="${badgeBg}"/>
  <text class="mono" x="582" y="28.5" font-size="12" font-weight="700" fill="${badgeText}" text-anchor="middle">Bond Lv.${bond}</text>
</svg>`;
}

function buildButtonSvg(type, theme) {
  const dark = theme !== "light";
  const presets = {
    acorn: { label: "🌰  도토리 주기", w: 146, accent: dark ? "#F5C451" : "#B5780B", bg: dark ? "#161B22" : "#FFFFFF", border: dark ? "#4A3D1D" : "#E3C884", fg: dark ? "#F7D88B" : "#7A4E04" },
    wave: { label: "👋  인사하기", w: 132, accent: dark ? "#C5A3F7" : "#7C4DCC", bg: dark ? "#161B22" : "#FFFFFF", border: dark ? "#3F325C" : "#D3C2F2", fg: dark ? "#DCC8FC" : "#532F96" },
    deliver: { label: "💌  편지 배달", w: 136, accent: dark ? "#FF9E7D" : "#C94D28", bg: dark ? "#161B22" : "#FFFFFF", border: dark ? "#523228" : "#F0C3B4", fg: dark ? "#FFC3AE" : "#9E3516" },
    pomi: { label: "✨  Pomi 만나기 ↗", w: 162, accent: dark ? "#32E69F" : "#0D8A5B", bg: dark ? "#0F291E" : "#E8FBF3", border: dark ? "#1F6F4F" : "#8DE0BE", fg: dark ? "#32E69F" : "#096B46" },
  };
  const cfg = presets[type] || presets.acorn;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${cfg.w}" height="36" viewBox="0 0 ${cfg.w} 36" role="img" aria-label="${escXml(cfg.label)}">
  <style>
    .btn { font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Segoe UI", sans-serif; }
  </style>
  <rect x="0.75" y="0.75" width="${cfg.w - 1.5}" height="34.5" rx="17.25" fill="${cfg.bg}" stroke="${cfg.border}" stroke-width="1.2"/>
  <text class="btn" x="${cfg.w / 2}" y="22.5" font-size="13.5" font-weight="600" fill="${cfg.fg}" text-anchor="middle">${escXml(cfg.label)}</text>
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

    // 1. Live transparent 3D WebGL Pomi animated WebP
    if (path === "/pomi.webp" || path === "/stage.webp") {
      const state = await readState(env);
      const forcedClip = url.searchParams.get("clip");
      const { clip } = forcedClip && VALID_CLIPS.has(forcedClip)
        ? { clip: forcedClip }
        : resolveClip(state);

      try {
        const bytes = await getClipBytes(env, ctx, clip);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ETag: `"pomi-${clip}-v${state.version || 1}"`,
            "X-Pomi-Clip": clip,
            ...NO_CACHE_HEADERS,
          },
        });
      } catch (err) {
        console.error(JSON.stringify({ event: "pomi_webp_error", clip, error: String(err) }));
        return new Response("Asset unavailable", { status: 502, headers: NO_CACHE_HEADERS });
      }
    }

    // 2. Live speech bubble & stats SVG (supports theme=dark|light)
    if (path === "/status.svg") {
      const state = await readState(env);
      const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
      const nowMs = Date.now();
      if (nowMs - (state.ghCheckedAt || 0) > GH_REFRESH_MS) {
        ctx.waitUntil(refreshGitHubCommits(env, state));
      }
      const { clip } = resolveClip(state, nowMs);
      const svg = buildStatusSvg(state, theme);
      return new Response(svg, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          ETag: `"status-${theme}-${clip}-v${state.version || 1}-${Math.floor(nowMs / 60000)}"`,
          ...NO_CACHE_HEADERS,
        },
      });
    }

    // 3. Matching interactive pill button SVGs
    if (path === "/btn.svg") {
      const type = url.searchParams.get("type") || "acorn";
      const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
      return new Response(buildButtonSvg(type, theme), {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    // 4. Interactive click action -> mutate KV state -> instant 302 back to github.com/Q00
    if (path === "/act") {
      const purpose = (request.headers.get("Sec-Purpose") || request.headers.get("Purpose") || "").toLowerCase();
      const isPrefetch = purpose.includes("prefetch") || request.method === "HEAD";
      const type = url.searchParams.get("type") || "acorn";

      if (!isPrefetch && request.method === "GET") {
        const state = await readState(env);
        const nowMs = Date.now();
        if (type === "wave") {
          state.waves = (state.waves || 0) + 1;
          state.mood = "wave";
        } else if (type === "deliver") {
          state.deliveries = (state.deliveries || 0) + 1;
          state.mood = "deliver";
        } else {
          state.acorns = (state.acorns || 0) + 1;
          state.mood = "cheer";
        }
        state.moodUntil = nowMs + ACTION_TTL_MS;
        state.lastActionAt = nowMs;
        state.version = (state.version || 1) + 1;

        await env.POMI_KV.put(STATE_KEY, JSON.stringify(state));
        console.log(JSON.stringify({ event: "pomi_act", type, mood: state.mood, acorns: state.acorns, waves: state.waves }));
      }

      return new Response(null, {
        status: 302,
        headers: {
          Location: PROFILE_URL,
          ...NO_CACHE_HEADERS,
        },
      });
    }

    // 5. Health / JSON status
    if (path === "/state.json") {
      const state = await readState(env);
      const { clip, activeAction } = resolveClip(state);
      return Response.json({ ...state, currentClip: clip, activeAction, bond: computeBondLevel(state) }, { headers: NO_CACHE_HEADERS });
    }

    return Response.redirect(PROFILE_URL, 302);
  },
};

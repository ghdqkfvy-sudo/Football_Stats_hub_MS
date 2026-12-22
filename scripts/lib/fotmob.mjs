/**
 * FotMob 받기 — 수집기(snapshot.mjs)와 라이브(live-match.mjs)가 같이 쓴다 (2026-12-22).
 *
 * 왜 API 가 아니라 공개 페이지인가:
 *  · 2026-12-01 부터 /api/data/* 가 서명 헤더(x-mas) 없이는 401,
 *  · 2026-12-15 부터는 그 앞에 봇 확인(Cloudflare Turnstile)이 붙어 403 {"code":"TURNSTILE_SILENT"}.
 *    브라우저에서 확인을 통과해야 열리므로 x-mas 를 붙여도 답이 오지 않는다. robots.txt 도 /api/* 를 막는다.
 *  · 팀 · 경기 · 선수 공개 페이지는 robots.txt 가 허용하고, 같은 JSON 을 __NEXT_DATA__ 에 담고 있다.
 *
 * ⚠️ 페이지는 CDN 이 캐시한다(max-age 최대 1시간). 그래서 값이 만들어진 시각(at)을 Age 헤더로 같이 준다.
 * ⚠️ 선수 검색(search/suggest)은 대신할 공개 페이지가 없다 — ID 를 이미 아는 선수만 받을 수 있다.
 */
const SITE = 'https://www.fotmob.com';
const HEADERS = { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' };
const TIMEOUT_MS = 20_000;
/** 페이지가 한 장에 1MB 남짓이다 — 한 번에 하나씩, 사이를 띄워 받는다 */
const GAP_MS = 500;

/** 예전 API 경로("teams?id=8455") → 공개 페이지 { kind, id, url }. 대신할 페이지가 없으면 null */
export function pageFor(path) {
  const [name, query] = String(path).split('?');
  const q = new URLSearchParams(query);
  const id = q.get('id') ?? q.get('matchId');
  if (!/^\d+$/.test(id ?? '')) return null;
  if (name === 'teams') return { kind: 'team', id, url: `${SITE}/teams/${id}/overview` };
  if (name === 'matchDetails') return { kind: 'match', id, url: `${SITE}/match/${id}` };
  if (name === 'playerData') return { kind: 'player', id, url: `${SITE}/players/${id}` };
  return null;
}

/** 페이지 HTML → API 가 주던 것과 같은 JSON. 찾던 팀 · 경기 · 선수가 아니면 던진다(다른 것을 우리 것으로 쓰지 않는다) */
export function dataFromPage(html, { kind, id }) {
  const m = String(html).match(/<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('페이지에 __NEXT_DATA__ 가 없음');
  const props = JSON.parse(m[1])?.props?.pageProps;
  const [data, got] = kind === 'team' ? [props?.fallback?.[`team-${id}`], props?.fallback?.[`team-${id}`]?.details?.id]
    : kind === 'player' ? [props?.data, props?.data?.id]
      : [props, props?.general?.matchId];
  if (!data || String(got) !== String(id)) throw new Error(`페이지 내용이 ${kind} ${id} 이 아님(${got ?? '없음'})`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let queue = Promise.resolve();
let refused = null;

async function load(page) {
  /* 거절당하면 이번 실행에서는 더 두드리지 않는다 — 지난 회차 값이 그대로 남는다 */
  if (refused) throw new Error(refused);
  for (let tries = 0; ; tries++) {
    let res, html;
    try {
      res = await fetch(page.url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
      html = await res.text();
    } catch (e) {
      if (tries >= 1) throw e;
      await sleep(GAP_MS);
      continue;
    }
    if ([401, 403, 429].includes(res.status)) refused = `HTTP ${res.status} (FotMob 거절 — 이번 실행은 중단)`;
    if (refused) throw new Error(refused);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const age = Number(res.headers.get('age')) || 0;
    return { json: dataFromPage(html, page), at: new Date(Date.now() - age * 1000).toISOString() };
  }
}

/** @returns {Promise<{ json: any, at: string }>} at = 그 페이지가 만들어진 시각 */
export function fotmobPage(path) {
  const page = pageFor(path);
  if (!page) return Promise.reject(new Error(`FotMob 공개 페이지가 없는 요청: ${String(path).split('?')[0]}`));
  const out = queue.then(() => load(page));
  queue = out.catch(() => {}).then(() => sleep(GAP_MS));
  return out;
}

export const fotmobJson = async (path) => (await fotmobPage(path)).json;

import { useEffect, useState } from 'react';
import type { LiveMatch } from '../types/feedTypes';
import { FEED, FEED_REMOTE, fetchJson } from './feed';
import { tintOf } from '../config/crestTint';

/**
 * 오늘의 경기 파일 한 개 — 원본(data 브랜치)과 Pages 사본을 함께 받아 **더 새 것**을 쓴다(2026-11-29).
 * 원본은 GitHub 캐시로 최대 5분 늦고, Pages 는 배포가 멈추면 몇 시간도 멈춘다(11-28).
 * 둘 다 받으면 평소엔 Pages 의 즉시 반영을, Pages 가 멈추면 원본을 쓴다. 파일이 작아 두 번 받아도 괜찮다.
 */
export async function fetchLive(slug: string): Promise<LiveMatch | null> {
  const urls = [FEED_REMOTE && `${FEED_REMOTE}/live-${slug}.json`, `${FEED}/live-${slug}.json`].filter(Boolean) as string[];
  const got = await Promise.all(urls.map((u) => fetchJson(u, 6000).then((j) => j as LiveMatch).catch(() => null)));
  return pickNewer(got);
}

/** updatedAt 이 더 늦은 쪽 — 없으면 있는 쪽 */
export function pickNewer(list: (LiveMatch | null)[]): LiveMatch | null {
  let best: LiveMatch | null = null;
  for (const l of list) {
    if (!l) continue;
    if (!best || String(l.updatedAt ?? '') > String(best.updatedAt ?? '')) best = l;
  }
  return best;
}

/**
 * 오늘의 경기 파일(live-{slug}.json) — 경기 중 워크플로가 1분마다 고치고 5분마다 배포한다.
 * 앱은 경기 중 1분, 킥오프 전 2분, 그 밖에는 10분마다 다시 받는다.
 */
export function useLive(slug: string | null): LiveMatch | null {
  const [live, setLive] = useState<LiveMatch | null>(null);
  useEffect(() => {
    if (!slug) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let next: LiveMatch | null = null;
      next = await fetchLive(slug);
      if (!alive) return;
      setLive((cur) => (next && next.slug === slug ? next : cur?.slug === slug ? cur : null));
      /* 경기 중 1분 · 킥오프 전 2분 · 그 밖에는 10분(켜 둔 채 다음 경기 날이 와도 탭이 생기게) */
      const wait = next?.phase === 'live' ? 60_000 : next?.phase === 'pre' ? 120_000 : 600_000;
      timer = setTimeout(tick, wait);
    };
    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [slug]);
  return live?.slug === slug ? live : null;
}

/**
 * 여러 팀의 오늘의 경기 파일을 한꺼번에 — Summary 가 쓴다.
 * 누구든 경기 중이면 1분, 킥오프 전이면 2분, 아니면 10분마다 다시 받는다.
 */
export function useLives(slugs: readonly string[]): Record<string, LiveMatch> {
  const [lives, setLives] = useState<Record<string, LiveMatch>>({});
  const key = slugs.join(',');
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const list = key ? key.split(',') : [];
    const tick = async () => {
      const got = await Promise.all(list.map((s) => fetchLive(s)));
      if (!alive) return;
      const next: Record<string, LiveMatch> = {};
      got.forEach((l, i) => { if (l && l.slug === list[i]) next[list[i]] = l; });
      setLives(next);
      const any = Object.values(next);
      const wait = any.some((l) => l.phase === 'live') ? 60_000 : any.some((l) => l.phase === 'pre') ? 120_000 : 600_000;
      timer = setTimeout(tick, wait);
    };
    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [key]);
  return lives;
}

/**
 * 일정(ESPN, 20분마다) 위에 오늘의 경기(FotMob, 경기 중 5분마다)의 스코어 · 경기 시간을 덮는다.
 * 히어로 · Summary 가 일정 스코어를 그대로 쓰면 오늘의 경기보다 한참 늦었다(2026-10-18).
 * FotMob 의 홈/원정이 ESPN 과 반대면(중립 경기 등) 스코어를 뒤집어 맞춘다.
 */
export function withLiveScore<M extends { id: string; home: { id: string }; status: string; statusDetail?: string; homeScore?: number; awayScore?: number }>(
  matches: M[],
  live: LiveMatch | null,
  teamEspnId: string,
): M[] {
  if (!live || live.phase === 'pre') return matches;
  return matches.map((m) => {
    if (m.id !== live.espnId) return m;
    const flip = live.ours != null && (live.ours === 'home') !== (m.home.id === teamEspnId);
    const [h, a] = flip ? [live.score[1], live.score[0]] : live.score;
    return {
      ...m,
      homeScore: h,
      awayScore: a,
      status: live.phase === 'live' ? 'live' : m.status === 'live' || m.status === 'scheduled' ? 'finished' : m.status,
      statusDetail: live.phase === 'live' ? (live.clock ?? m.statusDetail) : m.statusDetail,
    };
  });
}

/** 탭을 보여 줄 경기인가 — 킥오프 2시간 전부터 킥오프 18시간 뒤까지(경기 끝난 그날 밤까지) */
export function isTodayLive(live: LiveMatch | null, now = Date.now()): boolean {
  if (!live) return false;
  const t = Date.parse(live.kickoffUtc);
  if (!Number.isFinite(t)) return false;
  return now >= t - 2 * 3600_000 && now <= t + 18 * 3600_000;
}

/** 교체로 지금 경기장에 있는 선수 — 선발 → (나갔으면) 들어온 선수 → … (교체의 교체까지) */
export function onPitch<T extends { id: string; name: string }>(
  starter: T,
  subs: { inId: string; outId: string; in: string; out: string }[],
  bench: T[],
): { now: T; chain: T[] } {
  const chain: T[] = [];
  let cur = starter;
  for (let i = 0; i < 5; i++) {
    const s = subs.find((x) => x.outId === cur.id || (!x.outId && x.out === cur.name));
    const nxt = s && bench.find((b) => b.id === s.inId || b.name === s.in);
    if (!nxt) break;
    chain.push(cur);
    cur = nxt;
  }
  return { now: cur, chain };
}

/** 밝기 0~1 (#RRGGBB) */
const lum = (hex: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};
/**
 * 득점 강조에 쓸 팀 색 — FotMob 팀 색 중 어두운 배경에서 보이는 것(너무 하얗거나 까만 것은 건너뜀),
 * 없으면 엠블럼 대체 색표(crestTint), 그것도 없으면 화면 강조색.
 */
export function teamColor(live: LiveMatch, k: 'home' | 'away', espnId?: string): string {
  for (const c of live.colors?.[k] ?? []) { const l = lum(c); if (l != null && l > 0.12 && l < 0.85) return c; }
  const t = espnId ? tintOf(espnId)[0] : null;
  return t && lum(t) != null && lum(t)! > 0.12 && lum(t)! < 0.85 ? t : 'var(--accent)';
}

/**
 * 오늘의 경기로 보여 줄 것 — 경기 날(isTodayLive)이면 킥오프 전이어도 보여 준다.
 * 예전에는 킥오프 전이면 라인업이 나온 것만 보였는데(2026-10-20), 대표팀은 FotMob 에 예상 라인업이 안 올라오는 일이 많아
 * 공식 라인업(킥오프 한 시간 전쯤)이 나올 때까지 탭이 아예 없었다 — 사용자는 "라이브가 안 뜬다" 로 읽었다(2026-11-13 대한민국 vs 사우디).
 * 이제 탭은 경기 날 2시간 전부터 열리고, 라인업이 없으면 대기 화면이 그 자리를 채운다(LiveMatchView).
 * 대한민국 › 오늘의 경기 · 소속팀 링크가 같은 기준을 쓴다.
 */
export function showToday(l: LiveMatch | null | undefined, now = Date.now()): l is LiveMatch {
  return !!l && isTodayLive(l, now);
}

/**
 * 같은 경기가 두 팀 파일에 다 들어 있으면(지켜보는 두 팀끼리의 맞대결) 하나만 — 홈팀 쪽을 남긴다.
 * 같은 경기는 ESPN 경기 id 로 묶는다.
 */
export function dedupeToday(lives: LiveMatch[]): LiveMatch[] {
  const by = new Map<string, LiveMatch>();
  for (const l of lives) {
    const k = l.espnId || `${l.kickoffUtc}|${l.home.name}|${l.away.name}`;
    const had = by.get(k);
    if (!had || (had.ours !== 'home' && l.ours === 'home')) by.set(k, l);
  }
  return lives.filter((l) => by.get(l.espnId || `${l.kickoffUtc}|${l.home.name}|${l.away.name}`) === l);
}

/** 여러 오늘의 경기 순서 — 진행 중 → 킥오프 전(빠른 순) → 끝남(늦게 끝난 순) */
export function orderToday(lives: LiveMatch[]): LiveMatch[] {
  const rank = (l: LiveMatch) => (l.phase === 'live' ? 0 : l.phase === 'pre' ? 1 : 2);
  return [...lives].sort((a, b) => rank(a) - rank(b)
    || (a.phase === 'done' ? b.kickoffUtc.localeCompare(a.kickoffUtc) : a.kickoffUtc.localeCompare(b.kickoffUtc)));
}

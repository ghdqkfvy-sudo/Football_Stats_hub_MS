#!/usr/bin/env node
/**
 * GitHub Actions 에서 주기적으로 실행되어 ESPN 데이터를 JSON으로 떠 둔다.
 *
 * 이 스냅샷을 Cloudflare Pages(정적 CDN)가 서빙하므로, 앱 사용자가
 * 아무리 늘어도 ESPN 호출량은 이 스크립트의 실행 횟수에 고정된다.
 * 실시간성이 필요한 순간(경기 진행 중)에만 앱이 Worker 프록시를 쓴다.
 *
 * ⚠️ **앱에는 경기 데이터가 하나도 박혀 있지 않다.** 화면에 보이는 모든
 * 숫자는 이 스크립트가 만든 JSON 이거나 Worker 프록시의 실시간 응답이다.
 * 그래서 이 스크립트가 만드는 파일 목록이 곧 앱이 아는 세상의 전부다.
 *
 *   meta.json              언제 떴는지
 *   schedule-{slug}.json   우리 팀 일정 (일정 탭·다음 경기)
 *   league-{slug}.json     리그 전 팀 경기 + 순위 (순위 탭)
 *   squad-{slug}.json      경기별 라인업 + 선수별 골·도움 (선수 스탯 탭)
 *   koreans.json           코리안리거 소속·기록·최근 경기
 *   news-{slug}.json       ESPN 영문 + 한국어 구글 뉴스
 *   future.json            조항 선수들의 현재 기록 (조항 문구는 앱의 큐레이션 파일)
 *
 * 사용: node scripts/snapshot.mjs [출력디렉터리] [--only=fast|slow|all]
 *
 * 두 갈래로 나눠 둔 이유:
 *  · fast — 팀 일정·뉴스. 가볍고 경기 중에는 자주 떠야 한다 → 10분
 *  · slow — 리그 전 팀(리그당 20팀 × 2요청)·스쿼드·코리안리거 → 1시간
 * 한 워크플로에서 다 돌리면 10분마다 수백 요청이 나가 ESPN 에 과하다.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  athleteRecent, clubScheduleMeta, scheduleMeta, seasonStatsUrl, seasonTotals,
  catchUpStats,
} from './lib/athlete.mjs';
import {
  betterPhoto, birthYearOf, choosePhoto, dueForReverify, kindFromUrl, matchInRoster,
  photoFromSportsdb, photoNeedOrder, pickSportsdbPlayer, plausibleBirthYear,
  maskTsdbKey, pickTsdbKey, rankOf, rateLimiter, urlVerdict, canonicalPhotoUrl,
} from './lib/photos.mjs';
import { mergeH2H, seriesGames } from './lib/h2h.mjs';
import { fixSubMinutes, redCardMinutes, substitutionsFrom } from './lib/subs.mjs';
import { slimFeed, tableEvents } from './lib/slim.mjs';
import { CUP_LEAGUES, assignRounds, cupEvent, daysToFetch } from './lib/cups.mjs';
import { footballerIds, mergeIdMaps, needsLookup, pickSofascore, searchNames } from './lib/sofascore.mjs';
import { lineupShape } from './lib/fmshape.mjs';
import { fotmobJson } from './lib/fotmob.mjs';
import { fillSeasonFromMatches, finishedFixtures, lineupRatings, pairFixture, pickSearchPlayer, ratingAt, recentRatings, searchTerms, seasonRating, squadRatings } from './lib/ratings.mjs';
import { INJURY_KO, groupSuspensions, injuredMembers, injuryList, injuryRecord, matchInfo, matchInjured, nextMatchId, squadSize, suspendedFrom, upcomingMatchIds } from './lib/injuries.mjs';
import { nationalFor, nationalLineup } from './lib/national.mjs';

/** 지금 고른 사진의 등급 (없으면 0) */
const rankOfBest = (b) => rankOf(b?.kind);

/**
 * 팀 일정 → eventId 별 경기 메타. 선수마다 다시 받지 않도록 팀 단위로 캐시한다.
 * (코리안리거·Future 의 "최근 경기" 는 eventlog 가 경기 id 만 주므로
 *  날짜·상대·스코어는 이 일정에서 온다)
 */
const clubMetaCache = new Map();
function clubMeta(clubId, leagues = []) {
  const id = String(clubId ?? '');
  if (!id || id === '0') return Promise.resolve(new Map());
  const key = [id, ...leagues].join('|');
  const hit = clubMetaCache.get(key);
  if (hit) return hit;
  const p = clubScheduleMeta({ get, teamId: id, leagues });
  clubMetaCache.set(key, p);
  return p;
}

const args = process.argv.slice(2);
const OUT = args.find((a) => !a.startsWith('--')) ?? 'web/public/data';
const ONLY = (args.find((a) => a.startsWith('--only='))?.split('=')[1] ?? 'all');
const wants = (kind) => ONLY === 'all' || ONLY === kind;

/** 유럽 시즌은 8월 시작 — 오늘로부터 시즌 시작 연도를 구한다 */
const seasonYear = (d = new Date()) => {
  const y = d.getUTCFullYear();
  return d.getUTCMonth() + 1 >= 8 ? y : y - 1;
};
const SEASON = seasonYear();

/**
 * 스냅샷 코드 버전.
 * 산출물(meta.json 과 각 파일)에 같이 적어 두면 "이 데이터가 어느 코드로
 * 만들어졌는지" 를 배포된 사이트에서 바로 확인할 수 있다. 기능을 바꿀 때마다
 * 올린다 — 코드는 올라갔는데 데이터가 아직 옛날 것인 상황을 구분하기 위함이다.
 */
const CODE_VERSION = 'snap-41';
/* 스쿼드(선수 시즌 기록)에 쓰는 경기 수 — 시즌 전체. 예전 16경기는 시즌 초 경기가 잘려
   그 경기의 골·도움이 시즌 기록에서 빠졌다(비니시우스 8-26 소시에다드전 골, 2026-11-24) */
const SQUAD_MATCHES = 40;

const SITE = 'https://site.api.espn.com';
const SITE_WEB = 'https://site.web.api.espn.com';

const CORE = 'https://sports.core.api.espn.com';

/* 앱의 web/src/config/targets.ts 와 같은 목록이어야 한다 —
   슬러그가 데이터 파일 이름이 된다(schedule-{slug}.json). */
const TEAMS = [
  { id: '86', slug: 'real-madrid', name: 'Real Madrid', league: 'esp.1', koQuery: '레알 마드리드', fm: 8633 },
  { id: '363', slug: 'chelsea', name: 'Chelsea', league: 'eng.1', koQuery: '첼시 FC', fm: 8455 },
  { id: '360', slug: 'man-united', name: 'Manchester United', league: 'eng.1', koQuery: '맨체스터 유나이티드', fm: 10260 },
  { id: '367', slug: 'tottenham', name: 'Tottenham Hotspur', league: 'eng.1', koQuery: '토트넘 홋스퍼', fm: 8586 },
  { id: '361', slug: 'newcastle', name: 'Newcastle United', league: 'eng.1', koQuery: '뉴캐슬 유나이티드', fm: 10261 },
  { id: '364', slug: 'liverpool', name: 'Liverpool', league: 'eng.1', koQuery: '리버풀 FC', fm: 8650 },
  { id: '451', slug: 'korea', name: 'South Korea', national: true, league: 'fifa.worldq.afc', koQuery: '축구 국가대표팀 손흥민 이강인' },
  /* 코리안리거 소속팀 — 팀 탭은 없고 대한민국 › 소속팀 · Summary 에 쓴다(앱의 KOREAN_CLUBS).
     일정·스쿼드는 다른 팀과 똑같이 받고, 뉴스는 받지 않는다(볼 화면이 없다). */
  { id: '132', slug: 'bayern', name: 'Bayern Munich', league: 'ger.1', noNews: true, fm: 9823 },
  { id: '1068', slug: 'atletico', name: 'Atlético Madrid', league: 'esp.1', noNews: true, fm: 9906 },
  { id: '18966', slug: 'lafc', name: 'LAFC', league: 'usa.1', noNews: true, fm: 867280 },
];
const LEAGUES = ['esp.1', 'eng.1', 'uefa.champions'];
/* 순위표만 필요한 리그(소속팀 화면) — 경기별 선수 기록·대회 전체 파일(league-*.json)은
   만들지 않고 table-*.json 만 쓴다. 분데스리가 18팀 · MLS 30팀 일정이 전부다. */
const TABLE_LEAGUES = ['ger.1', 'usa.1'];

/** 코리안리거 명단 — 앱의 src/config/koreans.ts 와 같은 목록을 쓴다 */
const KOREANS = [
  ['149945', '손흥민'], ['274197', '이강인'], ['157688', '김민재'],
  ['237224', '황희찬'], ['134103', '이재성'], ['276323', '정우영'],
  ['271701', '홍현석'], ['303464', '조규성'], ['280061', '황인범'],
  ['302434', '오현규'], ['256598', '백승호'], ['362208', '배준호'],
  ['302793', '설영우'], ['304793', '옌스 카스트로프'], ['297791', '엄지성'],
  ['297788', '이한범'], ['346774', '이현주'], ['371578', '양민혁'],
  ['350711', '양현준'], ['388617', '김민수'], ['362203', '김지수'],
];

/** 유럽대항전 — 리그 기록과 따로 조회해야 한다 */
const EURO = [
  ['uefa.champions', '챔스'],
  ['uefa.europa', '유로파'],
  ['uefa.europa.conf', '컨퍼런스'],
];

/* 퓨처 리소스 — 앱의 web/src/data/future.ts 와 같은 목록이어야 한다.
   조항 종류는 화면 쪽에만 있으면 되고, 여기서는 기록을 받을 id·리그만 쓴다. */
const FUTURE = [
  // Real Madrid
  ['337970', 'ita.1'], ['380318', 'ita.1'], ['297360', 'ita.1'],
  ['87297', 'eng.1'], ['12172', 'eng.1'], ['213050', 'esp.1'], ['376473', 'ita.1'],
  // Chelsea
  ['314858', 'eng.1'], ['227784', 'ita.1'], ['325555', 'eng.1'],
  ['299911', 'eng.1'], ['231718', 'eng.1'],
  // Manchester United
  ['215340', 'tur.1'],
  // Tottenham Hotspur
  ['204082', 'ita.1'], ['297337', 'ita.1'], ['365332', 'ger.1'], ['310216', 'ita.1'],
  ['250543', 'eng.1'], ['257256', 'eng.2'], ['364962', 'eng.1'],
  // Newcastle United
  ['261047', 'eng.1'], ['268782', 'esp.1'], ['218522', 'eng.1'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
 * 요청 시간 제한.
 *
 * ⚠️ 2026-10-15 22시(UTC)부터 리그 잡이 세 번 연속 45분 제한에 걸려 취소됐다.
 * ESPN 은 멀쩡했고(같은 주소·0.1~0.7초) 사진 소스 TheSportsDB 가 거절도 응답도
 * 없이 한 요청을 40초씩 붙잡았다. fetch 에 제한이 없어 그대로 기다렸고, 사진
 * 단계가 한 줄로 서 있어 그 40초가 선수 수만큼 쌓였다. 정상 응답은 1초 안에
 * 오므로 ESPN·기타는 10초, 지난 값을 이어 쓰면 되는 사진 소스는 5초면 넉넉하다.
 */
const TIMEOUT_MS = 10_000;
const PHOTO_TIMEOUT_MS = 5_000;

/**
 * 독립적인 요청을 동시에 n 개까지 굴린다.
 *
 * 예전에는 전부 한 줄로 세워 놓고 사이사이 sleep 을 넣었다. ESPN 은
 * 그만큼 조심할 필요가 없는데도, 리그 워크플로우가 7분 넘게 걸리는 이유의
 * 대부분이 이 "기다림" 이었다(요청 자체보다 줄 서 있는 시간이 길었다).
 * 순서가 중요한 곳은 없으므로 결과 배열의 자리만 지켜 주면 된다.
 */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i], i);
      } catch (e) {
        /* 한 건이 터졌다고 나머지를 버리지 않는다 — 스냅샷은 "받은 만큼
           갱신하고 나머지는 다음 회차" 가 원칙이다. */
        console.error(`  ✗ 처리 실패 [${i}] — ${e?.message ?? e}`);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
  );
  return out;
}

async function get(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'k-stats-hub-snapshot/1.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        /* "없다" 는 다시 물어도 없다 — 404 등은 재시도하지 않는다(429·5xx 만 다시) */
        err.final = res.status >= 400 && res.status < 500 && res.status !== 429;
        throw err;
      }
      return await res.json();
    } catch (e) {
      if (e?.final || i === tries - 1) {
        console.error(`  ✗ ${url} — ${e.message}`);
        return null;
      }
      await sleep(800 * (i + 1));
    }
  }
}

/*
 * 원자적 쓰기.
 *
 * ⚠️ 예전에는 목적지 파일에 곧바로 썼다. 스냅샷 워크플로는
 * `cancel-in-progress: true` 로 다음 회차에 취소될 수 있는데, 그 순간이
 * writeFile 중간이면 **잘린 JSON** 이 남고 바로 다음 스텝의 git add 가
 * 그걸 커밋한다. 임시 파일에 다 쓴 뒤 이름만 바꾸면 그럴 일이 없다.
 */
async function save(name, data) {
  const dest = join(OUT, name);
  const tmp = `${dest}.tmp`;
  /* 일정 · 리그 파일은 앱이 안 읽는 링크 · 배당 · 중계 덩어리를 떼고 쓴다 (lib/slim.mjs — 파일이 3분의 1로 준다) */
  await writeFile(tmp, JSON.stringify(slimFeed(data)), 'utf8');
  await rename(tmp, dest);
  console.log(`  ✓ ${name}`);
}

/*
 * 조용한 실패를 막는 장부.
 *
 * ⚠️ 실제로 당했다: Future Resources 가 `future.json` 을 한 번도 만들지
 * 못했는데(gamelog 엔드포인트가 죽어서) 워크플로는 매번 초록색이었다.
 * 화면만 전부 "–" 였다. 그래서 "만들어야 하는데 못 만들었고, 대신 쓸
 * 예전 파일도 없다" 면 워크플로를 빨갛게 만든다.
 */
const problems = [];
const note = (what, why) => { problems.push(`${what} — ${why}`); console.error(`  ! ${what}: ${why}`); };
const fileExists = async (name) => {
  try { await readFile(join(OUT, name), 'utf8'); return true; } catch { return false; }
}

/* ── 포지션 약어 → 큰 분류 ────────────────────────────────
   ⚠️ 예전에는 "약어가 C 로 시작하면 수비수" 같은 난폭한 규칙이었다.
   그래서 CM(중앙 미드필더)·CAM·CF(센터포워드)가 전부 수비수가 됐고,
   벨링엄이 DF, 첼시 스쿼드 대부분이 DF 로 나왔다.
   web/src/lib/squad.ts 의 ROLE_BY_CORE 와 같은 표를 쓴다. */
const POS_BY_CORE = {
  G: 'G', GK: 'G',
  B: 'D', CB: 'D', CD: 'D', D: 'D', WB: 'D', SW: 'D', DEF: 'D',
  DM: 'M', CDM: 'M', DMF: 'M',
  M: 'M', CM: 'M', MF: 'M', MID: 'M', CMF: 'M', WM: 'M',
  AM: 'M', CAM: 'M', AMF: 'M',
  W: 'F', WF: 'F',
  F: 'F', FW: 'F', S: 'F', ST: 'F', CF: 'F', SS: 'F',
};

function posFromAbbr(abbr) {
  const a = String(abbr ?? '').toUpperCase().trim();
  if (!a) return 'M';
  let core = a;
  const suffix = a.match(/-(L|R|C)$/);
  if (suffix) core = a.slice(0, a.length - 2);
  else if (a.length > 1 && (a[0] === 'L' || a[0] === 'R')) core = a.slice(1);
  return POS_BY_CORE[core] ?? POS_BY_CORE[a] ?? 'M';
}

/* ── 득점 상세 (스코어보드 details[]) ──────────────────────
   팀/리그 일정(schedule) 응답에는 애초에 details[]가 없다(다른 엔드포인트
   전용 필드). 그래서 정적 피드만 보는 배포(Worker 프록시 없음)에서는
   "이달의 경기"·"대회별 선수 기록"이 득점자를 하나도 못 보여줬다.

   ⚠️ 처음엔 core API 의 `/plays` 로 받으려 했는데 실측해 보니 한 경기가
   **1,404개** 플레이(패스·터치까지 전부)로 내려온다. `limit=400` 으로는
   경기 앞 3분치만 들어와 골이 아예 안 잡힌다(worker 의 goals 라우트도
   같은 한계를 안고 있다).

   반면 **스코어보드는 그 날짜·그 대회의 모든 경기 득점 상세를 요청 한 번**에
   준다 — `competitions[0].details[]` 안에 scoringPlay/ownGoal/penaltyKick/
   athletesInvolved 가 그대로 들어 있다(2026-09-12 eng.1 로 확인).
   그래서 경기 단위가 아니라 날짜 단위로 한 번씩만 받아서 나눠 붙인다. */
function goalsFromDetailsRaw(details) {
  if (!Array.isArray(details)) return [];
  const minuteOf = (clock) => {
    const dv = String(clock?.displayValue ?? '');
    const m = dv.match(/(\d+)/);
    if (m) return parseInt(m[1], 10);
    const v = Number(clock?.value);
    return Number.isFinite(v) ? Math.floor(v / 60) : 0;
  };
  return details
    .filter((d) => d?.scoringPlay === true && d?.shootout !== true)
    .map((d) => {
      const people = Array.isArray(d?.athletesInvolved) ? d.athletesInvolved : [];
      const minute = minuteOf(d?.clock);
      const cv = Number(d?.clock?.value);
      return {
        minute,
        clock: String(d?.clock?.displayValue ?? `${minute}'`),
        /* core /plays 의 같은 골을 찾아 도움을 붙일 때 쓰는 열쇠.
           두 응답은 같은 시계(초 단위)를 쓰므로 분보다 훨씬 안전하다. */
        clockValue: Number.isFinite(cv) ? cv : undefined,
        teamId: String(d?.team?.id ?? ''),
        scorer: String(people[0]?.displayName ?? people[0]?.shortName ?? '—'),
        scorerId: people[0]?.id ? String(people[0].id) : undefined,
        // 스코어보드 details 는 보통 득점자만 준다 — 어시스트는 있으면 받는다
        assist: people[1]?.displayName ? String(people[1].displayName) : undefined,
        ownGoal: d?.ownGoal === true,
        penalty: d?.penaltyKick === true,
      };
    })
    .sort((a, b) => a.minute - b.minute);
}

/**
 * 순위 계산에 필요한 만큼만 남긴 경기 하나.
 *
 * ⚠️ 왜 필요한가: 일정 탭은 히어로의 "4위 · 3승1무0패" 한 줄을 그리려고
 * `league-eng.1.json` 을 받는데 그게 **3.2MB** 다(380경기 전체 + 선수별
 * 기록). 앱이 기본으로 여는 탭에서 그걸 내려받을 이유가 없다.
 * 같은 계산(web/src/lib/league.ts 의 buildTable)을 그대로 돌릴 수 있는
 * 최소 필드만 담으면 70KB 대로 떨어진다.
 */
function slimEvent(ev) {
  const c = ev?.competitions?.[0];
  if (!c) return null;
  const cs = Array.isArray(c.competitors) ? c.competitors : [];
  const team = (x) => ({
    team: {
      id: String(x?.team?.id ?? ''),
      displayName: String(x?.team?.displayName ?? x?.team?.name ?? ''),
      shortDisplayName: String(x?.team?.shortDisplayName ?? ''),
      abbreviation: String(x?.team?.abbreviation ?? ''),
    },
    homeAway: x?.homeAway,
    score: { displayValue: String(x?.score?.displayValue ?? x?.score ?? '') },
  });
  return {
    id: String(ev.id),
    date: String(ev.date ?? ''),
    league: { slug: String(ev?.league?.slug ?? ev?.season?.slug ?? '') },
    competitions: [{
      status: { type: { completed: c?.status?.type?.completed === true, state: c?.status?.type?.state } },
      competitors: cs.map(team),
      /* 득점자와 경기별 선수 기록도 싣는다.
         Summary 탭의 대회 선수 순위(deriveLeaders)가 이 두 값으로 만들어진다 —
         빼면 순위가 통째로 빈다. 실측으로 리그당 30KB(gzip 5KB)밖에 안 늘고,
         그래도 원본 3.3MB 의 1/12 이다. */
      __goals: c.__goals,
      __stats: c.__stats,
    }],
  };
}

/** ISO 날짜 → 'YYYYMMDD' (스코어보드 dates 파라미터 형식) */
const ymd = (iso) => String(iso ?? '').slice(0, 10).replace(/-/g, '');

const shiftDay = (yyyymmdd, delta) => {
  const d = new Date(Date.UTC(
    Number(yyyymmdd.slice(0, 4)),
    Number(yyyymmdd.slice(4, 6)) - 1,
    Number(yyyymmdd.slice(6, 8)) + delta,
  ));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
};

/** (대회, 날짜) 스코어보드 한 번 = 그 날 그 대회 모든 경기의 득점 상세 */
/* 캐시에 **결과가 아니라 약속(Promise)** 을 담는다 — 동시에 같은 날짜를
   물어봐도 요청은 한 번만 나간다. */
const sbCache = new Map();

/* 대회별 라운드 달력 — 스코어보드 응답이 덤으로 준다.
   `leagues[0].calendar[0].entries` 가 [{label:'Third Round', startDate, endDate}, …]
   형태로 그 대회의 **모든 라운드**를 순서대로 알려 준다(eng.league_cup 실측:
   Preliminary → First → Second → Third → Fourth → Quarterfinals → Semifinals → Final).
   컵 대진표를 우리가 지어내지 않고 이 목록 그대로 그린다. */
const roundCal = new Map();

function scoreboardGoals(leagueSlug, yyyymmdd) {
  const key = `${leagueSlug}|${yyyymmdd}`;
  let hit = sbCache.get(key);
  if (hit) return hit;

  hit = (async () => {
    const j = await get(`${SITE}/apis/site/v2/sports/soccer/${leagueSlug}/scoreboard?dates=${yyyymmdd}`);
    const entries = j?.leagues?.[0]?.calendar?.[0]?.entries;
    if (Array.isArray(entries) && entries.length && !roundCal.has(leagueSlug)) {
      roundCal.set(
        leagueSlug,
        entries
          .map((e) => ({
            label: String(e?.label ?? '').trim(),
            start: String(e?.startDate ?? ''),
            end: String(e?.endDate ?? ''),
          }))
          .filter((e) => e.label && e.start && e.end),
      );
    }
    const map = new Map();
    for (const ev of j?.events ?? []) {
      map.set(String(ev?.id ?? ''), goalsFromDetailsRaw(ev?.competitions?.[0]?.details));
    }
    return map;
  })();
  sbCache.set(key, hit);
  return hit;
}

/** 이 대회의 라운드 달력을 확보한다 (이미 있으면 요청하지 않는다) */
async function ensureRounds(leagueSlug, anyIsoDate) {
  if (roundCal.has(leagueSlug)) return;
  const d = ymd(anyIsoDate);
  if (d) await scoreboardGoals(leagueSlug, d);
}


/* ── 경기별 선수 기록 (요약 rosters — 득점·도움) ────────────
   대회 순위표의 "도움" 을 채우려면 골마다 누가 도왔는지가 필요한데,
   스코어보드 details 는 득점자만 준다. 대신 **요약 응답의 rosters 에는
   양 팀 선수별 totalGoals / goalAssists 가 그대로 들어 있다**
   (2026-09-12 Hull-Chelsea 로 확인: rosters 2개, 팀 363/306).
   순위표는 "누가 몇 골·몇 도움" 만 있으면 되므로 이걸 모으면 된다.
   경기당 요청 1회이고, 끝난 경기는 기록이 안 바뀌므로 이어받는다. */
const STATS_SOURCE = 'summary-roster-v1';

function playerStatsFrom(sum) {
  const out = [];
  for (const r of sum?.rosters ?? []) {
    const teamId = String(r?.team?.id ?? '');
    if (!teamId) continue;
    for (const e of r?.roster ?? []) {
      const name = String(e?.athlete?.displayName ?? '').trim();
      if (!name) continue;
      const val = (n) => {
        const hit = (e?.stats ?? []).find((x) => x?.name === n);
        const v = Number(hit?.value ?? hit?.displayValue);
        return Number.isFinite(v) ? v : 0;
      };
      const g = val('totalGoals');
      const a = val('goalAssists');
      const id = String(e?.athlete?.id ?? '');
      if (g > 0 || a > 0) out.push({ id, teamId, name, g, a });
    }
  }
  return out;
}

/** 이전 스냅샷에서 경기별 선수 기록을 이어받는다 */
async function prevStatsMap(fileName) {
  const map = new Map();
  try {
    const json = JSON.parse(await readFile(join(OUT, fileName), 'utf8'));
    if (json?.statsSource !== STATS_SOURCE) return map;
    for (const ev of json?.events ?? []) {
      const st = ev?.competitions?.[0]?.__stats;
      if (Array.isArray(st)) map.set(String(ev.id), st);
    }
  } catch { /* 첫 실행 */ }
  return map;
}

/** 종료된 경기에 선수별 득점·도움을 채운다 */
async function enrichPlayerStats(events, defaultLeague, prevMap, budget = 120, withWindows = false) {
  // 1) 이어받을 건 바로 붙이고, 실제로 받아야 할 경기만 추린다
  const todo = [];
  for (const ev of events) {
    const c = ev?.competitions?.[0];
    if (!c || c?.status?.type?.completed !== true) continue;
    const cached = prevMap.get(String(ev.id));
    if (cached) { c.__stats = cached; continue; }
    if (todo.length >= budget) break;   // 한 번에 다 받지 않고 회차를 나눠 채운다
    todo.push(ev);
  }
  if (!todo.length) return;

  // 2) 서로 관계없는 요청이라 줄 세울 이유가 없다 — 동시에 굴린다
  let fetched = 0;
  await pool(todo, 5, async (ev) => {
    const c = ev.competitions[0];
    const id = String(ev.id);
    const lg = ev?.league?.slug ?? ev?.season?.slug ?? defaultLeague;
    const sum = await get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/summary?event=${id}`);
    if (!sum?.rosters) return;
    const stats = playerStatsFrom(sum);
    /* 출전 구간(몇 분부터 몇 분까지)은 도움을 **추론**할 때만 쓴다.
       지금은 골↔도움을 core /plays 가 직접 알려 주므로(enrichAssists),
       팀 일정에서만, 그것도 추론 대비책으로만 받는다. 리그 전체 파일에는
       필요 없다 — 경기마다 요청이 2건 넘게 늘어나 가장 비싼 구간이었다. */
    if (withWindows && stats.some((x) => x.a > 0)) {
      const teams = [...new Set(stats.map((x) => x.teamId))];
      const infos = await Promise.all(teams.map((tid) => coreLineupInfo(lg, id, tid)));
      teams.forEach((tid, k) => {
        const info = infos[k];
        if (!info?.size) return;
        for (const x of stats) {
          if (x.teamId !== tid) continue;
          const it = info.get(x.id);
          if (!it) continue;
          x.in = it.starter ? 0 : (it.inMin ?? null);
          x.out = it.outMin ?? null;
        }
      });
    }
    c.__stats = stats;
    fetched++;
  });
  if (fetched) console.log(`    선수 기록 신규 ${fetched}경기`);
}

/* ── 자리 약어 보강 (core 경기 로스터) ──────────────────────
   요약 로스터에 position.abbreviation 이 아예 없는 대회가 있다(첼시가
   그랬다). 그때는 core 경기 로스터가 position 을 $ref 로 주는데, 그 id 를
   따라가면 'CD-L' 같은 상세 약어가 나온다(positions/4=CD-L, 8=LB, 14=AM,
   32=AM-L, 33=AM-R, 19=F 로 실측 확인). 위치 표는 대회당 수십 개뿐이라
   한 번 받아 캐시하면 된다. */
const posAbbrCache = new Map();
function positionAbbr(leagueSlug, posId) {
  const key = `${leagueSlug}|${posId}`;
  if (posAbbrCache.has(key)) return posAbbrCache.get(key);
  const p = (async () => {
    const j = await get(`${CORE}/v2/sports/soccer/leagues/${leagueSlug}/positions/${posId}`);
    return j?.abbreviation ? String(j.abbreviation) : undefined;
  })();
  posAbbrCache.set(key, p);
  return p;
}

/* core 경기 로스터 한 번이면 자리 약어와 **교체 시각**을 같이 얻는다.
   실측 구조:
     "subbedIn":  {"didSub": false}
     "subbedOut": {"didSub": true, "clock": {"value": 5143, "displayValue": "86'"}}
   요약(summary) 쪽 로스터는 subbedIn/subbedOut 이 그냥 불리언이라 시각이 없다.
   그래서 실제 출전 시간은 이 경로로만 알 수 있다. */
const clockMin = (o) => {
  if (o?.didSub !== true) return undefined;
  const dv = String(o?.clock?.displayValue ?? '');
  const m = dv.match(/(\d+)/);
  if (m) return parseInt(m[1], 10);
  const v = Number(o?.clock?.value);
  return Number.isFinite(v) ? Math.round(v / 60) : undefined;
};

async function coreLineupInfo(leagueSlug, eventId, teamId) {
  const j = await get(
    `${CORE}/v2/sports/soccer/leagues/${leagueSlug}/events/${eventId}/competitions/${eventId}/competitors/${teamId}/roster`,
  );
  const out = new Map();
  for (const e of j?.entries ?? []) {
    const id = String(e?.playerId ?? '');
    if (!id) continue;
    const posId = String(e?.position?.$ref ?? '').match(/positions\/(\d+)/)?.[1];
    const abbr = posId ? await positionAbbr(leagueSlug, posId) : undefined;
    out.set(id, {
      abbr,
      starter: e?.starter === true,
      inMin: clockMin(e?.subbedIn),
      outMin: clockMin(e?.subbedOut),
      // 교체로도 안 들어갔고 선발도 아니면 그 경기는 아예 안 뛴 것이다
      played: e?.starter === true || e?.subbedIn?.didSub === true,
    });
  }
  return out;
}

/* ── 선수 헤드샷 ──────────────────────────────────────────
   ESPN 은 축구 선수 사진을 **일부 선수에게만** 준다. 그리고 그걸 알려 주는
   응답은 팀 로스터(`/teams/{id}/roster`)의 `headshot.href` 하나뿐이다 —
   경기별 로스터·선수 프로필(`/athletes/{id}`)·검색 응답에는 사진 필드
   자체가 없다. 예전에 그 세 곳만 보고 "축구는 헤드샷이 아예 없다"고 잘못
   결론 내렸었다. 실제로는 갈린다(실측: 353951 있음 / 296410·149945 404).
   그래서 팀 단위로 한 번 받아 두고 선수별 실제 주소를 박아 준다. */
const rosterPhotoCache = new Map();

/*
 * 부상 — FotMob 팀 API(비공식)의 스쿼드 injury. 2026-10-17 소스 비교에서 키·횟수 제한 없이
 * 9팀 모두 답한 유일한 곳이다(scripts/probe-injuries.mjs). 2026-12 부터 API 가 막혀 공개 페이지에서
 * 같은 데이터를 읽는다(lib/fotmob.mjs). 응답이 이상하면 null — 그 회차는 지난 회차 값을 그대로 둔다.
 */
const injuryStats = { ok: 0, failed: 0, matched: 0, unmatched: [], suspended: 0 };
/**
 * 팀의 부상 선수 + 다음 경기 징계 결장자.
 * 징계는 다음 경기 상세(matchDetails)의 우리 팀 결장자 중 type=suspension (2026-10-17 점검으로 확인).
 * 징계 쪽이 실패해도 부상은 살린다(suspended: null = 이번 회차는 모름).
 */
async function fotmobInjured(fm) {
  if (!fm) return null;
  try {
    const j = await fotmobJson(`teams?id=${fm}&ccode3=KOR`);
    if (squadSize(j) < 15) throw new Error(`스쿼드 ${squadSize(j)}명 — 응답 모양이 바뀐 듯`);
    injuryStats.ok++;
    /* 징계 — 앞으로 4경기의 결장자를 다 본다. 같은 선수가 몇 경기째까지 suspension 으로 올라
       있는지가 곧 "언제까지" 다(징계 경기 수는 어디서도 숫자로 주지 않는다). */
    let suspended = null;
    const ids = upcomingMatchIds(j);
    if (!ids.length) { const n = nextMatchId(j); if (n) ids.push(n); }
    if (ids.length) {
      const perMatch = [];
      let ok = 0;
      for (const id of ids) {
        try {
          const md = await fotmobJson(`matchDetails?matchId=${id}`);
          const info = matchInfo(md);
          perMatch.push({ utc: info.utc, league: info.league, suspended: suspendedFrom(md, fm) });
          ok++;
        } catch (e) {
          note(`FotMob 경기(${id})`, `${String(e).split('\n')[0]} — 이 경기 징계는 이번 회차 모름`);
        }
        await sleep(150);
      }
      /* checkedUntil — 확인한 마지막 경기 시각. 그 뒤 경기는 정지인지 모른다(복귀일 판단에 쓴다) */
      const checkedUntil = perMatch.map((m) => m.utc).filter(Boolean).sort().pop() ?? null;
      if (ok) suspended = groupSuspensions(perMatch).map((x) => ({ ...x, checkedUntil }));
    }
    const members = injuredMembers(j);
    /* 표에 없는 부상 번호 — 선수 API 에서 이름을 받아 온다(못 받으면 이름 없이) */
    for (const m of members) {
      if (INJURY_KO[Number(m.injury?.id)] || !m.id) continue;
      try {
        const pd = await fotmobJson(`playerData?id=${m.id}`);
        const nm = pd?.injuryInformation?.name;
        if (nm) { m.injury = { ...m.injury, name: nm }; console.log(`    부상명: 표에 없는 번호 ${m.injury.id} = ${nm} (${m.name}) — INJURY_KO 에 넣으면 한국어로`); }
      } catch { /* 이름 없이 둔다 */ }
      await sleep(150);
    }
    /* team — 평점(시즌 평균 · 끝난 경기 목록)을 같은 응답에서 꺼낸다 */
    return Object.assign(members, { suspended, team: j });
  } catch (e) {
    injuryStats.failed++;
    note(`FotMob 부상(${fm})`, `${String(e).split('\n')[0]} — 지난 회차 값을 유지`);
    return null;
  }
}
/** 지난 회차 squad 파일의 부상 표시 · 부상자 명단 (FotMob 이 실패한 회차용) */
async function prevInjuries(slug) {
  try {
    const j = JSON.parse(await readFile(join(OUT, `squad-${slug}.json`), 'utf8'));
    return {
      byId: new Map(Object.entries(j?.athletes ?? {}).filter(([, a]) => a?.inj).map(([id, a]) => [id, a.inj])),
      /* 징계는 경기 시각(utc)을 들고 있어서, 지난 경기 것이면 앱이 알아서 무시한다 */
      susById: new Map(Object.entries(j?.athletes ?? {}).filter(([, a]) => a?.sus).map(([id, a]) => [id, a.sus])),
      list: Array.isArray(j?.injuries) ? j.injuries : null,
      ratingById: new Map(Object.entries(j?.athletes ?? {}).filter(([, a]) => a?.rating).map(([id, a]) => [id, a.rating])),
      matchRatings: j?.matchRatings ?? {},
    };
  } catch { return { byId: new Map(), susById: new Map(), list: null, ratingById: new Map(), matchRatings: {} }; }
}

/**
 * 경기별 평점 — ESPN 경기(done)마다 같은 FotMob 경기를 킥오프 시각으로 찾아 라인업 평점을 받는다.
 * 한 번 받은 경기는 지난 회차 기록(prev)을 그대로 쓰고, 새 경기만 회차당 몇 건씩 받는다.
 * @returns { [espnEventId]: { fm, r: { [espnAthleteId]: rating } } }
 */
const RATING_FETCH_MAX = 8;
/* v3 — 평점과 함께 FotMob 포메이션(f) · 선발 자리 약어(p: ESPN 선수 id → 약어)도 남긴다(2026-11-25).
   이전 기록은 회차마다 RATING_FETCH_MAX 경기씩 다시 받는다(팀당 두세 회차면 다 채워진다) */
const RATING_VER = 3;
/** ESPN 라인업의 포메이션이 FotMob 과 다르면 FotMob 포메이션 · 선발 자리 약어로 바꾼다. 바꾼 경기 목록을 돌려준다 */
function applyFotmobShape(lineups, matchRatings) {
  const fixed = [];
  for (const [key, lu] of Object.entries(lineups)) {
    const fm = matchRatings?.[key];
    if (!fm?.f || !fm?.p) continue;
    const espn = lu.espnFormation ?? lu.formation;
    if (!espn || espn === fm.f) continue;
    const starters = lu.entries.filter((x) => x[2]);
    if (starters.filter((x) => fm.p[x[0]]).length < 10) continue;   // 선발을 거의 다 맞춘 경기만
    if (!lu.espnFormation) lu.espnFormation = espn;
    lu.formation = fm.f;
    for (const x of starters) if (fm.p[x[0]]) x[7] = fm.p[x[0]];
    lu.shapeSrc = 'fotmob';
    fixed.push(`${key} ${espn}→${fm.f}`);
  }
  return fixed;
}

async function fotmobMatchRatings(fm, teamJson, done, athletes, prev = {}) {
  const fixtures = finishedFixtures(teamJson);
  const out = {};
  let fetched = 0;
  for (const ev of done) {
    const key = String(ev.id);
    /* v2 — 이름 순서가 다른 선수(한국 이름)까지 맞춘 기록. 그 전 기록은 다시 받는다 */
    if (prev[key]?.v >= RATING_VER) { out[key] = prev[key]; continue; }
    if (fetched >= RATING_FETCH_MAX) { if (prev[key]) out[key] = prev[key]; continue; }   // 다음 회차에 다시 받을 때까지 옛 기록
    const fid = pairFixture(ev.date, fixtures);
    if (!fid) continue;
    fetched++;
    try {
      const md = await fotmobJson(`matchDetails?matchId=${fid}`);
      const rows = lineupRatings(md, fm);
      if (rows.length) {
        const r = {};
        for (const [id, m] of matchInjured(rows, athletes)) r[id] = m.rating;
        out[key] = { v: RATING_VER, fm: fid, r };
        /* 포메이션 · 자리 — 선발 11명 중 10명 이상을 ESPN 선수와 맞췄을 때만 남긴다 */
        const shape = lineupShape(md, fm);
        if (shape) {
          const pos = {};
          for (const [id, m] of matchInjured(shape.players, athletes)) pos[id] = m.abbr;
          if (Object.keys(pos).length >= 10) Object.assign(out[key], { f: shape.formation, p: pos });
        }
      }
    } catch (e) {
      note(`FotMob 평점(${fid})`, `${String(e).split('\n')[0]} — 다음 회차에 다시`);
    }
    if (!out[key] && prev[key]) out[key] = prev[key];
    await sleep(150);
  }
  return out;
}

/*
 * 부상 정보 점검(2026-10-17) — ESPN 이 축구에서도 부상을 주는지 모른다.
 * 이미 받는 팀 로스터 응답의 injuries · status 칸과, 리그 부상 목록 주소가 있는지를
 * 세어 meta-slow.json 의 injuryProbe 로 남긴다. 화면에는 아직 쓰지 않는다.
 */
const injuryProbe = { teams: {}, leagues: {} };
const clip = (v, n = 300) => {
  try { const t = JSON.stringify(v); return t.length > n ? `${t.slice(0, n)}…` : t; } catch { return String(v); }
};
function probeRosterInjuries(teamKey, flat) {
  const out = { roster: flat.length, withInjuries: 0, statuses: {}, keys: {}, samples: [] };
  for (const a of flat) {
    const st = a?.status?.name ?? a?.status?.type ?? (typeof a?.status === 'string' ? a.status : undefined);
    if (st) out.statuses[st] = (out.statuses[st] ?? 0) + 1;
    const inj = Array.isArray(a?.injuries) ? a.injuries : [];
    if (inj.length) {
      out.withInjuries++;
      for (const k of Object.keys(inj[0] ?? {})) out.keys[k] = (out.keys[k] ?? 0) + 1;
      if (out.samples.length < 3) out.samples.push({ name: a?.displayName ?? a?.fullName, injuries: clip(inj) });
    }
  }
  /* 처음 보는 응답 모양을 알 수 있게, 로스터 선수 한 명이 가진 최상위 칸 이름도 남긴다 */
  if (flat[0]) out.athleteFields = Object.keys(flat[0]).sort();
  injuryProbe.teams[teamKey] = out;
}
async function probeLeagueInjuries(lg) {
  if (injuryProbe.leagues[lg]) return;
  injuryProbe.leagues[lg] = { status: 'pending' };
  try {
    const j = await get(`${SITE}/apis/site/v2/sports/soccer/${lg}/injuries`, 1);
    const list = j?.injuries ?? j?.items ?? [];
    const n = Array.isArray(list) ? list.reduce((s, t) => s + (Array.isArray(t?.injuries) ? t.injuries.length : 1), 0) : 0;
    injuryProbe.leagues[lg] = { status: 200, topKeys: Object.keys(j ?? {}), entries: n, sample: clip(Array.isArray(list) ? list[0] : j, 500) };
  } catch (e) {
    injuryProbe.leagues[lg] = { status: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 로스터 선수의 국적 — 선수 카드의 포지션 옆 국기(2026-10-16 요청).
 * ESPN 로스터는 citizenship(이름) · citizenshipCountry.abbreviation(3글자) · flag.href 를 준다.
 * 국기 주소가 없고 약어만 있으면 ESPN 국기 경로로 만든다. 아무것도 없으면 undefined.
 */
function nationalityOf(a) {
  const name = String(a?.citizenship ?? a?.flag?.alt ?? '').trim() || undefined;
  const code = String(a?.citizenshipCountry?.abbreviation ?? '').trim().toUpperCase() || undefined;
  const flag = a?.flag?.href
    ? String(a.flag.href)
    : code ? `https://a.espncdn.com/i/teamlogos/countries/500/${code.toLowerCase()}.png` : undefined;
  return name || code || flag ? { name, code, flag } : undefined;
}
async function teamPhotos(leagueSlug, teamId) {
  const key = `${leagueSlug}|${teamId}`;
  const hit = rosterPhotoCache.get(key);
  if (hit) return hit;

  const j = await get(`${SITE}/apis/site/v2/sports/soccer/${leagueSlug}/teams/${teamId}/roster`);
  const map = new Map();
  // 응답이 평평한 athletes[] 일 수도, 포지션 그룹(items[]) 으로 묶여 올 수도 있다
  const flat = [];
  for (const a of j?.athletes ?? []) {
    if (Array.isArray(a?.items)) flat.push(...a.items);
    else flat.push(a);
  }
  probeRosterInjuries(key, flat);
  await probeLeagueInjuries(leagueSlug);
  for (const a of flat) {
    const id = String(a?.id ?? '');
    if (!id) continue;
    map.set(id, {
      photo: a?.headshot?.href ? String(a.headshot.href) : undefined,
      // 시즌 포지션(G/D/M/F) — 경기 요약이 자리 약어를 안 줄 때의 대비책이다
      posAbbr: a?.position?.abbreviation ? String(a.position.abbreviation) : undefined,
      age: Number(a?.age) || undefined,
      nat: nationalityOf(a),
    });
  }
  rosterPhotoCache.set(key, map);
  await sleep(150);
  return map;
}

/* ── 위키백과 사진 (ESPN 에 없는 선수 보충) ────────────────
   ESPN 의 축구 헤드샷 보유율이 아주 낮다 — 첼시·레알 로스터를 직접 확인해
   보니 20명 남짓 중 1~3명뿐이고, 주전들도 대부분 404 다. 그래서 ESPN 에
   사진이 없는 선수는 위키백과 대표 이미지로 보충한다.

   ⚠️ 엉뚱한 사람 얼굴이 뜨는 것이 사진이 없는 것보다 나쁘므로 관문을 세 개
   둔다: (1) 문서 설명에 footballer/soccer 가 있어야 하고, (2) 문서 제목이
   선수 이름과 맞아야 하며, (3) SVG 는 버린다(문서에 사진이 없을 때 위키가
   축구공 아이콘을 대표 이미지로 주는 경우가 있다). 셋 중 하나라도 어긋나면
   사진 없이 배지로 둔다. */
const WIKI_UA = 'k-stats-hub/1.0 (https://github.com/ghdqkfvy-sudo/Football_Stats_hub_MS)';
const wikiCache = new Map();

/** 발음기호·문장부호를 걷어낸 비교용 이름 (Vinícius → vinicius) */
const normName = (s) => String(s ?? '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/* ── TheSportsDB 헤드샷 ──────────────────────────────────
 * ESPN 은 축구 선수 사진을 거의 안 준다(음바페조차 없다). TheSportsDB 는
 * 배경을 딴 컷아웃(strCutout)과 인물 사진(strThumb)을 무료로 준다 —
 * 2026-09-17 음바페로 확인:
 *   strCutout .../player/cutout/cxrmkm1788114306.png
 *   strThumb  .../player/thumb/v08cj31778816426.jpg
 *
 * 컷아웃이 없거나 404 인 선수가 많아 HEAD 로 확인하고, 실패하면 썸네일로
 * 내려간다. 이름 검색이라 동명이인이 섞일 수 있어 **축구 선수만** 받는다.
 */
const TSDB_ROOT = 'https://www.thesportsdb.com/api/v1/json';
/* 키는 회차마다 실제로 답하는 것을 고른다(lib/photos.mjs pickTsdbKey).
   TSDB_KEY = 저장소 Secret(유료 키) — 없으면 공개 테스트 키 둘을 차례로 */
const TSDB_KEYS = [process.env.TSDB_KEY, '123', '3'];
const tsdbCache = new Map();

/**
 * 이 주소에 파일이 실제로 있는가.
 *
 * ⚠️ 예전에는 `res.ok` 가 아니면 주소를 버렸다. 그런데 CDN 은 HEAD 를
 * 405/403 으로 막기도 하고 러너에서 네트워크가 한 번 튀기도 한다 —
 * 그때마다 **완벽한 컷아웃 주소를 버리고** 위키 경기 사진으로 내려갔다.
 * 파일이 없다는 확실한 신호(404/410)일 때만 버린다.
 */
async function urlOk(url) {
  if (!url) return false;
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) });
    return urlVerdict(res.status) === 'keep';
  } catch {
    return true;   // 확인 못 했다 ≠ 없다
  }
}

/*
 * ⚠️ 무료 키(`3`)에는 요청 한도가 있다. 예전에는 선수 6명씩 동시에
 * 160번을 몰아쳤고, 그래서 **처음 처리한 레알 마드리드만 사진이 붙고
 * 그 뒤 다섯 팀은 전부 실패**했다(배포된 파일로 확인:
 * real-madrid 25건 / chelsea 6건 / 나머지 0건).
 * 그래서 이 소스만은 한 줄로 세워 간격을 두고 부른다. 계속 막히면
 * 이번 회차는 포기하고 지난 회차 값을 이어받는다 — 회차를 거듭하며
 * 채워지므로 한 번에 다 못 받아도 결국 다 붙는다.
 */
/* 이번 회차에 재검증할 무리 — 매시 한 칸씩 돌아 여섯 시간이면 한 바퀴다
   (판정은 lib/photos.mjs 의 dueForReverify, 테스트 있음) */
const REVERIFY_BUCKETS = 6;
const RUN_BUCKET = Math.floor(Date.now() / 3_600_000) % REVERIFY_BUCKETS;
const dueNow = (id) => dueForReverify(id, RUN_BUCKET, REVERIFY_BUCKETS);

/* maxFailures — 연속이 아니라 **누적** 실패. 중간중간 한 번씩 성공하면 연속
   카운트가 0 으로 돌아가 "느리지만 가끔 되는" 상태에서 끝없이 기다렸다(2026-10-15) */
const tsdbLimit = rateLimiter({ minIntervalMs: 1100, breakAfter: 8, maxFailures: 20 });

/** 응답 상태별 횟수 — 회차 끝에 한 줄로 찍는다(왜 막혔는지 로그만 보고 알 수 있게) */
const tsdbStatus = new Map();
const countStatus = (st) => tsdbStatus.set(st, (tsdbStatus.get(st) ?? 0) + 1);

const tsdbFetch = async (key, path, timeoutMs = PHOTO_TIMEOUT_MS) => {
  try {
    const res = await fetch(`${TSDB_ROOT}/${key}/${path}`, {
      headers: { accept: 'application/json', 'user-agent': 'k-stats-hub-snapshot/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { status: `HTTP ${res.status}`, value: undefined };
    const value = await res.json().catch(() => undefined);
    /* 본문을 받다 끊기거나 JSON 이 아니면(오류 페이지) 못 물어본 것으로 */
    return value === undefined ? { status: 'bad-json', value } : { status: '200', value };
  } catch (e) {
    return { status: String(e?.name ?? 'error'), value: undefined };   // 시간 초과·연결 실패
  }
};

/* 처음 부를 때 한 번만 키를 고른다 — 모든 키가 안 되면 이번 회차는 아예 부르지 않는다
   (예전에는 안 되는 키로 여덟 번을 기다린 뒤에야 포기했다) */
let tsdbKeyPick = null;
let tsdbPicked = null;
function tsdbKey() {
  tsdbKeyPick ??= pickTsdbKey(TSDB_KEYS, async (key) => {
    /* 키 점검 한 번은 넉넉히 기다린다 — 느린 것과 죽은 것을 가르려고
       (2026-10-16 서버 기록: 5초에 두 키 모두 시간 초과) */
    const r = await tsdbFetch(key, 'searchteams.php?t=Arsenal', 15_000);
    const ok = r.status === '200' && Array.isArray(r.value?.teams) && r.value.teams.length > 0;
    return { ok, status: ok ? '200' : r.status === '200' ? 'empty' : r.status };
  }).then((r) => {
    /* 앱의 숨은 갱신 시트가 "수집 서버 결과" 로 보여 준다(meta-slow.json 의 tsdb) */
    tsdbPicked = {
      key: r.key ? maskTsdbKey(r.key) : null,
      tried: r.tried.map((t) => ({ key: maskTsdbKey(t.key), status: t.status })),
    };
    const log = r.tried.map((t) => `${maskTsdbKey(t.key)}: ${t.status}`).join(' · ');
    if (r.key) console.log(`  SportsDB 키 ${maskTsdbKey(r.key)} 사용 (${log})`);
    else note('SportsDB 사진', `답하는 키가 없음 — ${log}`);
    return r.key;
  });
  return tsdbKeyPick;
}

/*
 * 이 키로는 없는 엔드포인트 — 404 가 한 번 나면 그 회차 내내 다시 부르지 않는다.
 * 2026-10-16: 키 123 은 팀 검색(searchteams)에 200 인데, 사진 요청은 404 만 여덟 번
 * 나오고 끊겼다. 무료 키에서 막힌 엔드포인트(팀 전체 로스터로 보인다)를 붙잡고
 * 한도를 다 써 버렸고, 그 뒤 이름 검색까지 가지도 못했다.
 */
const TSDB_GONE = Symbol('tsdb-gone');
const tsdbGone = new Set();
const endpointOf = (path) => path.split('?')[0];

/** 한도를 존중하며 TheSportsDB 를 한 번 부른다
    (막히면 undefined · 이 키로 없는 엔드포인트면 TSDB_GONE) */
async function tsdbGet(path) {
  const key = await tsdbKey();
  if (!key) return undefined;
  const ep = endpointOf(path);
  if (tsdbGone.has(ep)) return TSDB_GONE;
  const v = await tsdbLimit.run(async () => {
    const r = await tsdbFetch(key, path);
    countStatus(`${ep} ${r.status}`);
    if (r.status === 'HTTP 404') {
      if (!tsdbGone.has(ep)) console.log(`  SportsDB ${ep}: 404 — 이 키로는 없는 기능, 이번 회차는 건너뜀`);
      tsdbGone.add(ep);
      return { ok: true, value: TSDB_GONE };   // 한도·장애가 아니다 — 실패로 세지 않는다
    }
    return r.status === '200' ? { ok: true, value: r.value } : { ok: false, value: undefined };   // 429·시간 초과는 실패
  });
  return v;
}

/* ── TheSportsDB 팀 로스터 ────────────────────────────────
 * 이름으로 한 명씩 찾는 것보다 **팀 단위로 한 번 받는 쪽**이 훨씬 낫다.
 *
 *  · 동명이인 위험이 없다 — 팀이 확정된 목록 안에서 찾으므로.
 *    (리스 제임스 자리에 셰필드 웬즈데이 선수 얼굴이 박힌 사고가 이 때문)
 *  · 표기 차이에 강하다 — ESPN "João Pedro" 를 이름 검색은 못 찾지만
 *    첼시 로스터에는 컷아웃까지 있는 João Pedro 가 그대로 들어 있다.
 *  · 요청이 팀당 2번뿐이라 한도에 걸릴 일이 거의 없다.
 *
 * 무료 키는 로스터를 10명 남짓으로 잘라 주므로 전부는 못 덮는다 —
 * 나머지는 이름 검색(소속팀 일치 필수)으로 내려간다.
 */
const tsdbRosterCache = new Map();
function sportsdbRoster(clubName) {
  const key = normName(clubName);
  if (!key) return Promise.resolve([]);
  const hit = tsdbRosterCache.get(key);
  if (hit) return hit;

  const p = (async () => {
    /* undefined = 못 물어봤다(한도·네트워크) · [] = 물어봤는데 없다.
       이 둘을 뭉개면 "확인했고 없다" 로 잘못 읽혀 멀쩡한 사진을 버린다. */
    const t = await tsdbGet(`searchteams.php?t=${encodeURIComponent(clubName)}`);
    if (t === undefined) return undefined;
    /* 팀 검색·로스터가 이 키로 없으면 로스터 없이 — 아래 이름 검색이 맡는다 */
    if (t === TSDB_GONE) return [];
    const id = String(t?.teams?.[0]?.idTeam ?? '');
    if (!id) return [];
    const r = await tsdbGet(`lookup_all_players.php?id=${id}`);
    if (r === undefined) return undefined;
    if (r === TSDB_GONE) return [];
    const list = Array.isArray(r?.player) ? r.player : [];
    if (list.length) console.log(`    TheSportsDB 로스터 ${clubName}: ${list.length}명`);
    return list;
  })();
  /* 실패를 캐시하면 그 회차 내내 같은 팀을 영영 못 받는다 */
  tsdbRosterCache.set(key, p);
  p.then((v) => { if (v === undefined) tsdbRosterCache.delete(key); }).catch(() => {});
  return p;
}

/**
 * TheSportsDB 사진.
 *
 * 답이 **세 가지**다 — 이 구분이 중요하다.
 *   {url,kind} : 찾았다
 *   null       : 확인했고, 지금 규칙으로는 쓸 만한 후보가 없다
 *   undefined  : 확인하지 못했다 (한도·네트워크)
 *
 * ⚠️ 왜 구분하는가: 예전의 느슨한 규칙이 박아 둔 **틀린 사진**을 걷어내야
 * 하는데, 이어받기(betterPhoto)는 등급만 보므로 컷아웃이면 무엇이든
 * 영원히 남는다. 실제로 리스 제임스 자리의 남의 얼굴이 규칙을 고친 뒤에도
 * 그대로였다. "확인했는데 없다(null)" 일 때만 이어받은 TheSportsDB 사진을
 * 의심해 버린다 — 한도에 걸려 확인조차 못 한 회차(undefined)에 멀쩡한
 * 사진을 날리면 안 되기 때문이다.
 *
 * @returns {Promise<{url:string, kind:'cutout'|'thumb'}|null|undefined>}
 */
function sportsdbPhoto(name, club, age, { have = null, reverify = false } = {}) {
  const key = `${normName(name)}|${normName(club)}|${age ?? ''}`;
  if (!normName(name)) return Promise.resolve(undefined);
  if (tsdbCache.has(key)) return tsdbCache.get(key);

  const p = (async () => {
    /* 1순위 — 팀 로스터. 팀이 확정돼 있어 동명이인 위험이 없다.
       (무료 키는 10명 남짓만 준다 — 나머지는 이름 검색으로) */
    const roster = await sportsdbRoster(club);
    if (roster === undefined) return undefined;          // 한도 — 확인 못 함
    let hit = matchInRoster(roster, name, normName, age);

    let searched = null;
    if (!hit) {
      /*
       * 이름 검색은 **선수 한 명당 요청 한 번**이다. 무료 키의 예산은
       * 여기서 다 탄다 — 7팀 × 28명이면 190번이고, 그 훨씬 전에 한도에
       * 걸려 뒤쪽 팀은 통째로 위키로 떨어진다(레알만 컷아웃이던 이유).
       *
       * 이미 컷아웃/썸네일을 들고 있는 선수에게는 쓰지 않는다. 그 예산은
       * **사진이 없는 선수**에게 가야 한다. 다만 오답(리스 제임스 자리의
       * 남의 얼굴)을 걷어낼 길은 남겨야 하므로, 회차마다 일부만 재검증한다.
       */
      if (have && !reverify) return undefined;           // 이번 회차는 건드리지 않는다
      searched = await tsdbGet(`searchplayers.php?p=${encodeURIComponent(name)}`);
      /* 한도 — 확인 못 함. 이름 검색까지 없는 키면 그것도 "확인 못 함" 이다 —
         "없다" 로 읽으면 지난 회차 컷아웃을 버린다(choosePhoto) */
      if (searched === undefined || searched === TSDB_GONE) return undefined;
      /* 2순위 — 이름 검색. 소속팀과 나이가 맞는 후보만 받는다. */
      hit = pickSportsdbPlayer(searched?.player, club, normName, age);
    }
    if (!hit) return null;                                // 확인했고 없다

    const cand = photoFromSportsdb(hit);
    if (!cand) return null;
    if (await urlOk(cand.url)) return cand;
    /* 컷아웃이 404 면 썸네일이라도 */
    const thumb = String(hit?.strThumb ?? '');
    if (cand.kind === 'cutout' && thumb && await urlOk(thumb)) return { url: thumb, kind: 'thumb' };
    return null;
  })();
  tsdbCache.set(key, p);
  return p;
}

/* ── ESPN 헤드샷 ─────────────────────────────────────────
 * ESPN 은 축구 선수 사진을 **일부에게만** 준다. 2026-09-16 에 다시 확인했다:
 *  · 팀 로스터(/teams/{id}/roster) 의 headshot.href — 있는 선수만 나온다
 *  · core 선수 객체 / 선수 프로필(common/v3) / 검색(search/v2) — 사진 필드 없음
 *  · ESPN 웹의 선수 페이지(음바페) 자체에도 사진이 없음
 * 즉 "더 뒤지면 나온다" 가 아니라 원본에 없다.
 *
 * 다만 있는 선수의 주소는 예외 없이 이 관용 형식이었다
 * (213248 뒴프리스 · 304871 에메하 · 353951 하토).
 * 로스터가 안 알려 준 선수도 실제로는 파일이 있을 수 있으므로,
 * **HEAD 로 한 번 찔러 보고 있으면** 위키백과보다 먼저 쓴다.
 */
const ESPN_HS = (id) => `https://a.espncdn.com/i/headshots/soccer/players/full/${id}.png`;
const hsCache = new Map();
function espnHeadshot(id) {
  const key = String(id);
  if (hsCache.has(key)) return hsCache.get(key);
  const p = (async () => {
    try {
      const res = await fetch(ESPN_HS(key), { method: 'HEAD', signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) });
      return res.ok ? ESPN_HS(key) : undefined;
    } catch {
      return undefined;
    }
  })();
  hsCache.set(key, p);
  return p;
}

/**
 * 위키백과 대표 이미지.
 *
 * ⚠️ 여기에도 TheSportsDB 와 **똑같은 동명이인 함정**이 있다. "Reece James"
 * 를 검색하면 첫 결과가 `Reece James (footballer, born 1993)`(셰필드
 * 웬즈데이)이고 첼시의 1999년생은 두 번째다. 예전 코드는 "축구 선수이고
 * 이름이 맞으면 첫 번째" 라서 매번 1993년생을 집었다 — TheSportsDB 만
 * 고쳐서는 같은 얼굴이 위키 경로로 다시 들어온다.
 *
 * 문서 설명에 `(born 1999)` 처럼 생년이 들어 있으므로 ESPN 이 준 나이와
 * 대조한다. 나이를 아는데 맞는 후보가 하나도 없으면 **사진을 포기한다**.
 */
/* ── SofaScore 선수 ID (위키데이터) ─────────────────────
 * 사진 1순위(2026-10-16 사용자 결정): SofaScore → 받아 둔 컷아웃 → ESPN → 위키.
 * 수집기는 ID 만 찾고, 사진 주소는 앱이 ID 로 만든다(lib/sofascore.mjs 설명 참고).
 * 찾은 ID 는 sofascore-ids.json 에 남겨 선수당 한 번만 찾는다 — 못 찾은 선수는 7일 뒤 다시.
 * 지금 사진(photo · photoKind)은 그대로 둔다 — SofaScore 이미지가 안 뜰 때의 2순위다.
 */
const WD_API = 'https://www.wikidata.org/w/api.php';
/* 위키데이터는 한꺼번에 몰아치면 막는다(2026-10-16 회차가 중간에 끊겼다) — 간격을 넉넉히,
   그리고 한 회차에 새로 찾는 선수 수를 묶어 둔다. 밀린 선수는 다음 회차가 이어서 찾는다 */
const ssLimit = rateLimiter({ minIntervalMs: 450, breakAfter: 6, maxFailures: 30 });
const SS_MAX_LOOKUPS = 150;
const ssStats = { known: 0, found: 0, missing: 0, failed: 0, deferred: 0 };
let ssLookups = 0;

/** main 에 올라가 있는 최신 ID 기록 — 겹친 회차가 오래된 체크아웃에서 시작해도 잃지 않게 */
async function publishedSsMap() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return {};
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/main/web/public/data/sofascore-ids.json`, {
      headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? ((await res.json())?.ids ?? {}) : {};
  } catch { return {}; }
}
let ssMapP = null;
function sofascoreMap() {
  ssMapP ??= Promise.all([
    readFile(join(OUT, 'sofascore-ids.json'), 'utf8').then((t) => JSON.parse(t)?.ids ?? {}).catch(() => ({})),
    publishedSsMap(),
  ]).then(([local, published]) => mergeIdMaps(local, published));
  return ssMapP;
}
const wdGet = (params) => ssLimit.run(async () => {
  try {
    const q = new URLSearchParams({ format: 'json', ...params });
    const res = await fetch(`${WD_API}?${q}`, {
      headers: { accept: 'application/json', 'user-agent': WIKI_UA },
      signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, value: undefined };
    const value = await res.json().catch(() => undefined);
    return value === undefined ? { ok: false, value } : { ok: true, value };
  } catch { return { ok: false, value: undefined }; }
});

/** 그 선수의 SofaScore ID — 확인 못 하면 undefined(기록을 바꾸지 않는다) · 없으면 null */
async function lookupSofascore(name, age) {
  if (!normName(name)) return null;
  /* 결과는 넉넉히 받는다 — 흔한 이름은 동명이인이 앞을 채운다(빅토르 무뇨즈 2003년생은 9번째였다) */
  for (const q of searchNames(name, normName)) {
    const s = await wdGet({ action: 'wbsearchentities', type: 'item', language: 'en', limit: '20', search: q });
    if (s === undefined) return undefined;
    const ids = footballerIds(s?.search);
    if (!ids.length) continue;
    const e = await wdGet({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims' });
    if (e === undefined) return undefined;
    const hit = pickSofascore(ids, e?.entities, age);
    if (hit) return hit;
  }
  return null;
}

/**
 * 선수 목록에 sofascoreId 를 붙인다 — list: [{ id, name, age, target }] (target 에 값을 쓴다).
 * 기록(sofascore-ids.json)에 있으면 그대로, 없거나 다시 볼 때가 된 선수만 찾는다.
 */
async function attachSofascore(list) {
  const map = await sofascoreMap();
  await pool(list, 3, async ({ id, name, age, target }) => {
    const key = String(id);
    let entry = map[key];
    if (needsLookup(entry) && !ssLimit.broken && ssLookups >= SS_MAX_LOOKUPS) ssStats.deferred++;
    else if (needsLookup(entry) && !ssLimit.broken) {
      ssLookups++;
      const r = await lookupSofascore(name, age);
      if (r === undefined) ssStats.failed++;
      else {
        entry = { ss: r?.ss ?? null, qid: r?.qid ?? null, name, at: new Date().toISOString() };
        map[key] = entry;
        if (r) ssStats.found++; else ssStats.missing++;
      }
    } else if (entry?.ss) ssStats.known++;
    if (entry?.ss) target.sofascoreId = entry.ss;
  });
}

/* ── FotMob 평점 — 코리안리거 · Future (2026-10-18) ─────
 * 선수마다 FotMob ID 를 검색(search/suggest)으로 한 번 찾아 fotmob-ids.json 에 남기고
 * (못 찾은 선수는 7일 뒤 다시), 선수 API(playerData) 에서 시즌 평균 · 최근 경기 평점을 받는다.
 * FotMob 이 답하지 않으면 지난 회차 값을 그대로 둔다.
 */
const FM_RETRY_MS = 7 * 86_400_000;
/* 이름 검색이 틀렸거나 못 찾은 선수 — FotMob 소속팀 스쿼드에서 확인한 ID (2026-12-23).
   이재성은 동명이인(충남아산 1988년생)에 이어져 평점이 비어 있었고, 사르는 FotMob 이름이 "Pape Sarr" 다 */
const FM_ID_FIX = { 134103: '523749', 297337: '1107280' };
let fmIdsP = null;
const fotmobIds = () => (fmIdsP ??= readFile(join(OUT, 'fotmob-ids.json'), 'utf8').then((t) => JSON.parse(t)?.ids ?? {}).catch(() => ({})));
async function prevRatings(fileName) {
  try {
    const j = JSON.parse(await readFile(join(OUT, fileName), 'utf8'));
    return new Map((j?.players ?? []).map((p) => [String(p.id), {
      rating: p.rating,
      byEvent: new Map((p.recent ?? []).filter((g) => g?.rating && g?.eventId).map((g) => [String(g.eventId), g.rating])),
    }]));
  } catch { return new Map(); }
}
async function attachFotmobRatings(players, fileName) {
  const ids = await fotmobIds();
  const prev = await prevRatings(fileName);
  const seasonStart = Date.UTC(SEASON, 6, 1);
  let got = 0;
  const carry = (p) => {
    const old = prev.get(String(p.id));
    if (!old) return;
    if (old.rating) p.rating = old.rating;
    for (const g of p.recent ?? []) if (!g.rating && g.eventId && old.byEvent.has(String(g.eventId))) g.rating = old.byEvent.get(String(g.eventId));
  };
  for (const p of players) {
    const key = String(p.id);
    if (FM_ID_FIX[key] && ids[key]?.fm !== FM_ID_FIX[key]) ids[key] = { fm: FM_ID_FIX[key], name: p.name, at: new Date().toISOString() };
    let e = ids[key];
    if (!e?.fm && !(e && Date.now() - Date.parse(e.at ?? '') < FM_RETRY_MS)) {
      let fm = null;
      try {
        for (const term of searchTerms(p.name)) {
          fm = pickSearchPlayer(await fotmobJson(`search/suggest?hits=8&lang=en&term=${encodeURIComponent(term)}`), p.name, p.club);
          await sleep(150);
          if (fm) break;
        }
        e = ids[key] = { fm, name: p.name, at: new Date().toISOString() };
      } catch { /* 검색 실패 — 다음 회차에 다시 */ }
    }
    if (!e?.fm) { carry(p); continue; }
    try {
      const pd = await fotmobJson(`playerData?id=${e.fm}`);
      const rows = recentRatings(pd);
      const sr = seasonRating(pd, seasonStart);
      if (sr) p.rating = sr;
      for (const g of p.recent ?? []) { const r = ratingAt(g.date, rows); if (r) g.rating = r; }
      carry(p);    // 이번에 못 받은 칸만 지난 값으로
      got++;
    } catch { carry(p); }
    await sleep(150);
  }
  await save('fotmob-ids.json', { format: 1, ids, updatedAt: new Date().toISOString() });
  console.log(`    FotMob 평점(${fileName}): ${got}/${players.length}명`);
}

async function wikipediaPhoto(name, age) {
  const want = normName(name);
  if (!want) return undefined;
  const key = `${want}|${age ?? ''}`;
  if (wikiCache.has(key)) return wikiCache.get(key);

  let out;
  try {
    const url = 'https://en.wikipedia.org/w/api.php?action=query&format=json'
      + '&generator=search&gsrlimit=5&gsrsearch=' + encodeURIComponent(`${name} footballer`)
      + '&prop=pageimages|description&piprop=thumbnail|original&pithumbsize=250';
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': WIKI_UA },
      signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
    });
    if (res.ok) {
      const j = await res.json();
      const ok = [];
      for (const p of Object.values(j?.query?.pages ?? {})) {
        const src = p?.thumbnail?.source;
        if (!src || /\.svg(\?|$)/i.test(src)) continue;
        /*
         * ⚠️ 세로로 긴 사진은 버린다.
         *
         * 위키 대표 이미지는 얼굴 사진이 아니라 **경기 중 전신 사진**일 때가
         * 많다. 웨슬리 포파나가 그랬다 — 542×1164(2.15:1) 짜리 2022년 레스터
         * 경기 사진이라, 원형 아바타로 잘라 놓으면 얼굴이 거의 남지 않아
         * "전혀 다른 사람" 으로 보인다. 사람이 아니라 사진이 문제였다.
         * 알아볼 수 없는 사진을 박느니 이름 배지로 두는 편이 낫다.
         */
        const ow = Number(p?.original?.width) || 0;
        const oh = Number(p?.original?.height) || 0;
        if (ow && oh && oh / ow > 1.8) continue;
        const desc = String(p?.description ?? '');
        if (!/footballer|football|soccer/i.test(desc)) continue;
        const title = normName(p?.title);
        const sameName = title === want
          || want.split(' ').filter((t) => t.length > 1).every((t) => title.includes(t));
        if (!sameName) continue;
        ok.push({ src: String(src), born: birthYearOf(desc), index: Number(p?.index ?? 99) });
      }
      ok.sort((a, b) => a.index - b.index);   // 검색 순위 순

      if (age) {
        /* 나이를 안다 — 생년이 맞는 문서만 쓴다. 없으면 포기한다.
           (생년을 안 적은 문서도 후보에서 빠진다 — 확인할 수 없으면
            엉뚱한 얼굴을 박느니 배지로 두는 편이 낫다) */
        out = ok.find((x) => x.born && plausibleBirthYear(x.born, age))?.src;
      } else {
        out = ok[0]?.src;
      }
    }
  } catch { /* 실패해도 배지로 떨어질 뿐이라 조용히 넘어간다 */ }

  wikiCache.set(key, out);
  await sleep(200);
  return out;
}

/**
 * 이전 스냅샷에서 선수별 사진을 이어받는다.
 *
 * 주소만이 아니라 **출처 등급**(photoKind)도 같이 들고 온다. 등급이 없으면
 * 주소로 되짚는다. 이게 있어야 "위키 경기 사진이 한 번 박히면 영원히
 * 남는" 문제를 끊을 수 있다 — 나중에 컷아웃을 받으면 올라간다.
 */
async function loadPrevPhotos(fileName) {
  const map = new Map();
  const put = (id, url, kind) => {
    if (!url) return;
    map.set(String(id), { url: canonicalPhotoUrl(url), kind: kind ?? kindFromUrl(url) });
  };
  let text = null;
  try {
    text = await readFile(join(OUT, fileName), 'utf8');
  } catch { return map; }                      // 첫 실행 — 이어받을 것이 없다

  try {
    const json = JSON.parse(text);
    for (const [id, a] of Object.entries(json?.athletes ?? {})) put(id, a?.photo, a?.photoKind);
    for (const p of json?.players ?? []) put(p?.id, p?.photo, p?.photoKind);
  } catch (e) {
    /*
     * ⚠️ 파일은 있는데 읽히지 않는다. 예전에는 이것을 "첫 실행" 과 똑같이
     * 조용히 넘겼고, 그 대가가 컸다 — 2026-09-23 새벽 봇이 병합 충돌
     * 마커를 박아 넣자 다음 회차가 **이어받을 사진을 하나도 못 읽고**
     * 전부 처음부터 받으려 들었다. TheSportsDB 무료 키가 한 회차에 7팀을
     * 감당하지 못하므로 레알·첼시만 컷아웃을 받고 나머지 네 팀은 통째로
     * 위키 사진으로 떨어졌다. 조용히 넘어갈 일이 아니다.
     */
    note(`${fileName}: 지난 회차 사진을 읽지 못했다 (${String(e).split('\n')[0]}) — 이번 회차는 이어받기 없이 간다`);
  }
  return map;
}

/** 같은 파일을 두 번 읽지 않는다 (팀 순서 계산 + 본 루프) */
const prevPhotoCache = new Map();
function prevPhotos(fileName) {
  let hit = prevPhotoCache.get(fileName);
  if (!hit) { hit = loadPrevPhotos(fileName); prevPhotoCache.set(fileName, hit); }
  return hit;
}

/*
 * 팀을 **사진이 부족한 순**으로 돌린다.
 *
 * TheSportsDB 무료 키는 한 회차에 두 팀 남짓밖에 감당하지 못한다. 순서가
 * 고정이면 늘 맨 앞 팀(레알)이 예산을 다 쓰고 뒤쪽 팀은 차례가 오지 않는다
 * — "레알마드리드만 헤드샷이 뜬다" 가 그것이다. 회로 차단과 이어받기로
 * 버티게는 했지만, **공평하게** 만들지는 못했다.
 *
 * 지난 회차 파일에서 아직 TheSportsDB 사진이 아닌 선수를 세어, 많이 빈
 * 팀부터 돈다. 회차를 거듭하면 고르게 채워지고 다 찬 팀은 뒤로 밀린다.
 */
async function teamsByPhotoNeed(teams) {
  const prev = new Map();
  for (const t of teams) prev.set(t.slug, await prevPhotos(`squad-${t.slug}.json`));
  /* 정렬 규칙은 lib/photos.mjs 에 있다 (순수 함수 · 테스트 있음) */
  const { order, need } = photoNeedOrder(teams, (slug) => prev.get(slug));
  console.log(
    '  사진 보충 순서: ' +
      order.map((t) => `${t.slug}(${need.get(t.slug) === Infinity ? '신규' : need.get(t.slug)})`).join(' · '),
  );
  return order;
}

/* ── 선수 시즌 누적 출전 시간 ─────────────────────────────
   경기별 교체 시각(subbedIn/OutAtMinute) 필드명이 검증되지 않아 대부분
   비어 오고, 그러면 출전시간이 "경기수 × 90분"으로 어림된다(web/src/lib/
   squad.ts 참고). ESPN 선수 시즌 통계(/athletes/{id}/statistics)의
   실제 누적값(minutes/timePlayed)은 코리안리거 집계에서 이미 검증된
   값이라, 있으면 그걸로 총 출전시간을 덮어쓴다. */
async function athleteSeasonMinutes(leagueSlug, id) {
  const j = await get(
    `${CORE}/v2/sports/soccer/leagues/${leagueSlug}/seasons/${SEASON}/types/1/athletes/${id}/statistics`,
  );
  const cats = j?.splits?.categories ?? [];
  const val = (name) => {
    for (const c of cats) {
      const hit = (c?.stats ?? []).find((x) => x?.name === name);
      if (hit) return Number(hit.value) || 0;
    }
    return 0;
  };
  const minutes = val('minutes') || val('timePlayed') || 0;
  return minutes > 0 ? minutes : null;
}

/*
 * 이어받기 캐시의 버전.
 *
 * ⚠️ 이 값을 올리면 예전 스냅샷의 __goals 를 전부 버리고 다시 받는다.
 * 실제로 한 번 크게 당했다: core `/plays` 로 받던 시절의 코드가 팀·선수를
 * $ref 로만 주는 응답을 파싱해서 `teamId:""`, `scorer:"—"` 같은 쓰레기를
 * 만들어 놨는데, "이미 __goals 가 있으니 건너뛴다"는 이어받기 규칙 때문에
 * 파서를 고친 뒤에도 그 값이 영원히 살아남았다. 그래서 (1) 소스가 바뀌면
 * 버전을 올리고 (2) 이어받을 때 값이 멀쩡한지도 검사한다.
 */
const GOALS_SOURCE = 'scoreboard-v3';

/** 득점 한 건이 쓸 만한 값인지 — 팀과 득점자가 실제로 들어 있어야 한다 */
const goalLooksValid = (g) =>
  !!g && typeof g === 'object' && String(g.teamId ?? '') !== '' && String(g.scorer ?? '') !== '—';

/** 이전 스냅샷에서 이벤트별 __goals 를 이어받는다 — 종료된 경기의 득점
    기록은 바뀌지 않으므로 한 번 제대로 뜬 경기는 다시 뜨지 않는다. */
async function prevGoalsMap(fileName) {
  const map = new Map();
  try {
    const raw = await readFile(join(OUT, fileName), 'utf8');
    const json = JSON.parse(raw);

    // 다른 소스로 만들어진 파일이면 통째로 버리고 새로 받는다
    if (json?.goalsSource !== GOALS_SOURCE) return map;

    const assistsOk = json?.assistsSource === ASSISTS_SOURCE;
    for (const ev of json?.events ?? []) {
      const c = ev?.competitions?.[0];
      const g = c?.__goals;
      // 빈 배열(0-0)은 그대로 인정하되, 값이 있으면 전부 멀쩡해야 이어받는다
      if (Array.isArray(g) && g.every(goalLooksValid)) {
        map.set(String(ev.id), { goals: g, assists: assistsOk && c.__assists === true });
      }
    }
  } catch { /* 첫 실행 — 이어받을 이전 파일이 없다 */ }
  return map;
}

/** 종료된 경기들에 득점 상세를 채운다(이어받거나, 없으면 스코어보드에서). */
async function enrichGoals(events, defaultLeague, prevMap) {
  /* 스코어보드는 (대회, 날짜) 단위라 여러 경기가 같은 응답을 나눠 쓴다.
     아래 루프가 순서대로 물어보면 날짜 수만큼 왕복을 기다리게 되므로,
     필요한 날짜를 먼저 모아 동시에 받아 캐시를 채워 둔다. */
  const warm = new Map();
  for (const ev of events) {
    const c = ev?.competitions?.[0];
    if (!c || c?.status?.type?.completed !== true) continue;
    if (prevMap.get(String(ev.id))) continue;
    const lg = ev?.league?.slug ?? ev?.season?.slug ?? defaultLeague;
    const d = ymd(ev?.date);
    if (lg && d) warm.set(`${lg}|${d}`, [lg, d]);
  }
  if (warm.size) await pool([...warm.values()], 6, ([lg, d]) => scoreboardGoals(lg, d));

  let fetched = 0;
  let missed = 0;
  for (const ev of events) {
    const c = ev?.competitions?.[0];
    if (!c || c?.status?.type?.completed !== true) continue;
    const id = String(ev.id);
    const cached = prevMap.get(id);
    if (cached) {
      c.__goals = cached.goals;
      if (cached.assists) c.__assists = true;
      continue;
    }

    const lg = ev?.league?.slug ?? ev?.season?.slug ?? defaultLeague;
    const base = ymd(ev?.date);
    if (!lg || !base) continue;

    /* 스코어보드의 날짜 구분은 UTC 와 한 칸 어긋날 수 있다(미국 기준).
       그래서 당일 → 전날 → 다음날 순으로 찾아본다. 날짜별 응답은
       캐시되므로 같은 날짜를 두 번 받지 않는다. */
    let found = false;
    for (const d of [base, shiftDay(base, -1), shiftDay(base, 1)]) {
      const map = await scoreboardGoals(lg, d);
      if (map.has(id)) {
        c.__goals = map.get(id);
        fetched++;
        found = true;
        break;
      }
    }
    if (!found) missed++;
  }
  if (fetched) console.log(`    득점 상세 신규 ${fetched}경기`);
  if (missed) console.log(`    득점 상세 못 찾음 ${missed}경기 (다음 실행에서 재시도)`);
}

/* ── 골마다 도움 (core /plays) ─────────────────────────────
 * 오랫동안 "ESPN 은 이 골의 도움을 안 준다" 고 적어 두고 시간으로 추론했다.
 * **틀렸다.** core `/plays` 의 득점 play 는 participants 를 두 개 준다:
 *
 *   "participants": [
 *     { "order": 1, "type": "scorer",   "athlete": { "$ref": ".../athletes/291281?..." } },
 *     { "order": 2, "type": "assister", "athlete": { "$ref": ".../athletes/252107?..." } }
 *   ]
 *   "text": "Goal! Real Madrid 3, Rayo Vallecano 0. Jude Bellingham (Real Madrid)
 *            right footed shot from the centre of the box... Assisted by Vinícius Júnior."
 *
 * (2026-09-12 esp.1 401882880 35' 벨링엄 골로 실측. eng.league_cup 401908127
 *  에서도 같은 엔드포인트가 살아 있다 — count 1570.)
 *
 * 선수 이름은 $ref 안에 없지만 `text` 의 "Assisted by …" 에 그대로 있고,
 * id 는 $ref URL 에서 뽑을 수 있다. 그래서 추론이 아니라 **API 가 준 값**
 * 으로 골↔도움을 잇는다 — 대회·팀을 가리지 않고, 상대 팀 골까지.
 *
 * 값이 비싸다(경기당 1,400~1,600 play, 1,000개씩 2페이지). 그래서
 *  · 팀 일정 파일에만 적용한다(리그 전체 380경기에는 쓰지 않는다)
 *  · 끝난 경기는 한 번만 받고 `__assists` 표시를 이어받는다
 *  · 한 회차에 받을 경기 수를 제한해 여러 번에 걸쳐 채운다
 */
const ASSISTS_SOURCE = 'core-plays-v1';

/* "Assisted by Vinícius Júnior." / "… with a cross." / "… following a fast break."
   앞쪽 이름만 떼어 낸다. 이름에 마침표가 든 선수(J. 같은 이니셜)는 없다고
   봐도 되지만, 혹시 몰라 수식어 접속사도 함께 끊는다. */
const ASSIST_RE = /Assisted by\s+([^.]+?)(?:\s+with\s|\s+following\s|\s+after\s|\s+from\s|\.|$)/;

async function corePlayAssists(leagueSlug, eventId) {
  const out = [];
  let page = 1;
  let pageCount = 1;
  let ok = false;               // 응답을 한 번이라도 제대로 받았는가
  while (page <= pageCount && page <= 4) {
    const j = await get(
      `${CORE}/v2/sports/soccer/leagues/${leagueSlug}/events/${eventId}/competitions/${eventId}/plays?limit=1000&page=${page}`,
    );
    if (!j) break;
    ok = true;
    pageCount = Number(j.pageCount) || 1;
    for (const p of j.items ?? []) {
      if (p?.scoringPlay !== true) continue;
      // 승부차기는 득점 기록이 아니다 (연장은 4피리어드까지)
      if (Number(p?.period?.number) > 4) continue;
      const parts = Array.isArray(p.participants) ? p.participants : [];
      const a = parts.find((x) => String(x?.type ?? '').toLowerCase() === 'assister');
      if (!a) continue;
      const id = String(a?.athlete?.$ref ?? '').match(/athletes\/(\d+)/)?.[1];
      const name = (String(p?.text ?? '').match(ASSIST_RE)?.[1] ?? '').trim();
      if (!name && !id) continue;
      const sc = parts.find((x) => String(x?.type ?? '').toLowerCase() === 'scorer');
      const cv = Number(p?.clock?.value);
      out.push({
        clockValue: Number.isFinite(cv) ? cv : undefined,
        minute: parseInt(String(p?.clock?.displayValue ?? '').match(/(\d+)/)?.[1] ?? '0', 10),
        scorerId: String(sc?.athlete?.$ref ?? '').match(/athletes\/(\d+)/)?.[1],
        assist: name || undefined,
        assistId: id,
      });
    }
    page++;
    await sleep(120);
  }
  // 한 페이지도 못 받았으면 "도움 없음" 이 아니라 "모름" 이다 — 구분해서 돌려준다
  return ok ? out : null;
}

/** 종료 경기의 __goals 에 도움을 붙인다 */
async function enrichAssists(events, defaultLeague, budget = 12) {
  const todo = [];
  for (const ev of events) {
    const c = ev?.competitions?.[0];
    if (!c || c?.status?.type?.completed !== true) continue;
    if (c.__assists === true) continue;           // 이미 한 번 받아 본 경기

    const goals = Array.isArray(c.__goals) ? c.__goals : [];
    // PK·자책골에는 도움이 없다 — 그것만 남았으면 받을 이유가 없다
    const need = goals.some((g) => !g.ownGoal && !g.penalty && !g.assist);
    if (!need) { c.__assists = true; continue; }
    if (todo.length >= budget) break;
    todo.push(ev);
  }
  if (!todo.length) return;

  let fetched = 0;
  let none = 0;
  // 응답이 커서(경기당 1,400~1,600 play) 동시 3개까지만
  await pool(todo, 3, async (ev) => {
    const c = ev.competitions[0];
    const goals = Array.isArray(c.__goals) ? c.__goals : [];
    const lg = ev?.league?.slug ?? ev?.season?.slug ?? defaultLeague;
    if (!lg) return;

    const list = await corePlayAssists(lg, String(ev.id));
    fetched++;
    // 응답 자체를 못 받았으면 표시하지 않는다 — 다음 회차에 다시 시도한다
    if (list === null) return;
    let hits = 0;
    for (const a of list) {
      /* 시계 초값이 있으면 그것으로, 없으면 분+득점자 id 로 같은 골을 찾는다 */
      let g = a.clockValue !== undefined
        ? goals.find((x) => Number(x.clockValue) === a.clockValue)
        : undefined;
      if (!g && a.scorerId) g = goals.find((x) => x.scorerId === a.scorerId && Math.abs(x.minute - a.minute) <= 1);
      if (!g) g = goals.find((x) => x.minute === a.minute && !x.assist);
      if (!g || g.assist) continue;
      g.assist = a.assist;
      g.assistId = a.assistId;
      hits++;
    }
    c.__assists = true;
    if (!hits) none++;
  });
  if (fetched) console.log(`    도움 매칭 신규 ${fetched}경기 (매칭 0건 ${none})`);
}

/* ── 다음 경기 미리보기 (폼 + 상대전적) ─────────────────
 * "다음 경기" 화면에서 정작 궁금한 건 두 가지다 —
 * 두 팀이 요즘 어떤가(최근 5경기), 그리고 서로 만나면 어땠나(상대전적).
 *
 * 최근 5경기는 만들 필요가 없다. 경기 요약이 `lastFiveGames` 로
 * **양 팀 것을 한 번에** 준다(아직 안 치른 경기의 요약에도 들어 있다).
 * 상대전적은 우리 팀의 이번 시즌 일정 + 지난 시즌 일정에서 추린다.
 */
function compactGame(ev, teamId) {
  const c = ev?.competitions?.[0];
  const cs = c?.competitors ?? [];
  const h = cs.find((x) => x?.homeAway === 'home');
  const a = cs.find((x) => x?.homeAway === 'away');
  if (!h || !a) return null;
  const num = (v) => {
    const n = Number(v?.score?.displayValue ?? v?.score);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    id: String(ev.id),
    date: String(ev.date ?? ''),
    competition: String(ev?.league?.slug ?? ev?.season?.slug ?? ''),
    homeId: String(h?.team?.id ?? ''),
    awayId: String(a?.team?.id ?? ''),
    homeAbbr: String(h?.team?.abbreviation ?? ''),
    awayAbbr: String(a?.team?.abbreviation ?? ''),
    homeScore: num(h),
    awayScore: num(a),
    done: c?.status?.type?.completed === true,
    teamId,
  };
}

/**
 * 지난 시즌(들) 일정 — 상대전적에만 쓴다.
 *
 * 클럽은 한 시즌이면 충분하다(리그에서 해마다 두 번씩 만난다). 국가대표는
 * 한 상대를 몇 년에 한 번 만나므로 지난 시즌만 보면 거의 항상 0경기다 —
 * 그래서 여러 해를 거슬러 올라가 **역대 전적**으로 본다.
 */
async function prevSeasonGames(teamId, seasons = 1) {
  const years = Array.from({ length: seasons }, (_, i) => SEASON - 1 - i);
  const lists = await pool(years, 4, async (y) => {
    const j = await get(
      `${SITE_WEB}/apis/site/v2/sports/soccer/all/teams/${teamId}/schedule?season=${y}`,
    );
    return (j?.events ?? []).map((ev) => compactGame(ev, teamId)).filter((g) => g && g.done);
  });
  return lists.flat().filter(Boolean);
}

async function nextMatchPreview(events, teamId, national = false) {
  const upcoming = events
    .filter((e) => e?.competitions?.[0]?.status?.type?.completed !== true)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
  if (!upcoming) return undefined;

  const c = upcoming.competitions[0];
  const opp = (c?.competitors ?? []).find((x) => String(x?.team?.id ?? '') !== teamId);
  const oppId = String(opp?.team?.id ?? '');
  const lg = upcoming?.league?.slug ?? upcoming?.season?.slug ?? '';

  const [sum, older] = await Promise.all([
    lg ? get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/summary?event=${upcoming.id}`) : null,
    /* 클럽은 지난 두 시즌 + 이번 시즌 = 최근 세 시즌.
       한 시즌만 보면 리그에서 두 번 만난 기록뿐이라 "요즘 이 상대에게
       어떤가" 를 읽기에 표본이 너무 얇았다. */
    prevSeasonGames(teamId, national ? 12 : 2),
  ]);

  /* lastFiveGames 는 [{team:{id}, events:[…]}, …] 형태다 — 팀별로 나눠 담는다 */
  const lastFive = {};
  for (const blk of sum?.lastFiveGames ?? []) {
    const tid = String(blk?.team?.id ?? '');
    if (!tid) continue;
    lastFive[tid] = (blk?.events ?? []).map((g) => ({
      date: String(g?.gameDate ?? ''),
      score: String(g?.score ?? ''),
      result: String(g?.gameResult ?? '').toUpperCase().slice(0, 1),   // W / L / D
      atVs: String(g?.atVs ?? ''),
      opponent: String(g?.opponent?.abbreviation ?? g?.opponent?.displayName ?? ''),
      opponentId: String(g?.opponent?.id ?? ''),
      opponentName: String(g?.opponent?.displayName ?? ''),
      opponentLogo: String(g?.opponentLogo ?? g?.opponent?.logo ?? ''),
      competition: String(g?.competitionName ?? ''),
    }));
  }

  /*
   * 상대전적 = 이번 시즌(이미 손에 있는 일정) + 지난 시즌들 + ESPN 의 시리즈.
   *
   * 앞의 두 개만 쓰던 때, 국가대표는 거의 항상 0경기였다. 한 상대를 십수 년에
   * 한 번 만나기 때문이다 — 한국-에콰도르는 마지막이 2010년이라 13시즌을
   * 거슬러 올라가도 안 잡혔고, 화면 오른쪽 상대전적 칸이 통째로 비었다.
   * ESPN 요약의 `seasonseries` 는 그 경기를 알고 있다("KOR leads series 1-0").
   *
   * 순서에 뜻이 있다: 일정에서 온 경기가 **대회 이름을 갖고 있으므로** 앞에
   * 두고, 시리즈는 일정에 없는 옛 경기만 보태게 뒤에 둔다.
   */
  const thisSeason = events
    .map((ev) => compactGame(ev, teamId))
    .filter((g) => g && g.done);
  const fromSchedule = [...older, ...thisSeason]
    .filter((g) => g.homeId === oppId || g.awayId === oppId);
  const h2h = mergeH2H(fromSchedule, seriesGames(sum));
  const seasons = national ? 13 : 3;

  /* 라벨은 **실제로 보여 주는 것**에서 나와야 한다. 우리가 뒤진 시즌 창보다
     오래된 경기가 하나라도 섞였으면(= 시리즈가 주워 온 것) '역대' 고,
     아니면 '최근 n시즌' 이다. 클럽이라도 옛 컵 경기가 딸려 오면 '최근 세
     시즌 5경기' 는 거짓말이 된다. */
  const windowStart = SEASON - (seasons - 1);
  const oldest = h2h.length ? Number(String(h2h[h2h.length - 1].date).slice(0, 4)) : NaN;
  const beyondWindow = Number.isFinite(oldest) && oldest < windowStart;

  return {
    eventId: String(upcoming.id),
    opponentId: oppId,
    lastFive,
    h2h,
    h2hScope: national || beyondWindow ? 'all' : 'recent',
    h2hSeasons: seasons,
  };
}

/* ── 한국어 뉴스 ──────────────────────────────────────
   무료·무키로 한국어 축구 기사를 얻는 길은 사실상 구글 뉴스 RSS 뿐이다.
   XML 은 여기서 JSON 으로 바꿔 둔다 — 브라우저가 파싱할 일이 없게. */
async function googleNewsKo(q) {
  if (!q) return [];
  try {
    const res = await fetch(
      `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`,
      { headers: { 'user-agent': 'Mozilla/5.0 (compatible; k-stats-hub/1.0)' }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();

    /* 엔티티를 **먼저** 풀고 나서 태그를 지운다. 구글 뉴스 <description> 은
       `&lt;a href=...&gt;제목&lt;/a&gt;` 처럼 엔티티로 싸인 HTML 이라, 태그를
       먼저 지우면 하나도 안 지워지고 나중에 풀린 `<a href="…` 가 화면에
       그대로 찍혔다. */
    const clean = (v) =>
      String(v ?? '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const tag = (block, name) =>
      clean(block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1]);

    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 20).map((m) => {
      const b = m[1];
      const raw = tag(b, 'title');
      const publisher = tag(b, 'source');
      // 구글은 제목 끝에 " - 매체명" 을 붙인다. <source> 와 중복이라 떼어 낸다.
      const headline = publisher && raw.endsWith(` - ${publisher}`)
        ? raw.slice(0, -(publisher.length + 3))
        : raw;
      const href = tag(b, 'link');
      const pub = tag(b, 'pubDate');
      return {
        id: href || headline,
        headline,
        // 구글 뉴스 설명은 "제목 + 매체명" 뿐이라 제목과 겹치면 비운다
        description: (() => {
          const d = tag(b, 'description');
          return d.startsWith(headline.slice(0, 20)) ? '' : d.slice(0, 220);
        })(),
        published: pub ? new Date(pub).toISOString() : '',
        type: 'Story',
        href,
        source: 'ko',
        publisher,
      };
    }).filter((x) => x.headline && x.href);
  } catch (e) {
    console.error(`  ! 구글 뉴스(${q}) — ${e.message}`);
    return [];
  }
}

/* ── 코리안리거 한 명 ─────────────────────────────────
   core 는 athlete 를 $ref 로만 주므로 프로필 → 소속팀 → 대회별 기록 순으로
   따라가야 한다. 리그와 유럽대항전을 합쳐 주는 엔드포인트는 없다. */
/** 대회 참가팀 id 집합 — "나가는 팀인지" 를 판단하는 유일한 근거 */
const teamsInCache = new Map();
function teamsIn(slug) {
  if (teamsInCache.has(slug)) return teamsInCache.get(slug);
  const p = (async () => {
    const j = await get(`${SITE}/apis/site/v2/sports/soccer/${slug}/teams`);
    const list = j?.sports?.[0]?.leagues?.[0]?.teams ?? [];
    return new Set(list.map((t) => String(t?.team?.id ?? '')).filter(Boolean));
  })();
  teamsInCache.set(slug, p);
  return p;
}

/** 대회 슬러그 → 어두운 배경용 리그 앰블럼 주소 (core 리그 객체가 준다) */
const leagueLogoCache = new Map();
function leagueLogoOf(slug) {
  if (!slug) return Promise.resolve(undefined);
  if (leagueLogoCache.has(slug)) return leagueLogoCache.get(slug);
  const p = (async () => {
    const j = await get(`${CORE}/v2/sports/soccer/leagues/${slug}`);
    const logos = Array.isArray(j?.logos) ? j.logos : [];
    const dark = logos.find((l) => (l?.rel ?? []).includes('dark'));
    const href = dark?.href ?? logos[0]?.href;
    return href ? String(href) : undefined;
  })();
  leagueLogoCache.set(slug, p);
  return p;
}

/** 지난 파일의 players — 시즌 합계 따라잡기(catchUpStats)가 ESPN 원래 출전 수 · 동기화 시각을 이어받는다 */
async function prevPlayers(fileName) {
  try { return JSON.parse(await readFile(join(OUT, fileName), 'utf8'))?.players ?? []; } catch { return []; }
}

async function koreanPlayer(id, nameKo, carriedPhoto, fallbackLeague = '') {
  const prof = await get(`${CORE}/v2/sports/soccer/athletes/${id}`);
  if (!prof) return null;

  /* ⚠️ core 선수 응답에는 `team` 키가 없다 — `defaultTeam` / `defaultLeague` 다.
     예전 코드가 `prof.team.$ref` 를 보다가 전부 빈 값이 됐고, 그래서 리그를
     못 구해 대회 기록 조회를 통째로 건너뛰었다(손흥민 stats: []).
     실측: defaultTeam=.../soccer/teams/18966, defaultLeague=.../leagues/usa.1 */
  const teamRef = prof?.defaultTeam?.$ref ?? prof?.team?.$ref;
  const team = teamRef ? await get(teamRef) : null;
  const clubId = String(team?.id ?? '0');
  const club = String(team?.displayName ?? team?.name ?? '');

  const league =
    String(prof?.defaultLeague?.$ref ?? '').match(/leagues\/([\w.]+)/)?.[1] ??
    String(teamRef ?? '').match(/leagues\/([\w.]+)/)?.[1] ??
    fallbackLeague;
  const leagueName = String(team?.groups?.name ?? '') || league;
  if (!league) console.error(`  ! ${nameKo}(${id}) 소속 리그를 못 찾음 — 대회 기록 건너뜀`);

  const posAbbr = String(prof?.position?.abbreviation ?? 'M').toUpperCase();
  const pos = posAbbr.startsWith('G') ? 'G'
    : posAbbr.startsWith('D') || posAbbr.includes('B') ? 'D'
    : posAbbr.startsWith('F') || posAbbr.startsWith('S') || posAbbr.startsWith('W') ? 'F' : 'M';

  const pull = async (lg, label) => {
    const j = await get(
      `${CORE}/v2/sports/soccer/leagues/${lg}/seasons/${SEASON}/types/1/athletes/${id}/statistics`,
    );
    const cats = j?.splits?.categories ?? [];
    const val = (name) => {
      for (const c of cats) {
        const hit = (c?.stats ?? []).find((x) => x?.name === name);
        if (hit) return Number(hit.value) || 0;
      }
      return 0;
    };
    const apps = val('appearances');
    if (!apps) return null;
    return {
      competition: lg, label,
      apps,
      starts: val('starts') || val('subIns') ? apps - val('subIns') : apps,
      minutes: val('minutes') || val('timePlayed') || 0,
      goals: val('totalGoals'),
      assists: val('goalAssists'),
      yellow: val('yellowCards'),
      red: val('redCards'),
    };
  };

  const stats = [];
  if (league) {
    const s = await pull(league, '리그');
    if (s) stats.push(s);
    await sleep(150);
  }
  for (const [lg, label] of EURO) {
    const s = await pull(lg, label);
    if (s) { stats.push(s); continue; }
    /* 기록이 없다고 줄을 빼면 "이 선수는 유럽대항전에 안 나간다" 와
       "나가는 팀인데 아직 출전이 없다" 가 구분되지 않는다.
       소속 클럽이 그 대회 참가팀이면 0경기로 남겨 둔다. */
    if (clubId !== '0' && (await teamsIn(lg)).has(clubId)) {
      stats.push({
        competition: lg, label,
        apps: 0, starts: 0, minutes: 0, goals: 0, assists: 0, yellow: 0, red: 0,
      });
    }
  }

  /*
   * 최근 3경기.
   *
   * ⚠️ 예전에는 `common/v3/.../athletes/{id}/gamelog` 을 썼다. 그 엔드포인트는
   * **죽었다** — 지금은 어떤 리그·선수로 불러도 HTTP 500 {"code":2400} 이다
   * (2026-09-17 확인, ?season 을 붙여도 같다). 그래서 21명 전원 최근 경기가
   * 0건이었고 호버 패널이 통째로 비어 있었다.
   * core eventlog 로 옮겼다 — 모든 리그에서 살아 있고, 경기별 statistics 가
   * 출전 여부·출전 시간·골·도움을 한 번에 준다(scripts/lib/athlete.mjs).
   */
  /* 리그 + 이번 시즌 뛴(또는 참가 중인) 유럽대항전 — 챔스·유로파 경기도 최근 경기에 들어간다 */
  const recentLeagues = [league, ...stats.map((s) => s.competition).filter((c) => c.startsWith('uefa.'))];
  const recent = league
    ? await athleteRecent({
      get, league, leagues: recentLeagues,
      season: SEASON, athleteId: String(id),
      meta: await clubMeta(clubId, recentLeagues), take: 3,
    })
    : [];
  if (league && !recent.length) note(`${nameKo}(${id}) 최근 경기`, 'eventlog 에서 출전 경기를 못 찾음');

  /* 사진은 등급으로 고른다 (컷아웃 > 썸네일 > ESPN > 위키).
     지난 회차 값도 후보다 — 그래야 한도에 걸린 회차에 사진이 사라지지 않고,
     예전에 박힌 위키 경기 사진이 컷아웃으로 올라간다. */
  const enName = String(prof?.displayName ?? nameKo);
  const playerAge = Number(prof?.age ?? 0) || undefined;
  /* 스쿼드 쪽과 **같은 규칙**을 쓴다 — 이미 컷아웃을 들고 있으면 이름 검색
     예산을 아끼고, 못 물어본 회차에는 절대 버리지 않는다(choosePhoto). */
  const heldTsdb = carriedPhoto
    && (carriedPhoto.kind === 'cutout' || carriedPhoto.kind === 'thumb');
  const tsdb = await sportsdbPhoto(enName, club, playerAge, {
    have: heldTsdb ? carriedPhoto : null,
    reverify: dueNow(id),
  });
  const { photo: chosen, dropped } = choosePhoto({ prev: carriedPhoto ?? null, tsdb });
  if (dropped) console.log(`    사진 재검증: ${enName} — 예전 TheSportsDB 사진을 버림`);
  let best = chosen;
  if (rankOfBest(best) < 2 && league && clubId !== '0') {
    const rosterPhoto = (await teamPhotos(league, clubId)).get(String(id))?.photo;
    if (rosterPhoto) best = betterPhoto(best, { url: rosterPhoto, kind: 'espn' });
  }
  if (rankOfBest(best) < 2) {
    const direct = await espnHeadshot(id);
    if (direct) best = betterPhoto(best, { url: direct, kind: 'espn' });
  }
  if (!best) {
    const wiki = await wikipediaPhoto(enName, playerAge);
    if (wiki) best = { url: wiki, kind: 'wiki' };
  }
  const photo = best?.url;
  const photoKind = best?.kind;

  /* 대회 앰블럼도 API 에서 가져온다 — 리그 로고 id 를 코드에 적어 두면
     새 리그(그리스·덴마크·벨기에…)로 이적할 때마다 표가 비어 버린다.
     core 리그 객체가 logos[] 를 주고, rel:['full','dark'] 가 어두운 배경용이다. */
  const leagueLogo = await leagueLogoOf(league);
  for (const st of stats) st.logo = await leagueLogoOf(st.competition);

  return {
    id, nameKo,
    name: String(prof?.displayName ?? nameKo),
    pos,
    age: Number(prof?.age ?? 0) || 0,
    clubId, club, league, leagueName, leagueLogo,
    photo, photoKind,
    stats, recent,
  };
}

/**
 * 대표팀 A매치 경기별 출전 기록 (코리안리거 카드의 A매치 줄·호버).
 *
 * 경기 목록은 fast 잡이 이미 만든 schedule-korea.json 을 읽는다 — 같은 일정을
 * 또 받을 이유가 없다. 끝난 경기의 라인업은 바뀌지 않으므로 지난 회차
 * koreans.json 의 nationalGames 를 이어받고, 새로 끝난 경기만 summary 를 받는다.
 */
const NATIONAL_SOURCE = 'summary-lineup-v1';
async function nationalGames() {
  const team = TEAMS.find((t) => t.national);
  if (!team) return [];
  let sched;
  try { sched = JSON.parse(await readFile(join(OUT, `schedule-${team.slug}.json`), 'utf8')); } catch { return []; }
  const meta = scheduleMeta(sched, team.id);

  const prev = new Map();
  try {
    const old = JSON.parse(await readFile(join(OUT, 'koreans.json'), 'utf8'));
    if (old?.nationalSource === NATIONAL_SOURCE) {
      for (const g of old?.nationalGames ?? []) prev.set(String(g.eventId), g);
    }
  } catch { /* 첫 실행 */ }

  const done = (sched?.events ?? [])
    .filter((e) => e?.competitions?.[0]?.status?.type?.completed === true)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  let fetched = 0;
  const games = await pool(done, 4, async (ev) => {
    const id = String(ev.id);
    const hit = prev.get(id);
    if (hit) return hit;
    const lg = ev?.league?.slug ?? ev?.season?.slug ?? team.league;
    const sum = await get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/summary?event=${id}`);
    if (!sum?.rosters) return null;
    const lineup = nationalLineup(sum, team.id);
    /* 라인업이 아직 안 올라온 경기는 저장하지 않는다 — 다음 회차에 다시 받는다 */
    if (!Object.keys(lineup).length) return null;
    fetched++;
    const m = meta.get(id) ?? {};
    return {
      eventId: id,
      date: String(ev.date ?? m.date ?? ''),
      competition: String(lg),
      opponent: m.opponent ?? '',
      opponentId: m.opponentId ?? '0',
      score: m.score ?? '',
      result: m.result ?? 'D',
      lineup,
    };
  });
  if (fetched) console.log(`    A매치 라인업 신규 ${fetched}경기`);
  return games.filter(Boolean);
}

/**
 * FIFA 남자 랭킹 — 위키백과 Module:SportsRankings/data/FIFA_World_Rankings.
 * 줄마다 `{ "Korea Republic", 32, -7, 1558.72 }` (이름, 순위, 변동, 점수) 형식이다.
 * 이름은 FIFA 표기(Korea Republic · IR Iran · USA …)라 앱 쪽에서 ESPN 표기와
 * 맞춘다(web/src/lib/fifa.ts). 150개국 미만이면 형식이 바뀐 것으로 보고 버린다.
 */
async function fifaRanking() {
  const url = 'https://en.wikipedia.org/w/index.php?title=Module:SportsRankings/data/FIFA_World_Rankings&action=raw';
  let text = '';
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'k-stats-hub-snapshot/1.0 (github actions)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } catch (e) {
    console.error(`  ✗ ${url} — ${e.message}`);
    return null;
  }
  const ranks = {};
  for (const m of text.matchAll(/\{\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*(-?\d+)\s*,\s*([\d.]+)\s*\}/g)) {
    ranks[m[1]] = Number(m[2]);
  }
  if (Object.keys(ranks).length < 150) return null;
  const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const up = text.match(/data\.updated\s*=\s*\{\s*day\s*=\s*(\d+)\s*,\s*month\s*=\s*'(\w+)'\s*,\s*year\s*=\s*(\d+)/);
  const mi = up ? MONTHS.indexOf(up[2].toLowerCase()) : -1;
  const updated = up && mi >= 0
    ? `${up[3]}-${String(mi + 1).padStart(2, '0')}-${String(up[1]).padStart(2, '0')}`
    : '';
  return {
    updated,
    source: "FIFA/Coca-Cola Men's World Ranking (Wikipedia Module:SportsRankings/data/FIFA_World_Rankings)",
    fetchedAt: new Date().toISOString(),
    ranks,
  };
}

/**
 * 팀 일정 — 지난 경기 + 앞으로의 경기, id 로 겹침을 없애 날짜순.
 *
 * ⚠️ ESPN 의 대회 통합(all) 일정이 어떤 팀은 **앞으로의 경기만** 준다(2026-11-15 무렵부터
 * 바이에른: 30경기 전부 예정, 끝난 경기 0). 그러면 결과 · 라인업 · 선수 스탯이 통째로
 * 멈춘다(스쿼드는 "라인업 0경기 — 기존 파일 유지"). 끝난 경기가 하나도 없으면
 * 그 팀이 나가는 대회마다 대회별 일정을 따로 받아 채운다.
 */
async function teamSchedule(t) {
  const base = `${SITE_WEB}/apis/site/v2/sports/soccer/all/teams/${t.id}/schedule`;
  const [past, future] = await Promise.all([get(base), get(`${base}?fixture=true`)]);
  const srcs = [past, future];
  const completed = (ev) => ev?.competitions?.[0]?.status?.type?.completed === true;
  if (!(past?.events ?? []).some(completed)) {
    const leagues = new Set([t.league]);
    /* 대회별 응답에는 경기마다 league(이름)가 없을 수 있다 — 통합 일정의 같은 대회 값을 옮겨 단다 */
    const leagueObj = new Map();
    for (const src of srcs) {
      for (const ev of src?.events ?? []) {
        const lg = ev?.league?.slug ?? ev?.season?.slug;
        if (lg && lg !== 'club.friendly' && lg !== 'all') leagues.add(lg);
        if (ev?.league?.slug && !leagueObj.has(ev.league.slug)) leagueObj.set(ev.league.slug, ev.league);
      }
    }
    const per = await Promise.all(
      [...leagues].map(async (lg) => {
        const j = await get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/teams/${t.id}/schedule`);
        for (const ev of j?.events ?? []) if (!ev.league?.slug) ev.league = { ...(leagueObj.get(lg) ?? {}), ...(ev.league ?? {}), slug: lg };
        return j;
      }),
    );
    const got = per.reduce((n, j) => n + (j?.events ?? []).filter(completed).length, 0);
    console.log(`  ${t.slug}: 통합 일정에 끝난 경기 없음 → 대회별 일정 ${[...leagues].join(' · ')} 에서 ${got}경기`);
    srcs.push(...per);
  }

  const seen = new Set();
  const events = [];
  for (const src of srcs) {
    for (const ev of src?.events ?? []) {
      const id = String(ev?.id ?? '');
      if (id && !seen.has(id)) { seen.add(id); events.push(ev); }
    }
  }
  events.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return events;
}

async function main() {
  await mkdir(OUT, { recursive: true });
  console.log(`스냅샷 시작 → ${OUT}`);

  if (wants('fast')) for (const t of TEAMS) {
    const events = await teamSchedule(t);

    if (events.length) {
      const prevMap = await prevGoalsMap(`schedule-${t.slug}.json`);
      await enrichGoals(events, t.league, prevMap);
      /* 골↔도움은 core /plays 가 실제로 알려 준다(participants type=assister).
         경기당 페이지가 커서 회차를 나눠 채운다 — 끝난 경기는 한 번이면 끝. */
      await enrichAssists(events, t.league, 10);
      await enrichPlayerStats(events, t.league, await prevStatsMap(`schedule-${t.slug}.json`), 40, true);

      /* 이 팀이 나가는 대회의 라운드 목록을 확보한다.
         컵은 순위표가 없어서 표를 만들 수가 없고, 대신 "몇 라운드부터 나와서
         어디까지 갔는지" 를 그리려면 그 대회의 라운드 순서가 필요하다.
         ESPN 스코어보드가 calendar 로 그대로 준다. */
      const comps = new Map();
      for (const ev of events) {
        const lg = ev?.league?.slug ?? ev?.season?.slug;
        if (lg && !comps.has(lg)) comps.set(lg, ev?.date);
      }
      await pool([...comps.entries()], 4, ([lg, d]) => ensureRounds(lg, d));
      const rounds = {};
      for (const lg of comps.keys()) if (roundCal.has(lg)) rounds[lg] = roundCal.get(lg);

      const preview = await nextMatchPreview(events, t.id, t.national === true);

      await save(`schedule-${t.slug}.json`, {
        events, team: t.id, rounds, preview,
        goalsSource: GOALS_SOURCE, statsSource: STATS_SOURCE, assistsSource: ASSISTS_SOURCE,
        fetchedAt: new Date().toISOString(),
      });
    } else {
      console.error(`  ! ${t.slug}: 이벤트 0건 — 기존 파일 유지`);
    }
    await sleep(400);
  }

  /* ── 컵 라운드 대진 (slow) ─────────────────────────────
     Summary › 대회 순위의 컵 대진표 — 이번 라운드에 누가 누구랑 붙는지는 우리 팀 일정에 없다.
     스코어보드를 하루씩(범위로 받으면 잘린다) 받아 라운드 달력 구간에 떨어뜨린다.
     지난 날짜는 이전 파일 그대로 — 매 회차 받는 건 라운드 구간 ∩ [지금-3일, 지금+14일] 뿐이다(lib/cups.mjs). */
  if (wants('slow')) for (const lg of CUP_LEAGUES) {
    const now = Date.now();
    await ensureRounds(lg, new Date(now).toISOString());
    const cal = roundCal.get(lg);
    if (!cal?.length) { console.log(`    ${lg}: 라운드 달력 없음 — 건너뜀`); continue; }
    let prev = null;
    try { prev = JSON.parse(await readFile(join(OUT, `cup-${lg}.json`), 'utf8')); } catch { /* 처음 */ }
    const prevRound = (label) => (prev?.rounds ?? []).find((r) => r.label === label);
    /* 받을 날짜는 라운드마다 고르되(겹치는 구간은 한 번만), 경기를 라운드에 놓는 건 assignRounds —
       같은 경기가 겹친 라운드마다 들어가지 않게(코파 델 레이) */
    const days = new Set();
    for (const r of cal) for (const d of daysToFetch(r, now, !!prevRound(r.label)?.events?.length)) days.add(d);
    const fetchedDays = days.size;
    const got = await pool([...days], 6, async (d) => {
      const j = await get(`${SITE}/apis/site/v2/sports/soccer/${lg}/scoreboard?dates=${d}`);
      return (j?.events ?? []).map(cupEvent);
    });
    let rounds = assignRounds(cal, prev?.rounds ?? [], got.flat());
    /* +14일 창 너머 — 다음 라운드 대진(EFL컵 8강 12월 중순 등)은 하루 창에 안 걸린다.
       스코어보드 범위 요청은 400 이라(2026-10-30 실측), 마지막 라운드에 나온 팀들의 그 대회 앞으로의
       일정(teams/{id}/schedule?fixture=true)에서 찾는다 — 리버풀 일정엔 8강이 이미 있었다 */
    const lastIdx = rounds.map((r) => r.events.length > 0).lastIndexOf(true);
    /* 아직 살아 있는 팀만 — 끝난 경기는 이긴 쪽, 안 끝난 경기는 양쪽 */
    const alive = (e) => {
      const cs = e.competitions[0].competitors;
      const won = cs.filter((c) => c.winner);
      return e.competitions[0].status.type.completed && won.length ? won : cs;
    };
    const teamIds = lastIdx < 0 ? [] : [...new Set(rounds[lastIdx].events.flatMap((e) => alive(e).map((c) => c.team.id)))].filter(Boolean);
    const ahead = await pool(teamIds, 6, async (id) => {
      const j = await get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/teams/${id}/schedule?fixture=true`);
      return (j?.events ?? []).filter((e) => Date.parse(e?.date) > now).map(cupEvent);
    });
    const extra = ahead.flat().filter(Boolean);
    if (extra.length) rounds = assignRounds(cal, rounds, extra);
    const total = rounds.reduce((a, r) => a + r.events.length, 0);
    if (!total) { console.log(`    ${lg}: 경기 0건 — 저장 안 함`); continue; }
    await save(`cup-${lg}.json`, { league: lg, rounds, codeVersion: CODE_VERSION, fetchedAt: new Date().toISOString() });
    console.log(`    ${lg}: ${rounds.filter((r) => r.events.length).length}라운드 · ${total}경기 (이번에 ${fetchedDays}일 · 팀 ${teamIds.length}곳 일정 받음)`);
  }

  if (wants('slow')) for (const lg of [...LEAGUES, ...TABLE_LEAGUES]) {
    const full = LEAGUES.includes(lg);
    // soccer 순위는 반드시 /apis/v2/ 경로 (site/v2 는 빈 객체를 반환한다)
    const standings = await get(`${SITE}/apis/v2/sports/soccer/${lg}/standings`);
    if (!standings) note(`${lg} 순위표`, 'ESPN standings 응답 없음');
    /* ⚠️ 이 파일은 앱이 읽지 않는다 — league-{lg}.json 과 table-{lg}.json 이
       standings 를 이미 품고 있다. 그래도 계속 쓴다: 10분마다 도는 봇이
       (아직 옛 코드로) 이 파일을 다시 만드는 동안 지우면 리베이스가 매번
       충돌한다. 제거는 새 코드가 배포된 뒤 별도 커밋에서 한다. */
    if (standings && full) await save(`standings-${lg}.json`, standings);
    await sleep(400);

    /* 순위표만으로는 부족하다.
       ESPN 의 standings 응답은 실제 경기보다 몇 라운드씩 늦게 따라온다
       (라운드 6 이 끝난 날에도 "2경기 소화" 로 내려온 적이 있다).
       그래서 앱은 경기 결과로 표를 다시 계산한다(web/src/lib/league.ts).
       그러려면 그 리그 **모든 팀**의 경기가 필요하다.

       ⚠️ scoreboard?dates=A-B 로 한 번에 받으면 응답이 조용히 잘린다.
       (라리가 50경기 중 43경기만 들어와 순위가 틀어진 적이 있다)
       팀별 schedule 을 합치는 방식만 쓴다. */
    const teamList = await get(`${SITE}/apis/site/v2/sports/soccer/${lg}/teams`);
    const ids = (teamList?.sports?.[0]?.leagues?.[0]?.teams ?? [])
      .map((t) => String(t?.team?.id ?? ''))
      .filter(Boolean);

    if (!ids.length) {
      console.error(`  ! ${lg}: 팀 목록 0건 — league 파일 유지`);
      continue;
    }

    /* 20팀 × 2요청. 한 팀씩 줄 세우면 팀 수만큼 왕복을 기다린다 —
       리그 워크플로우가 길어지던 가장 큰 이유였다. 서로 무관한 요청이라
       동시에 굴리고, 합치는 순서만 팀 목록 순서로 고정한다. */
    const perTeam = await pool(ids, 6, async (id) => {
      const base = `${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/teams/${id}/schedule`;
      return Promise.all([get(base), get(`${base}?fixture=true`)]);
    });

    const seen = new Set();
    const events = [];
    for (const pair of perTeam) {
      for (const src of pair ?? []) {
        for (const ev of src?.events ?? []) {
          const eid = String(ev?.id ?? '');
          if (eid && !seen.has(eid)) { seen.add(eid); events.push(ev); }
        }
      }
    }
    events.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    if (events.length && !full) {
      await save(`table-${lg}.json`, {
        league: lg,
        events: tableEvents(events).map(slimEvent).filter(Boolean),
        standings,
        teams: ids.length,
        fetchedAt: new Date().toISOString(),
      });
      const done = events.filter((e) => e?.competitions?.[0]?.status?.type?.completed).length;
      console.log(`    ${lg}: ${ids.length}팀 · ${events.length}경기 (종료 ${done}) — 순위표만`);
    } else if (events.length) {
      const prevMap = await prevGoalsMap(`league-${lg}.json`);
      await enrichGoals(events, lg, prevMap);
      /* 리그 파일은 순위표·대회별 공격포인트에 쓰인다 — 선수별 골·도움
         합계만 있으면 되고, 출전 구간(withWindows)은 필요 없다.
         true 로 두면 도움이 있는 경기마다 요청이 2건 넘게 더 붙는다. */
      await enrichPlayerStats(events, lg, await prevStatsMap(`league-${lg}.json`), 120, false);
      const now = new Date().toISOString();
      await save(`league-${lg}.json`, {
        league: lg,
        events,
        standings,
        teams: ids.length,
        goalsSource: GOALS_SOURCE,
        statsSource: STATS_SOURCE,
        fetchedAt: now,
      });
      /* 순위·승무패만 필요한 화면(일정 탭 히어로)을 위한 경량본.
         같은 buildTable 을 돌릴 수 있게 모양을 맞춰 둔다. */
      await save(`table-${lg}.json`, {
        league: lg,
        events: tableEvents(events).map(slimEvent).filter(Boolean),
        standings,
        teams: ids.length,
        fetchedAt: now,
      });
      const done = events.filter((e) => e?.competitions?.[0]?.status?.type?.completed).length;
      console.log(`    ${lg}: ${ids.length}팀 · ${events.length}경기 (종료 ${done})`);
    } else {
      console.error(`  ! ${lg}: 이벤트 0건 — 기존 league 파일 유지`);
    }
  }

  /* ── 뉴스 (fast) ──────────────────────────────────────
     ESPN 영문 피드와 한국어 구글 뉴스를 합쳐 하나의 articles 배열로 만든다.
     앱은 두 소스를 구분해서 보여 주므로 source 를 붙여 둔다. */
  if (wants('fast')) for (const t of TEAMS.filter((x) => !x.noNews)) {
    const en = await get(
      `${SITE}/apis/site/v2/sports/soccer/${t.league}/news?team=${t.id}&limit=20`,
    );
    const articles = (en?.articles ?? []).map((a) => ({
      id: a?.links?.web?.href ?? '',
      headline: a?.headline ?? '',
      description: a?.description ?? '',
      published: a?.published ?? a?.lastModified ?? '',
      type: a?.type ?? 'Story',
      byline: a?.byline ?? undefined,
      href: a?.links?.web?.href ?? '',
      image: a?.images?.[0]?.url ?? undefined,
      source: 'espn',
    })).filter((a) => a.href && a.headline);

    const ko = await googleNewsKo(t.koQuery);
    const all = [...articles, ...ko]
      .filter((a, i, arr) => arr.findIndex((x) => x.href === a.href) === i)
      .sort((a, b) => String(b.published).localeCompare(String(a.published)));

    if (all.length) {
      await save(`news-${t.slug}.json`, { articles: all, team: t.id, fetchedAt: new Date().toISOString() });
    } else {
      console.error(`  ! ${t.slug}: 뉴스 0건 — 기존 파일 유지`);
    }
    await sleep(300);
  }

  /* ── 스쿼드 (slow) ────────────────────────────────────
     경기별 로스터에는 formationPlace·starter 와 **선수별 골·도움**이
     athleteId 와 함께 들어 있다. 이름 매칭 없이 시즌 집계를 만들 수 있는
     유일한 경로다(예전에 이름으로 맞추다 도움이 통째로 0 이 됐다). */
  if (wants('slow')) for (const t of await teamsByPhotoNeed(TEAMS)) {
    const sched = { events: await teamSchedule(t) };
    /* 시즌 경기를 모은다(SQUAD_MATCHES). 단 **클럽 친선경기는 제외**한다 —
       프리시즌 친선전은 포메이션·라인업을 실험하는 자리라 그대로 섞이면
       "가장 많이 쓴 포메이션" 이 왜곡된다(첼시가 4-4-2/3-4-3 친선전 때문에
       실제 주 포메이션이 아닌 값으로 잡혔다). 국가대표 친선전은 실제
       A매치라 그대로 둔다. */
    const done = (sched?.events ?? [])
      .filter((e) => e?.competitions?.[0]?.status?.type?.completed)
      .filter((e) => (e?.league?.slug ?? e?.season?.slug) !== 'club.friendly')
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      /* 국가대표는 "시즌" 이 없다 — 창을 넓히면 2년 전 A매치까지 들어와 선수 기록의 기간이 바뀐다. 예전대로 최근 16경기 */
      .slice(0, t.national ? 16 : SQUAD_MATCHES);

    const lineups = {};
    const athletes = {};
    /* 끝난 경기의 라인업은 바뀌지 않는다 — 지난 파일에 온전히(스탯·교체 시각) 있으면 그대로 쓰고
       새 경기만 받는다. 그래서 창을 시즌 전체로 넓혀도 회차마다 받는 양은 거의 그대로다. */
    let prevSquad = null;
    try { prevSquad = JSON.parse(await readFile(join(OUT, `squad-${t.slug}.json`), 'utf8')); } catch { /* 첫 수집 */ }
    let reused = 0;
    let subPlayed = 0;      // 교체로 실제 뛴 선수 수
    let subKnown = 0;       // 그중 "누구 대신" 을 찾은 수
    /* 경기 16건이 서로 무관하다 — 한 건씩 기다리면 팀마다 16번의 왕복이
       그대로 시간이 된다(팀이 늘어날수록 선형으로 늘어난다). */
    await pool(done, 4, async (ev) => {
      const lg = ev?.league?.slug ?? ev?.season?.slug ?? t.league;
      const old = prevSquad?.lineups?.[String(ev.id)];
      if (old?.hasStats && old?.hasMinutes && old.teamId === t.id && Array.isArray(old.entries) && old.entries.length) {
        lineups[String(ev.id)] = old;
        for (const x of old.entries) {
          const a = prevSquad.athletes?.[x[0]];
          if (a && !athletes[x[0]]) athletes[x[0]] = { name: a.name, jersey: a.jersey, pos: a.pos };
        }
        for (const x of old.entries) {
          if (x[2] || (x[3] == null && !x[10])) continue;
          subPlayed++;
          if (x[10]) subKnown++;
        }
        reused++;
        return;
      }
      const sum = await get(`${SITE_WEB}/apis/site/v2/sports/soccer/${lg}/summary?event=${ev.id}`);
      const mine = (sum?.rosters ?? []).find((r) => String(r?.team?.id ?? '') === t.id);
      if (!mine?.roster?.length) return;

      const stat = (e, name) => {
        const hit = (e?.stats ?? []).find((x) => x?.name === name);
        const v = Number(hit?.value ?? hit?.displayValue);
        return Number.isFinite(v) ? v : 0;
      };
      const pos = (abbr) => posFromAbbr(abbr);

      const entries = [];
      for (const e of mine.roster) {
        const id = String(e?.athlete?.id ?? '');
        if (!id) continue;                       // eslint-disable-line no-continue
        /* 교체 시각은 여기(요약)에 없다 — subbedIn/subbedOut 이 불리언뿐이다.
           실제 시각은 아래에서 core 로스터로 채운다. */
        entries.push([
          id,
          Number(e?.formationPlace ?? 0) || 0,
          e?.starter === true,
          null,
          null,
          stat(e, 'totalGoals'),
          stat(e, 'goalAssists'),
          // 'CD-L' · 'AM-R' 처럼 좌우까지 들어 있는 ESPN 자리 약어
          String(e?.position?.abbreviation ?? '') || undefined,
          // 경고·퇴장 (요약 로스터가 선수별로 준다)
          stat(e, 'yellowCards'),
          stat(e, 'redCards'),
        ]);
        const name = String(e?.athlete?.displayName ?? '').trim();
        if (name) {
          athletes[id] = {
            name,
            jersey: Number(e?.jersey ?? 0) || 0,
            pos: pos(e?.position?.abbreviation),
          };
        }
      }
      if (entries.length) {
        /* core 경기 로스터로 (1) 실제 교체 시각과 (2) 자리 약어를 채운다.
           요약 쪽에는 교체 시각이 아예 없고, 대회에 따라 자리 약어도 없다
           (첼시가 그 경우였다 — 그래서 배치가 통째로 틀어졌다). */
        const info = await coreLineupInfo(lg, ev.id, t.id);
        const hasMinutes = info.size > 0;
        if (info.size) {
          let subs = 0;
          for (const x of entries) {
            const it = info.get(x[0]);
            if (!it) continue;
            x[3] = it.inMin ?? null;
            x[4] = it.outMin ?? null;
            if (it.inMin != null || it.outMin != null) subs++;
            if (!x[7] && it.abbr) {
              x[7] = it.abbr;
              if (athletes[x[0]]) athletes[x[0]].pos = posFromAbbr(it.abbr);
            }
          }
          if (!subs) console.log(`    ${t.slug} ${ev.id}: 교체 시각 0건`);
        }
        /* (3) 교체 기록 — 들어간 선수가 **누구 대신**인지(11번째 칸).
           앱은 이걸로 교체 선수가 실제로 선 자리를 정한다(나간 선수의 자리). */
        /* (4) 퇴장 — 나간 시각이 비어 있으면 퇴장 분으로(안 그러면 90분 출전으로 센다) */
        const sentOff = redCardMinutes(sum);
        for (const x of entries) {
          if (x[9] > 0 && x[4] == null && sentOff.has(x[0])) x[4] = sentOff.get(x[0]);
        }
        const replaced = substitutionsFrom(sum, mine.roster);
        for (const x of entries) {
          if (x[2]) continue;
          const forId = replaced.get(x[0]) ?? null;
          x[10] = forId;
          if (x[3] != null || forId) {
            subPlayed++;
            if (forId) subKnown++;
          }
        }
        /* (5) 말이 안 되는 투입 분(들어간 분 ≥ 나간 분)은 대신 나간 선수의 나간 분으로 */
        const fixedIn = fixSubMinutes(entries);
        if (fixedIn) console.log(`    ${t.slug} ${ev.id}: 교체 투입 분 ${fixedIn}건 바로잡음`);
        lineups[String(ev.id)] = {
          teamId: t.id,
          formation: String(mine?.formation ?? ''),
          entries,
          hasStats: true,
          hasMinutes,
        };
      }
    });

    if (Object.keys(lineups).length) {
      const photos = await teamPhotos(t.league, t.id);
      const carried = await prevPhotos(`squad-${t.slug}.json`);
      let fromEspn = 0;
      let fromTsdb = 0;
      let fromWiki = 0;
      let gotMinutes = 0;
      /* 선수 한 명당 (사진 + 시즌 출전시간) 이라 30명이면 왕복 60번이다.
         여기도 줄 세울 이유가 없다. */
      await pool(Object.keys(athletes), 6, async (id) => {
        const meta = photos.get(id);
        /* 지금 팀 로스터에 있나 — 시즌 중에 떠난 선수(이적·임대)와 1군 로스터 밖의
           유스를 앱이 명단·베스트 11 에서 뺀다(엔조 페르난데스: 8/24 한 경기 뒤 이적).
           클럽만 본다 — 대표팀 "로스터" 는 이번 소집 명단이라 기준이 될 수 없다.
           로스터가 비었거나 너무 짧으면(응답 실패) 판단하지 않는다. */
        if (!t.national && photos.size >= 15) athletes[id].onRoster = photos.has(id);
        // 경기 요약이 자리 약어를 안 준 팀은 시즌 포지션이라도 남겨 둔다
        if (meta?.posAbbr) athletes[id].posAbbr = meta.posAbbr;
        if (meta?.age) athletes[id].age = meta.age;
        if (meta?.nat) athletes[id].nat = meta.nat;

        /*
         * 사진은 **등급으로** 고른다 — 컷아웃 > 썸네일 > ESPN > 위키.
         * 지난 회차 값을 후보에 같이 넣어 두는 것이 핵심이다:
         *  · TheSportsDB 가 한도에 걸린 회차에도 지난 컷아웃을 유지하고
         *  · 예전에 위키 사진이 박혔던 선수는 컷아웃이 잡히는 회차에 올라간다
         * (예전 코드는 "직접 받은 게 있으면 그걸, 없으면 이어받기" 라서
         *  한 번 박힌 위키 경기 사진이 영원히 남았다.)
         */
        const age = athletes[id].age;
        const held = carried.get(id) ?? null;
        /* 이미 TheSportsDB 사진을 들고 있으면 이번 회차는 아끼고 넘어간다
           (여섯 회차에 한 번은 다시 확인한다 — dueForReverify 참고) */
        const holdsTsdb = held && (held.kind === 'cutout' || held.kind === 'thumb');
        const [tsdb, espn, mins] = await Promise.all([
          sportsdbPhoto(athletes[id].name, t.name, age, {
            have: holdsTsdb ? held : null,
            reverify: dueNow(id),
          }),
          meta?.photo
            ? Promise.resolve({ url: meta.photo, kind: 'espn' })
            : espnHeadshot(id).then((u) => (u ? { url: u, kind: 'espn' } : undefined)),
          athleteSeasonMinutes(t.league, id),
        ]);

        /* 고르는 규칙은 lib/photos.mjs 의 choosePhoto 하나로 모았다 —
           "못 물어본 회차(undefined)에는 절대 버리지 않는다" 를 포함해
           표로 박아 두고 테스트로 잠갔다. 이 자리를 직접 손으로 쓰다가
           한 회차 만에 네 팀의 컷아웃을 날린 적이 있다. */
        const { photo: chosen, dropped } = choosePhoto({ prev: held, tsdb, espn });
        if (dropped) console.log(`    사진 재검증: ${athletes[id].name} — 예전 TheSportsDB 사진을 버림`);

        let best = chosen;
        if (!best) {
          const wiki = await wikipediaPhoto(athletes[id].name, age);
          if (wiki) best = { url: wiki, kind: 'wiki' };
        }
        if (best) {
          athletes[id].photo = best.url;
          athletes[id].photoKind = best.kind;
          if (best.kind === 'cutout' || best.kind === 'thumb') fromTsdb++;
          else if (best.kind === 'espn') fromEspn++;
          else fromWiki++;
        }
        if (mins) { athletes[id].minutesSeason = mins; gotMinutes++; }
      });
      await attachSofascore(Object.entries(athletes).map(([id, a]) => ({ id, name: a.name, age: a.age, target: a })));
      /* 부상 — FotMob 이 답하면 이번 값, 못 하면 지난 회차 값.
         injuries = 부상자 명단(우리 목록에 없는 장기 부상자까지 전부) */
      let injuries = null;
      let matchRatings = null;
      if (t.fm) {
        const before = await prevInjuries(t.slug);
        const injured = await fotmobInjured(t.fm);
        if (injured) {
          const hits = matchInjured(injured, athletes);
          for (const [id, m] of hits) athletes[id].inj = injuryRecord(m);
          injuries = injuryList(injured, hits);
          /* 평점 — 시즌 평균(스쿼드 응답) · 경기별(경기 상세, 받은 경기는 이어 씀) */
          for (const [id, m] of matchInjured(squadRatings(injured.team), athletes)) athletes[id].rating = m.rating;
          matchRatings = await fotmobMatchRatings(t.fm, injured.team, done, athletes, before.matchRatings);
          /* 다음 경기 징계 — FotMob 확정. 대회 구분은 앱이 일정과 맞춰 한다(경기 시각) */
          if (injured.suspended) {
            for (const [id, x] of matchInjured(injured.suspended, athletes)) {
              /* games = 징계로 못 뛰는 경기들(시각 · 대회). utc 는 첫 경기 — 예전 모양과 호환 */
              athletes[id].sus = { utc: x.games[0]?.utc ?? null, league: x.games[0]?.league ?? null, games: x.games, checkedUntil: x.checkedUntil, ret: x.ret, raw: x.raw, source: 'fotmob' };
              injuryStats.suspended++;
            }
          }
          injuryStats.matched += hits.size;
          const got = new Set([...hits.values()]);
          for (const m of injured) if (!got.has(m)) injuryStats.unmatched.push(`${t.slug}:${m.name}`);
          console.log(`    부상(FotMob): ${injured.length}명 중 ${hits.size}명 맞춤`);
        } else {
          const prev = before;
          for (const [id, inj] of prev.byId) if (athletes[id]) athletes[id].inj = inj;
          for (const [id, r] of prev.ratingById) if (athletes[id]) athletes[id].rating = r;
          matchRatings = prev.matchRatings;
          for (const [id, sus] of prev.susById) if (athletes[id]) athletes[id].sus = sus;
          injuries = prev.list;
        }
        /* 시즌 평점이 비어 온 선수는 경기별 평점 평균으로 — FotMob 이 응답은 주면서 rating 만 비운 회차(lib/ratings.mjs) */
        const filled = fillSeasonFromMatches(athletes, matchRatings);
        if (filled) console.log(`    평점: 시즌 평점이 빈 ${filled}명을 경기별 평점 평균으로 채움`);
      }
      /* 포메이션 · 자리 — ESPN 과 FotMob 의 포메이션이 다르면 FotMob 을 쓴다(오늘의 경기 탭과 같은 값).
         ESPN 원래 값은 espnFormation 에 남긴다 — 다음 회차에 지난 파일을 재사용해도 같은 판단을 한다 */
      const fixed = applyFotmobShape(lineups, matchRatings);
      if (fixed.length) console.log(`    포메이션: ESPN 과 달라 FotMob 으로 바꾼 경기 ${fixed.length} — ${fixed.join(' · ')}`);
      await save(`squad-${t.slug}.json`, {
        team: t.id, lineups, athletes,
        ...(injuries ? { injuries } : {}),
        ...(matchRatings && Object.keys(matchRatings).length ? { matchRatings } : {}),
        codeVersion: CODE_VERSION,
        fetchedAt: new Date().toISOString(),
      });
      console.log(
        `    ${t.slug}: 라인업 ${Object.keys(lineups).length}경기(지난 파일 재사용 ${reused}) · 선수 ${Object.keys(athletes).length}명` +
          ` (출전시간 ${gotMinutes}명 · 사진 SportsDB ${fromTsdb} + ESPN ${fromEspn} + 위키 ${fromWiki})` +
          ` · 교체 기록 ${subKnown}/${subPlayed}` +
          (tsdbLimit.broken ? ' · ⚠ SportsDB 한도 — 다음 회차에 이어 채움' : ''),
      );
      console.log(
        `      SportsDB 응답 누적: ${[...tsdbStatus].map(([st, n]) => `${st}×${n}`).join(' · ') || '없음'}`,
      );
    } else {
      console.error(`  ! ${t.slug}: 라인업 0경기 — 기존 파일 유지`);
    }
  }

  /* ── 퓨처 리소스 (slow) ───────────────────────────────
     조항 선수들의 시즌 기록. 앱은 프록시가 없으면 이 파일을 읽는데,
     지금까지 아무도 만들지 않아 카드가 전부 "–" 로 비어 있었다. */
  if (wants('slow')) {
    /*
     * ⚠️ 이 블록은 **한 번도 파일을 만든 적이 없었다.** 원인은 위 코리안리거와
     * 같다 — `common/v3/.../athletes/{id}/gamelog` 이 죽어서(HTTP 500
     * {"code":2400}) `rows` 가 늘 비었고, `if (!rows.length) return` 으로
     * 전원 탈락했다. 그래서 `/data/future.json` 이 404 였고, 프록시가 없는
     * 배포에서는 Future Resources 카드가 전부 "–" 였다.
     *
     * 시즌 합계는 core 시즌 통계에서, 최근 경기는 eventlog 에서 받는다.
     * 덤으로 출전수가 정확해진다 — 예전 `apps = rows.length` 는 **명단에만
     * 든 경기까지** 세서 과대 집계였다(코리안리거에서 이미 고친 문제인데
     * 이 경로에는 반영되지 않았다).
     */
    /*
     * 2026-09-28 부터 **코리안리거와 같은 수집기(koreanPlayer)** 를 쓴다.
     * 예전에는 리그 합계와 최근 경기만 받아서 카드에 헤드샷·소속 엠블럼·나이·
     * 대회별(챔스·유로파·컨퍼런스) 줄이 없었다 — 같은 모양의 카드인데 한쪽만
     * 비어 보였다. 이제 두 탭이 같은 데이터 모양(players 배열)을 쓴다.
     * 사진은 코리안리거처럼 지난 회차 값을 이어받는다.
     */
    const carried = await prevPhotos('future.json');
    const got = await pool(FUTURE, 3, ([id, lg]) =>
      koreanPlayer(id, '', carried.get(String(id)), lg));
    const players = got.filter(Boolean);
    if (players.length) {
      await attachSofascore(players.map((p) => ({ id: p.id, name: p.name, age: p.age, target: p })));
      await attachFotmobRatings(players, 'future.json');
      /* ESPN 시즌 합계가 늦은 경기(최근 경기에는 있다)를 더한다 — 11-02 마스탄투오노 골이 합계에서 빠졌다 */
      const caught = catchUpStats(players, await prevPlayers('future.json'));
      if (caught) console.log(`    퓨처 리소스: ESPN 합계에 아직 없는 경기 ${caught}건 더함`);
      await save('future.json', { format: 2, players, season: SEASON, fetchedAt: new Date().toISOString() });
      console.log(`    퓨처 리소스 ${players.length}/${FUTURE.length}명`);
    } else if (await fileExists('future.json')) {
      note('퓨처 리소스', '0명 — 기존 파일 유지');
    } else {
      note('퓨처 리소스', '0명이고 기존 파일도 없음 — 화면이 빈칸이 된다');
    }
  }

  /* ── 코리안리거 (slow) ───────────────────────────────── */
  if (wants('slow')) {
    const carried = await prevPhotos('koreans.json');
    /* 선수 18명이 서로 무관하다 — 한 명씩 기다릴 이유가 없다.
       순서는 명단 순서 그대로 유지한다(화면 정렬은 앱이 따로 한다). */
    const got = await pool(KOREANS, 4, ([id, nameKo]) =>
      koreanPlayer(id, nameKo, carried.get(String(id))));
    const players = got.filter(Boolean);
    const games = await nationalGames();
    const year = new Date().getUTCFullYear();
    if (games.length) for (const p of players) p.national = nationalFor(games, p.id, year);
    if (players.length) {
      await attachSofascore(players.map((p) => ({ id: p.id, name: p.name, age: p.age, target: p })));
      await attachFotmobRatings(players, 'koreans.json');
      const caught = catchUpStats(players, await prevPlayers('koreans.json'));
      if (caught) console.log(`    코리안리거: ESPN 합계에 아직 없는 경기 ${caught}건 더함`);
      await save('koreans.json', {
        players, season: SEASON,
        nationalSource: NATIONAL_SOURCE, nationalGames: games,
        fetchedAt: new Date().toISOString(),
      });
      console.log(`    코리안리거 ${players.length}명`);
    } else if (await fileExists('koreans.json')) {
      note('코리안리거', '0명 — 기존 파일 유지');
    } else {
      note('코리안리거', '0명이고 기존 파일도 없음');
    }
  }

  /* ── FIFA 랭킹 (slow) ─────────────────────────────────
     국가대표 히어로의 팀명 아래 "FIFA 32위". 공식 API 는 인증·날짜 id 가
     필요해 위키백과가 공식 발표마다 갱신하는 데이터 모듈을 읽는다
     (출처·기준일을 파일에 같이 적는다). 실패하면 기존 파일을 그대로 둔다 —
     한 달에 한 번 바뀌는 값이라 며칠 늦어도 틀린 값은 아니다. */
  if (wants('slow')) {
    const r = await fifaRanking();
    if (r) {
      await save('fifa-ranking.json', r);
      console.log(`    FIFA 랭킹 ${Object.keys(r.ranks).length}개국 (${r.updated} 기준)`);
    } else {
      console.error('  ! FIFA 랭킹: 받지 못함 — 기존 파일 유지');
    }
  }

  /* SofaScore ID 기록 — 다음 회차가 이어받아 선수당 한 번만 찾는다 */
  if (wants('slow') && ssMapP) {
    /* 저장 직전에 한 번 더 — 이 회차가 도는 사이 다른 회차가 올린 기록도 합친다 */
    const ids = mergeIdMaps(await ssMapP, await publishedSsMap());
    await save('sofascore-ids.json', { format: 1, ids, updatedAt: new Date().toISOString() });
    console.log(
      `    SofaScore ID: 기록 ${ssStats.known} · 새로 찾음 ${ssStats.found} · 없음 ${ssStats.missing}` +
        (ssStats.failed ? ` · 확인 못 함 ${ssStats.failed}` : '') +
        (ssStats.deferred ? ` · 다음 회차로 ${ssStats.deferred}` : '') +
        (ssLimit.broken ? ' · ⚠ 위키데이터 한도 — 다음 회차에 이어서' : ''),
    );
  }

  /* all(버튼의 전체 갱신)이면 빠른·느린 두 기록을 다 새로 쓴다 */
  for (const name of [wants('fast') && 'meta.json', wants('slow') && 'meta-slow.json'].filter(Boolean)) {
    await save(name, {
      generatedAt: new Date().toISOString(),
      only: ONLY,
      codeVersion: CODE_VERSION,
      /* 이번 회차 TheSportsDB 점검 결과 — 사진을 찾을 일이 있었던 느린 회차에만 */
      ...(name === 'meta-slow.json' && tsdbPicked ? {
        tsdb: {
          ...tsdbPicked, statuses: Object.fromEntries(tsdbStatus),
          /* 이 키로 404 가 난 엔드포인트 — 시트에 "이 키로 안 되는 기능" 으로 보인다 */
          gone: [...tsdbGone],
          at: new Date().toISOString(),
        },
      } : {}),
      /* FotMob 부상 수집 결과 — 숨은 시트·점검용 */
      ...(name === 'meta-slow.json' && (injuryStats.ok || injuryStats.failed) ? {
        injuries: { ...injuryStats, unmatched: injuryStats.unmatched.slice(0, 40), at: new Date().toISOString() },
      } : {}),
      /* 부상 정보 점검 — 로스터를 받은 느린 회차에만 */
      ...(name === 'meta-slow.json' && Object.keys(injuryProbe.teams).length ? {
        injuryProbe: { ...injuryProbe, at: new Date().toISOString() },
      } : {}),
    });
  }

  if (problems.length) {
    console.error(`\n⚠ 문제 ${problems.length}건`);
    for (const p of problems) console.error(`  · ${p}`);
    /* 산출물이 아예 없는 경우만 실패로 본다 — 한 선수가 빠진 것으로
       워크플로를 빨갛게 만들면 아무도 안 보게 된다. */
    const fatal = problems.filter((p) => p.includes('기존 파일도 없음') || p.includes('빈칸'));
    if (fatal.length) {
      console.error('\n✗ 필수 산출물이 없다 — 실패로 처리한다');
      process.exitCode = 1;
    }
  }
  console.log('완료');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

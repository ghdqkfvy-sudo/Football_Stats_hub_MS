import test from 'node:test';
import assert from 'node:assert/strict';
import { dataFromPage, fotmobJson, fotmobPage, pageFor } from './fotmob.mjs';

const html = (pageProps) => `<html><script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">${JSON.stringify({ props: { pageProps } })}</script></html>`;

test('API 경로 → 공개 페이지', () => {
  assert.equal(pageFor('teams?id=8455&ccode3=KOR').url, 'https://www.fotmob.com/teams/8455/overview');
  assert.equal(pageFor('matchDetails?matchId=5795533').url, 'https://www.fotmob.com/match/5795533');
  assert.equal(pageFor('playerData?id=181069').url, 'https://www.fotmob.com/players/181069');
  assert.equal(pageFor('search/suggest?term=son'), null);
  assert.equal(pageFor('teams?id=../x'), null);
});

test('팀 · 경기 · 선수 데이터를 꺼낸다', () => {
  const team = { details: { id: 8455 }, squad: {} };
  assert.deepEqual(dataFromPage(html({ fallback: { 'team-8455': team } }), { kind: 'team', id: '8455' }), team);
  const match = { general: { matchId: '55' }, content: {} };
  assert.deepEqual(dataFromPage(html(match), { kind: 'match', id: '55' }), match);
  assert.deepEqual(dataFromPage(html({ data: { id: 7 } }), { kind: 'player', id: '7' }), { id: 7 });
});

test('다른 경기이거나 데이터가 없으면 던진다', () => {
  assert.throws(() => dataFromPage(html({ general: { matchId: '56' } }), { kind: 'match', id: '55' }), /아님/);
  assert.throws(() => dataFromPage('<html></html>', { kind: 'match', id: '55' }), /__NEXT_DATA__/);
});

test('Age 만큼 앞선 시각을 주고, 거절당하면 더 부르지 않는다', async (t) => {
  let calls = 0;
  let next = () => new Response(html({ general: { matchId: '55' } }), { headers: { age: '600' } });
  t.mock.method(globalThis, 'fetch', async () => { calls++; return next(); });
  const { at } = await fotmobPage('matchDetails?matchId=55');
  assert.ok(Math.abs(Date.now() - Date.parse(at) - 600_000) < 5000);
  next = () => new Response('{"code":"TURNSTILE_SILENT"}', { status: 403 });
  await assert.rejects(fotmobJson('matchDetails?matchId=55'), /HTTP 403/);
  await assert.rejects(fotmobJson('matchDetails?matchId=55'), /HTTP 403/);
  assert.equal(calls, 2);
});

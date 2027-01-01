#!/usr/bin/env bash
# Pages 배포 띄우기 — GitHub 가 가끔 HTTP 500 을 준다(2026-12-31). 몇 번 다시 해 보고,
# 끝내 안 되면 경고만 남긴다: 데이터는 이미 data 브랜치에 올라갔고(앱은 그 원본을 먼저 읽는다)
# 다음 수집 회차가 배포를 다시 띄운다.
for i in 1 2 3; do
  gh workflow run deploy-pages.yml --ref main && exit 0
  [ "$i" = 3 ] || sleep $((i * 10))
done
echo "::warning::Pages 배포를 띄우지 못했다(3번 시도) — 다음 수집 회차가 다시 띄운다"

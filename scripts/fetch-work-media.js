#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');

const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_PATH = path.join(ROOT_DIR, 'data/cache/work_media_cache.json');
const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const ANNICT_MEDIA_MAP = {
  'TV': 'TV',
  '映画': 'MOVIE',
  'OVA': 'OVA',
  'Web': 'WEB',
  'WEB': 'WEB',
  'その他': 'OTHER'
};

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function normalizeTitleKey(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　・:：!！?？「」『』()（）\-~〜,.、。]/g, '');
}

async function fetchHtml(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja,en;q=0.8' },
        signal: AbortSignal.timeout(15000)
      });
      if (res.status === 429) {
        await sleep(2000 * (i + 1));
        continue;
      }
      if (!res.ok) {
        await sleep(500 * (i + 1));
        continue;
      }
      return await res.text();
    } catch (e) {
      await sleep(700 * (i + 1));
    }
  }
  return null;
}

function parseAnnictDbPage(html) {
  const $ = cheerio.load(html);
  const rows = [];

  let maxPage = 1;
  $('a[href*="/db/works?page="]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/page=(\d+)/);
    if (m) {
      const p = parseInt(m[1], 10);
      if (p > maxPage) maxPage = p;
    }
  });

  $('tbody tr').each((_, tr) => {
    const $tds = $(tr).find('td');
    if ($tds.length < 4) return;
    const idHref = $tds.eq(0).find('a[href^="/works/"]').attr('href') || '';
    const idMatch = idHref.match(/\/works\/(\d+)/);
    if (!idMatch) return;
    const id = idMatch[1];

    // タイトルは3列目の最初のテキストノードまたは主要divから抽出
    const $titleCell = $tds.eq(2);
    const title = ($titleCell.find('div').first().text() || $titleCell.text() || '').trim();

    let mediaRaw = '';
    let malId = '';
    $tds.eq(3).find('dl > div').each((__, div) => {
      const dt = $(div).find('dt').text().trim();
      const dd = $(div).find('dd').text().trim();
      if (dt === 'メディア') {
        mediaRaw = dd;
      } else if (dt === 'MyAnimeList') {
        const malHref = $(div).find('a[href*="myanimelist.net/anime/"]').attr('href') || '';
        const mm = malHref.match(/\/anime\/(\d+)/);
        if (mm) malId = mm[1];
        else if (/^\d+$/.test(dd)) malId = dd;
      }
    });

    const media = ANNICT_MEDIA_MAP[mediaRaw] || 'OTHER';
    rows.push({ id, title, media, malId });
  });

  return { rows, maxPage };
}

async function fetchAllAnnictDbWorks() {
  console.log('[WorkMedia] Annict DB 1ページ目を取得中...');
  const firstHtml = await fetchHtml('https://annict.com/db/works?page=1');
  if (!firstHtml) throw new Error('Annict DB の取得に失敗しました');

  const first = parseAnnictDbPage(firstHtml);
  const lastPage = first.maxPage;
  console.log(`[WorkMedia] Annict DB 全 ${lastPage} ページを検出。並列取得を開始...`);

  const allRows = [...first.rows];
  const CONCURRENCY = 6;
  let failedPages = 0;

  for (let p = 2; p <= lastPage; p += CONCURRENCY) {
    const end = Math.min(p + CONCURRENCY - 1, lastPage);
    const batch = [];
    for (let page = p; page <= end; page++) {
      batch.push(fetchHtml(`https://annict.com/db/works?page=${page}`).then(html => ({ page, html })));
    }
    const results = await Promise.all(batch);
    for (const { page, html } of results) {
      if (!html) {
        failedPages++;
        console.warn(`\n[WorkMedia] page ${page} 取得失敗`);
        continue;
      }
      const parsed = parseAnnictDbPage(html);
      allRows.push(...parsed.rows);
    }
    process.stdout.write(`\r[WorkMedia] Annict DB 進捗: ${end}/${lastPage} ページ (${allRows.length} 作品)`);
    if (end < lastPage) await sleep(120);
  }
  process.stdout.write('\n');
  console.log(`[WorkMedia] Annict DB 完了: ${allRows.length} 件 (失敗ページ: ${failedPages})`);
  return allRows;
}

async function fetchAniListTvShorts() {
  console.log('[WorkMedia] AniList から日本のショートアニメ (TV_SHORT) を取得中...');
  const malIdSet = new Set();
  const titleNormSet = new Set();

  const query = `
    query($page: Int) {
      Page(page: $page, perPage: 50) {
        pageInfo { hasNextPage }
        media(type: ANIME, format: TV_SHORT, countryOfOrigin: JP) {
          id
          idMal
          duration
          title { native }
        }
      }
    }
  `;

  let page = 1;
  let hasNext = true;
  let totalFetched = 0;

  while (hasNext && page <= 120) {
    let ok = false;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await fetch(ANILIST_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ query, variables: { page } }),
          signal: AbortSignal.timeout(15000)
        });
        if (res.status === 429) {
          const retryAfter = parseInt(res.headers.get('retry-after') || '5', 10);
          const waitMs = Math.max(2000, retryAfter * 1000);
          process.stdout.write(`\n[WorkMedia] AniList 429待機 (${Math.round(waitMs / 1000)}s)...`);
          await sleep(waitMs);
          continue;
        }
        if (!res.ok) {
          await sleep(1000 * attempt);
          continue;
        }
        const json = await res.json();
        const pageData = json.data?.Page;
        if (!pageData) {
          await sleep(1000 * attempt);
          continue;
        }
        const list = pageData.media || [];
        for (const m of list) {
          totalFetched++;
          if (m.idMal) malIdSet.add(String(m.idMal));
          if (m.title?.native) {
            const nk = normalizeTitleKey(m.title.native);
            if (nk) titleNormSet.add(nk);
          }
        }
        hasNext = !!pageData.pageInfo?.hasNextPage && list.length > 0;
        ok = true;
        break;
      } catch (e) {
        await sleep(1000 * attempt);
      }
    }
    if (!ok) {
      console.warn(`\n[WorkMedia] AniList page ${page} 取得中断`);
      break;
    }
    process.stdout.write(`\r[WorkMedia] AniList TV_SHORT 進捗: page ${page} (${totalFetched} 件)`);
    page++;
    if (hasNext) await sleep(720);
  }
  process.stdout.write('\n');
  console.log(`[WorkMedia] AniList TV_SHORT 完了: ${totalFetched} 件 (MAL ID: ${malIdSet.size}, タイトル: ${titleNormSet.size})`);
  return { malIdSet, titleNormSet };
}

async function main() {
  const [annictRows, shortData] = await Promise.all([
    fetchAllAnnictDbWorks(),
    fetchAniListTvShorts()
  ]);

  const byId = {};
  const byTitle = {};
  const counts = { TV: 0, MOVIE: 0, SHORT: 0, OVA: 0, WEB: 0, OTHER: 0 };

  for (const row of annictRows) {
    let media = row.media;
    const isAniListShort =
      (row.malId && shortData.malIdSet.has(String(row.malId))) ||
      (row.title && shortData.titleNormSet.has(normalizeTitleKey(row.title)));

    // 劇場版・OVAはそのまま優先。TV / WEB / OTHER が AniList TV_SHORT に一致したら SHORT に分類
    if (isAniListShort && media !== 'MOVIE' && media !== 'OVA') {
      media = 'SHORT';
    }

    byId[row.id] = media;
    if (row.title && !byTitle[row.title]) {
      byTitle[row.title] = media;
    }
    counts[media] = (counts[media] || 0) + 1;
  }

  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    total: Object.keys(byId).length,
    counts,
    byId,
    byTitle
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload), 'utf8');
  console.log('[WorkMedia] 保存完了:', OUT_PATH, `(${Math.round(fs.statSync(OUT_PATH).size / 1024)} KB)`);
  console.log('[WorkMedia] 種別内訳:', counts);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[WorkMedia] エラー:', err);
    process.exit(1);
  });
}

module.exports = { fetchAllAnnictDbWorks, fetchAniListTvShorts };

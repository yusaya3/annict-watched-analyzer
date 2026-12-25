'use strict';

const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { writePopularSplitAssets, getShardIndex } = require('../../scripts/build-popular-split.js');

const ROOT_DIR = path.resolve(__dirname, '../..');
const isVercel = !!process.env.VERCEL;
const BUNDLED_RES_DIR = path.join(ROOT_DIR, 'static/res');
const WRITABLE_RES_DIR = isVercel ? '/tmp/res' : BUNDLED_RES_DIR;
const BUNDLED_POPULAR_DIR = path.join(BUNDLED_RES_DIR, 'popular');
const WRITABLE_POPULAR_DIR = path.join(WRITABLE_RES_DIR, 'popular');
const WORK_MEDIA_CACHE_PATH = path.join(ROOT_DIR, 'data/cache/work_media_cache.json');
const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const IMG_PREFIX = 'https://image.annict.com/';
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
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeTitleKey(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　・:：!！?？「」『』()（）\-~〜,.、。]/g, '');
}

function normalizeDbSeason(raw) {
  if (!raw) return '';
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s || s === '-' || s === '不明' || s === '未定') return '';
  const ym = s.match(/(\d{4})年\s*(冬|春|夏|秋)/);
  if (ym) return `${ym[1]}年${ym[2]}`;
  const yOnly = s.match(/(\d{4})年?/);
  if (yOnly) return `${yOnly[1]}年`;
  return '';
}

function isUsableImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (
    trimmed.includes('no-work-image') ||
    trimmed.includes('no-image') ||
    trimmed.includes('color-white-')
  ) {
    return false;
  }
  return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

async function fetchHtml(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'ja,en;q=0.8'
        },
        signal: AbortSignal.timeout(15000)
      });
      if (res.status === 429) {
        await sleep(2000 * (i + 1));
        continue;
      }
      if (!res.ok) {
        await sleep(450 * (i + 1));
        continue;
      }
      return await res.text();
    } catch (e) {
      await sleep(600 * (i + 1));
    }
  }
  return null;
}

/**
 * Annict DB (/db/works) の1ページHTMLから全作品メタデータを抽出
 */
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

    // サムネイル抽出 (webp 2x 優先 -> webp 1x -> img src)
    let image = '';
    const $imgTd = $tds.eq(1);
    $imgTd.find('source[type="image/webp"], source').each((__, s) => {
      if (image) return;
      const srcset = $(s).attr('srcset') || '';
      const m2x = srcset.match(/([^\s,]+)\s+2x/);
      if (m2x && isUsableImageUrl(m2x[1])) {
        image = m2x[1];
        return;
      }
      const first = srcset.split(',')[0].trim().split(' ')[0];
      if (isUsableImageUrl(first)) {
        image = first;
      }
    });
    if (!image) {
      const imgSrc = $imgTd.find('img').attr('src') || '';
      if (isUsableImageUrl(imgSrc)) image = imgSrc;
    }

    const $titleCell = $tds.eq(2);
    const title = ($titleCell.children('div').first().text() || $titleCell.find('div').first().text() || $titleCell.text() || '').trim();
    if (!title) return;

    let mediaRaw = '';
    let seasonRaw = '';
    let watchersCount = 0;
    let malId = '';
    let status = '公開';

    $tds.eq(3).find('dl > div').each((__, div) => {
      const dt = $(div).find('dt').text().trim();
      const dd = $(div).find('dd').text().trim();
      if (dt === 'メディア') {
        mediaRaw = dd;
      } else if (dt === 'リリース時期') {
        seasonRaw = dd;
      } else if (dt === 'ウォッチ数') {
        watchersCount = parseInt(dd.replace(/,/g, ''), 10) || 0;
      } else if (dt === 'MyAnimeList') {
        const malHref = $(div).find('a[href*="myanimelist.net/anime/"]').attr('href') || '';
        const mm = malHref.match(/\/anime\/(\d+)/);
        if (mm) malId = mm[1];
        else if (/^\d+$/.test(dd)) malId = dd;
      } else if (dt === 'ステータス') {
        status = dd;
      }
    });

    if (status && status !== '公開') return;

    rows.push({
      id,
      title,
      image,
      season: normalizeDbSeason(seasonRaw),
      media: ANNICT_MEDIA_MAP[mediaRaw] || 'OTHER',
      watchersCount,
      malId,
      status
    });
  });

  return { rows, maxPage };
}

function loadExistingPopularWorks() {
  const targetDir = fs.existsSync(path.join(WRITABLE_POPULAR_DIR, 'index.json'))
    ? WRITABLE_POPULAR_DIR
    : BUNDLED_POPULAR_DIR;
  const indexFile = path.join(targetDir, 'index.json');
  if (!fs.existsSync(indexFile)) {
    return { works: [], imgById: new Map(), generatedAt: null };
  }

  try {
    const idxData = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const imgById = new Map();
    for (let i = 0; i < 16; i++) {
      const shardFile = path.join(targetDir, `imgs_${String(i).padStart(2, '0')}.json`);
      if (fs.existsSync(shardFile)) {
        try {
          const shard = JSON.parse(fs.readFileSync(shardFile, 'utf8'));
          for (const [id, rawImg] of Object.entries(shard)) {
            if (!rawImg) continue;
            const fullUrl = rawImg.startsWith('http') ? rawImg : `${IMG_PREFIX}${rawImg}`;
            if (isUsableImageUrl(fullUrl)) {
              imgById.set(String(id), fullUrl);
            }
          }
        } catch (e) {}
      }
    }

    const works = (idxData.items || []).map(([id, title, season, mediaCode]) => {
      const sid = String(id);
      return {
        id: sid,
        title: title || '',
        season: season || '',
        media: mediaCode || '',
        image: imgById.get(sid) || '',
        url: `https://annict.com/works/${sid}`
      };
    });

    return { works, imgById, generatedAt: idxData.generatedAt || null };
  } catch (e) {
    return { works: [], imgById: new Map(), generatedAt: null };
  }
}

function loadWorkMediaCache() {
  try {
    if (fs.existsSync(WORK_MEDIA_CACHE_PATH)) {
      return JSON.parse(fs.readFileSync(WORK_MEDIA_CACHE_PATH, 'utf8'));
    }
  } catch (e) {}
  return null;
}

function saveWorkMediaCache(payload) {
  if (isVercel) return;
  try {
    fs.mkdirSync(path.dirname(WORK_MEDIA_CACHE_PATH), { recursive: true });
    fs.writeFileSync(WORK_MEDIA_CACHE_PATH, JSON.stringify(payload), 'utf8');
  } catch (e) {
    console.warn('[CatalogSync] work_media_cache.json 保存エラー:', e.message);
  }
}

async function fetchAniListTvShorts({ full = false, maxRecentPages = 2 } = {}) {
  const malIdSet = new Set();
  const titleNormSet = new Set();

  const sortArg = full ? '' : ', sort: ID_DESC';
  const query = `
    query($page: Int) {
      Page(page: $page, perPage: 50) {
        pageInfo { hasNextPage }
        media(type: ANIME, format: TV_SHORT, countryOfOrigin: JP${sortArg}) {
          id
          idMal
          title { native }
        }
      }
    }
  `;

  const maxPages = full ? 120 : Math.max(1, maxRecentPages);
  let page = 1;
  let hasNext = true;
  let totalFetched = 0;

  while (hasNext && page <= maxPages) {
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
          await sleep(Math.max(2000, retryAfter * 1000));
          continue;
        }
        if (!res.ok) {
          await sleep(800 * attempt);
          continue;
        }
        const json = await res.json();
        const pageData = json.data?.Page;
        if (!pageData) {
          await sleep(800 * attempt);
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
        await sleep(800 * attempt);
      }
    }
    if (!ok) break;
    page++;
    if (hasNext && page <= maxPages) await sleep(full ? 700 : 400);
  }

  return { malIdSet, titleNormSet, totalFetched };
}

async function resolveShortAnimeSets({ refreshShorts = false, recentOnly = false } = {}) {
  const existingCache = loadWorkMediaCache();
  const malIdSet = new Set(Array.isArray(existingCache?.shortMalIds) ? existingCache.shortMalIds.map(String) : []);
  const titleNormSet = new Set(Array.isArray(existingCache?.shortTitleNorms) ? existingCache.shortTitleNorms : []);

  // 旧形式キャッシュ（byId に SHORT があるが shortMalIds が未保存）の場合は全件取得で初回構築
  const needsFull = refreshShorts || (!recentOnly && malIdSet.size === 0);

  if (needsFull) {
    console.log('[CatalogSync] AniList から日本のショートアニメ (TV_SHORT) 全件を取得中...');
    const fetched = await fetchAniListTvShorts({ full: true });
    fetched.malIdSet.forEach(x => malIdSet.add(x));
    fetched.titleNormSet.forEach(x => titleNormSet.add(x));
    console.log(`[CatalogSync] AniList TV_SHORT 全件取得完了: ${fetched.totalFetched}件 (辞書計 MAL:${malIdSet.size} / タイトル:${titleNormSet.size})`);
  } else {
    // 差分更新（新着100件のみ・約1秒）
    const fetched = await fetchAniListTvShorts({ full: false, maxRecentPages: 2 });
    fetched.malIdSet.forEach(x => malIdSet.add(x));
    fetched.titleNormSet.forEach(x => titleNormSet.add(x));
    if (fetched.totalFetched > 0) {
      console.log(`[CatalogSync] AniList TV_SHORT 新着チェック完了: +確認${fetched.totalFetched}件 (辞書計 MAL:${malIdSet.size})`);
    }
  }

  return { malIdSet, titleNormSet };
}

function classifyRowMedia(row, shortData, fallbackMedia = '') {
  let media = row.media || fallbackMedia || 'OTHER';
  const isAniListShort =
    (row.malId && shortData.malIdSet.has(String(row.malId))) ||
    (row.title && shortData.titleNormSet.has(normalizeTitleKey(row.title)));

  if (isAniListShort && media !== 'MOVIE' && media !== 'OVA') {
    media = 'SHORT';
  } else if (fallbackMedia === 'SHORT' && media !== 'MOVIE' && media !== 'OVA') {
    media = 'SHORT';
  }
  return media;
}

/**
 * Annict DB 全公開作品を取得し、最新人気順・放送時期・作品種別・画像を丸ごと最新化する
 */
async function syncFullCatalog(options = {}) {
  const { refreshShorts = false, concurrency = 6 } = options;
  const startedAt = Date.now();
  const { works: existingWorks, imgById } = loadExistingPopularWorks();
  const existingMediaCache = loadWorkMediaCache();
  const prevById = existingMediaCache?.byId || {};

  console.log('[CatalogSync] Annict DB 1ページ目を取得中...');
  const firstHtml = await fetchHtml('https://annict.com/db/works?page=1');
  if (!firstHtml) throw new Error('Annict DB 1ページ目の取得に失敗しました');

  const first = parseAnnictDbPage(firstHtml);
  const lastPage = first.maxPage;
  console.log(`[CatalogSync] Annict DB 全 ${lastPage} ページを検出。全件同期を開始...`);

  // AniList TV_SHORT 辞書更新と Annict DB 全ページ取得を並行実行
  const shortPromise = resolveShortAnimeSets({ refreshShorts });

  const allRowsMap = new Map();
  for (const r of first.rows) {
    if (!allRowsMap.has(r.id)) allRowsMap.set(r.id, r);
  }

  let failedPages = 0;
  for (let p = 2; p <= lastPage; p += concurrency) {
    const end = Math.min(p + concurrency - 1, lastPage);
    const batch = [];
    for (let page = p; page <= end; page++) {
      batch.push(fetchHtml(`https://annict.com/db/works?page=${page}`).then(html => ({ page, html })));
    }
    const results = await Promise.all(batch);
    for (const { page, html } of results) {
      if (!html) {
        failedPages++;
        console.warn(`\n[CatalogSync] Annict DB page ${page} 取得失敗`);
        continue;
      }
      const parsed = parseAnnictDbPage(html);
      for (const r of parsed.rows) {
        if (!allRowsMap.has(r.id)) allRowsMap.set(r.id, r);
      }
    }
    if (process.stdout.isTTY) {
      process.stdout.write(`\r[CatalogSync] Annict DB 進捗: ${end}/${lastPage} ページ (${allRowsMap.size} 作品)`);
    }
    if (end < lastPage) await sleep(120);
  }
  if (process.stdout.isTTY) process.stdout.write('\n');

  const shortData = await shortPromise;
  const fetchedRows = Array.from(allRowsMap.values());

  // 破損防止ガード: 失敗ページが多いまたは件数が急減した場合は保存を中止
  if (failedPages > 5 || (existingWorks.length > 5000 && fetchedRows.length < existingWorks.length * 0.85)) {
    throw new Error(
      `Annict DB 全件同期を中断しました（取得: ${fetchedRows.length}件 / 既存: ${existingWorks.length}件 / 失敗ページ: ${failedPages}）`
    );
  }

  // ウォッチ数降順（同数はID降順）で最新の Annict 人気順に整列
  fetchedRows.sort((a, b) => {
    if (b.watchersCount !== a.watchersCount) return b.watchersCount - a.watchersCount;
    return (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0);
  });

  const byId = {};
  const byTitle = {};
  const counts = { TV: 0, MOVIE: 0, SHORT: 0, OVA: 0, WEB: 0, OTHER: 0 };
  const finalWorks = [];
  let withSeasonCount = 0;

  for (const row of fetchedRows) {
    const media = classifyRowMedia(row, shortData, prevById[row.id] || '');
    byId[row.id] = media;
    if (row.title && !byTitle[row.title]) {
      byTitle[row.title] = media;
    }
    counts[media] = (counts[media] || 0) + 1;
    if (row.season) withSeasonCount++;

    // Annict DB の最新有効画像を優先採用し、未設定時のみ既存キャッシュ画像をフォールバック
    const existingImg = imgById.get(row.id) || '';
    const image = row.image || existingImg || '';

    finalWorks.push({
      id: row.id,
      title: row.title,
      season: row.season,
      media,
      image,
      url: `https://annict.com/works/${row.id}`
    });
  }

  const generatedAt = new Date().toISOString();
  saveWorkMediaCache({
    version: 2,
    generatedAt,
    total: Object.keys(byId).length,
    counts,
    byId,
    byTitle,
    shortMalIds: Array.from(shortData.malIdSet),
    shortTitleNorms: Array.from(shortData.titleNormSet)
  });

  writePopularSplitAssets(finalWorks, WRITABLE_POPULAR_DIR);
  if (BUNDLED_POPULAR_DIR !== WRITABLE_POPULAR_DIR && !isVercel) {
    writePopularSplitAssets(finalWorks, BUNDLED_POPULAR_DIR);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[CatalogSync] 全件同期完了: ${finalWorks.length}作品 (時期あり: ${withSeasonCount}件 / 失敗ページ: ${failedPages} / ${elapsedSec}s / 1位: ${finalWorks[0]?.title})`
  );
  console.log('[CatalogSync] 種別内訳:', counts);

  return {
    total: finalWorks.length,
    withSeasonCount,
    failedPages,
    counts,
    topWork: finalWorks[0]?.title || '',
    generatedAt
  };
}

/**
 * Annict DB 先頭数ページ（デフォルト5ページ＝最新500件）を高速チェックし、
 * 新規作品追加・既存作品の放送時期/画像/種別補完を即時反映する
 */
async function syncNewestCatalog(maxCheckPages = 5) {
  const { works: existingWorks } = loadExistingPopularWorks();
  const existingMap = new Map();
  existingWorks.forEach((w, idx) => existingMap.set(String(w.id), { work: w, idx }));

  const existingMediaCache = loadWorkMediaCache();
  const shortData = {
    malIdSet: new Set(Array.isArray(existingMediaCache?.shortMalIds) ? existingMediaCache.shortMalIds.map(String) : []),
    titleNormSet: new Set(Array.isArray(existingMediaCache?.shortTitleNorms) ? existingMediaCache.shortTitleNorms : [])
  };
  const prevById = existingMediaCache?.byId || {};

  const pages = [];
  for (let p = 1; p <= maxCheckPages; p++) {
    pages.push(fetchHtml(`https://annict.com/db/works?page=${p}`).then(html => ({ p, html })));
  }
  const results = await Promise.all(pages);
  results.sort((a, b) => a.p - b.p);

  const fetchedRows = [];
  const seenRowIds = new Set();
  for (const { html } of results) {
    if (!html) continue;
    const parsed = parseAnnictDbPage(html);
    for (const r of parsed.rows) {
      if (!seenRowIds.has(r.id)) {
        seenRowIds.add(r.id);
        fetchedRows.push(r);
      }
    }
  }

  let added = 0;
  let updated = 0;
  const newWorks = [];
  const syncedWorks = [];

  for (const row of fetchedRows) {
    const media = classifyRowMedia(row, shortData, prevById[row.id] || '');
    const hit = existingMap.get(row.id);

    if (!hit) {
      const created = {
        id: row.id,
        title: row.title,
        season: row.season,
        media,
        image: row.image || '',
        url: `https://annict.com/works/${row.id}`
      };
      newWorks.push(created);
      syncedWorks.push({ ...created, isNew: true });
      added++;
      if (existingMediaCache) {
        existingMediaCache.byId[row.id] = media;
        if (row.title && !existingMediaCache.byTitle[row.title]) {
          existingMediaCache.byTitle[row.title] = media;
        }
      }
    } else {
      const target = hit.work;
      let changed = false;
      if (row.title && target.title !== row.title) { target.title = row.title; changed = true; }
      if (row.season && target.season !== row.season) { target.season = row.season; changed = true; }
      if (row.image && target.image !== row.image) { target.image = row.image; changed = true; }
      const targetNormMedia = ({ T: 'TV', M: 'MOVIE', S: 'SHORT', O: 'OVA', W: 'WEB', X: 'OTHER' }[target.media] || target.media || '');
      if (media && targetNormMedia !== media) { target.media = media; changed = true; }
      if (changed) {
        updated++;
        syncedWorks.push({
          id: target.id,
          title: target.title,
          season: target.season,
          media: media || targetNormMedia,
          image: target.image || '',
          url: target.url,
          isNew: false
        });
        if (existingMediaCache) {
          existingMediaCache.byId[row.id] = media;
          if (row.title) existingMediaCache.byTitle[row.title] = media;
        }
      }
    }
  }

  const finalWorks = added > 0 ? [...existingWorks, ...newWorks] : existingWorks;
  const generatedAt = new Date().toISOString();

  if (added > 0 || updated > 0) {
    try {
      writePopularSplitAssets(finalWorks, WRITABLE_POPULAR_DIR);
      if (BUNDLED_POPULAR_DIR !== WRITABLE_POPULAR_DIR && !isVercel) {
        writePopularSplitAssets(finalWorks, BUNDLED_POPULAR_DIR);
      }
      if (existingMediaCache && !isVercel) {
        existingMediaCache.generatedAt = generatedAt;
        existingMediaCache.total = Object.keys(existingMediaCache.byId || {}).length;
        saveWorkMediaCache(existingMediaCache);
      }
    } catch (e) {
      console.warn('[CatalogSync] 差分保存エラー:', e.message);
    }
  }

  console.log(`[CatalogSync] 高速差分同期完了: 新規 +${added}件 / 更新 ${updated}件 / 計 ${finalWorks.length}作品`);

  return {
    added,
    updated,
    total: finalWorks.length,
    generatedAt,
    syncedWorks
  };
}

module.exports = {
  normalizeDbSeason,
  parseAnnictDbPage,
  syncFullCatalog,
  syncNewestCatalog,
  loadExistingPopularWorks,
  getShardIndex
};

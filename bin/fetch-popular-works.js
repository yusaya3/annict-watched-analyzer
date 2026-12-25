#!/usr/bin/env node
'use strict';

const { syncFullCatalog } = require('../lib/services/annict-catalog-sync.js');

async function fetchPopularWorks(options = {}) {
  const res = await syncFullCatalog({ refreshShorts: true, ...options });
  return { count: res.total, ...res };
}

if (require.main === module) {
  fetchPopularWorks().catch(err => {
    console.error('[PopularWorks] エラー:', err);
    process.exit(1);
  });
}

module.exports = { fetchPopularWorks };

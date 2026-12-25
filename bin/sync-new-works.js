#!/usr/bin/env node
'use strict';

const { syncFullCatalog, syncNewestCatalog } = require('../lib/services/annict-catalog-sync.js');

async function syncNewestWorks(maxCheckPages = 5) {
  return await syncNewestCatalog(maxCheckPages);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const isFull = args.includes('--full') || args.includes('-f');
  const refreshShorts = args.includes('--refresh-shorts');

  const task = isFull
    ? syncFullCatalog({ refreshShorts })
    : syncNewestWorks(5);

  task.catch(err => {
    console.error('[SyncWorks] エラー:', err);
    process.exit(1);
  });
}

module.exports = { syncNewestWorks, syncFullCatalog };

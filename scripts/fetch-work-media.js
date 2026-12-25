#!/usr/bin/env node
'use strict';

const { syncFullCatalog } = require('../lib/services/annict-catalog-sync.js');

async function main() {
  await syncFullCatalog({ refreshShorts: true });
}

if (require.main === module) {
  main().catch(err => {
    console.error('[WorkMedia] エラー:', err);
    process.exit(1);
  });
}

module.exports = { syncFullCatalog };

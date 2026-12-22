'use strict';

/**
 * Syncs noice-watch/src/catalog.json from swiggy-hunter-v4.js (CFG.cats)
 * and noice-watch/src/filters.json from swiggy-telegram-bot/config.json.
 *
 * Run from repo root or noice-watch/:
 *   npm run sync-catalog
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const V4_PATH = path.join(REPO_ROOT, 'swiggy-hunter-v4.js');
const BOT_CONFIG_PATH = path.join(REPO_ROOT, 'swiggy-telegram-bot', 'config.json');
const OUT_CATALOG_PATH = path.join(__dirname, '..', 'src', 'catalog.json');
const OUT_FILTERS_PATH = path.join(__dirname, '..', 'src', 'filters.json');

function extractBalancedObject(source, marker) {
  const markerIdx = source.indexOf(marker);
  if (markerIdx === -1) {
    throw new Error(`Could not find marker "${marker}" in swiggy-hunter-v4.js`);
  }
  const openIdx = source.indexOf('{', markerIdx);
  if (openIdx === -1) {
    throw new Error(`Could not find opening brace after "${marker}"`);
  }

  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;

  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }

  throw new Error('Unbalanced object literal for CFG.cats');
}

function normalizeCats(rawCats) {
  const categories = {};
  let totalTasks = 0;

  for (const [displayKey, cat] of Object.entries(rawCats)) {
    const section = cat.section || 'Other';
    const cName = cat.cName || displayKey;

    if (cat.isCampaign && cat.campaignType === 'collection' && cat.collectionId) {
      totalTasks += 1;
      categories[displayKey] = {
        key: displayKey,
        categoryName: cName,
        section,
        kind: 'campaign-collection',
        collectionId: String(cat.collectionId),
        tasks: [
          {
            type: 'collection',
            collectionId: String(cat.collectionId),
            category: displayKey,
            categoryName: cName,
            name: cName,
            section,
            maxPages: 6,
            isTopDeal: false
          }
        ]
      };
      continue;
    }

    if (cat.campaignType === 'collection') {
      const tasks = (cat.subs || [])
        .filter((s) => s.id && /^\d+$/.test(String(s.id)))
        .map((s) => ({
          type: 'collection',
          collectionId: String(s.id),
          category: displayKey,
          categoryName: cName,
          name: s.name,
          section,
          maxPages: 3,
          isTopDeal: /top deals|crazy deals/i.test(s.name)
        }));
      totalTasks += tasks.length;
      categories[displayKey] = {
        key: displayKey,
        categoryName: cName,
        section,
        kind: 'collection',
        tasks
      };
      continue;
    }

    const tasks = (cat.subs || [])
      .filter((s) => s.id)
      .map((s) => ({
        type: 'filter',
        category: displayKey,
        categoryName: cName,
        name: s.name,
        filterName: s.name,
        filterId: String(s.id),
        taxonomyType: cat.tType || 'taxonomy 5',
        section,
        maxPages: 2,
        isTopDeal: /top deals|crazy deals/i.test(s.name)
      }));
    totalTasks += tasks.length;
    categories[displayKey] = {
      key: displayKey,
      categoryName: cName,
      section,
      kind: 'filter',
      taxonomyType: cat.tType || 'taxonomy 5',
      tasks
    };
  }

  return { categories, totalTasks };
}

function main() {
  const v4Source = fs.readFileSync(V4_PATH, 'utf8');
  const catsLiteral = extractBalancedObject(v4Source, 'cats: {');
  const rawCats = vm.runInNewContext(`(${catsLiteral})`, Object.create(null), { timeout: 1000 });
  const { categories, totalTasks } = normalizeCats(rawCats);

  const catalog = {
    source: 'swiggy-hunter-v4.js',
    categoryCount: Object.keys(categories).length,
    totalTasks,
    categories
  };

  fs.writeFileSync(OUT_CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n', 'utf8');

  let brandThresholds = {};
  let brandMaxPrices = {};
  if (fs.existsSync(BOT_CONFIG_PATH)) {
    const botCfg = JSON.parse(fs.readFileSync(BOT_CONFIG_PATH, 'utf8'));
    brandThresholds = botCfg.brandThresholds || {};
    brandMaxPrices = botCfg.brandMaxPrices || {};
  }

  const filters = {
    source: 'swiggy-telegram-bot/config.json',
    brandThresholds,
    brandMaxPrices
  };
  fs.writeFileSync(OUT_FILTERS_PATH, JSON.stringify(filters, null, 2) + '\n', 'utf8');

  console.log(
    `Synced ${catalog.categoryCount} categories (${catalog.totalTasks} normalized tasks) -> src/catalog.json`
  );
  console.log(
    `Synced ${Object.keys(brandThresholds).length} brandThresholds and ${Object.keys(brandMaxPrices).length} brandMaxPrices -> src/filters.json`
  );
}

main();

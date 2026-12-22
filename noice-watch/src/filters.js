'use strict';

const fs = require('fs');
const path = require('path');

let defaultFilters = { brandThresholds: {}, brandMaxPrices: {} };
try {
  const filtersPath = path.join(__dirname, 'filters.json');
  if (fs.existsSync(filtersPath)) {
    defaultFilters = JSON.parse(fs.readFileSync(filtersPath, 'utf8'));
  }
} catch {}

function buildBoundaryRegex(brandKey) {
  const keyLower = brandKey.toLowerCase().trim();
  const patternStr = keyLower
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\@/g, '[\\s@]+')
    .replace(/\\-/g, '[\\s\\-]+')
    .replace(/\\&/g, '(?:&|and)')
    .replace(/\\\s+/g, '[\\s\\-_]+');
  return new RegExp(`(^|[^a-zA-Z0-9])${patternStr}([^a-zA-Z0-9]|$)`, 'i');
}

function getBrandThresholdMatch(item, brandThresholds = defaultFilters.brandThresholds) {
  if (!brandThresholds || typeof brandThresholds !== 'object') return null;

  const brandLower = String(item.brand || '').trim().toLowerCase();
  const nameLower = String(item.name || '').trim().toLowerCase();
  const catLower = String(item.category || '').toLowerCase();
  const subCatLower = String(item.subCategory || '').toLowerCase();

  const sortedEntries = Object.entries(brandThresholds).sort((a, b) => b[0].length - a[0].length);

  for (const [brandKey, minDisc] of sortedEntries) {
    const threshold = typeof minDisc === 'number' ? minDisc : parseInt(minDisc, 10);
    if (!Number.isFinite(threshold)) continue;

    const keyLower = brandKey.toLowerCase().trim();
    if (!keyLower) continue;

    // Guard: Capsicum (Brand, NOT fresh capsicum / shimla mirch)
    if (keyLower === 'capsicum') {
      const isVegetableCat =
        catLower.includes('vegetable') ||
        catLower.includes('produce') ||
        subCatLower.includes('vegetable') ||
        subCatLower.includes('produce') ||
        catLower.includes('fresh') ||
        subCatLower.includes('fresh');
      const isVegName =
        /\b(?:green|red|yellow)\s+capsicum\b/i.test(nameLower) ||
        /\bcapsicum\s*[-–(]?\s*(?:green|red|yellow|shimla)\b/i.test(nameLower) ||
        /\bshimla\s*mirch\b/i.test(nameLower);
      if (isVegetableCat || isVegName) continue;
    }

    // Guard: ANT (Brand, NOT household insecticides / ant chalk)
    if (keyLower === 'ant') {
      const isPestControl =
        /\b(pest|insect|cockroach|roach|mosquito|bug|termite|lizard|rat|rodent)\b/i.test(nameLower) ||
        /\bant\s*(?:&|\band\b)?\s*.*?(killer|repellent|spray|chalk|bait|trap|powder)\b/i.test(nameLower) ||
        catLower.includes('pest') ||
        catLower.includes('cleaner') ||
        catLower.includes('repellent');
      if (isPestControl) continue;
    }

    // Guard: Noise (Brand, NOT "active noise cancellation")
    if (keyLower === 'noise') {
      const isNoiseFeature = /\b(active\s+noise|noise\s+(?:cancellation|cancelling|reduction|isolation|maker|makers))\b/i.test(nameLower);
      if (isNoiseFeature && brandLower !== 'noise') continue;
    }

    // Guard: Plush (Hygiene brand, NOT plush toys/cushions/blankets)
    if (keyLower === 'plush') {
      const isPlushObject = /\b(toy|toys|teddy|bear|cushion|cushions|pillow|pillows|blanket|blankets|throw|carpet|rug|slippers|velvet|fleece|plushie|plushies)\b/i.test(nameLower);
      if (isPlushObject && brandLower !== 'plush') continue;
    }

    // Guard: Lighting vs appliance dual-category brands
    if (['philips', 'bajaj', 'syska', 'havells', 'wipro'].includes(keyLower)) {
      const isLighting =
        /\b(bulb|bulbs|batten|battens|tubelight|tube\s*light|b22|e27|e14|cfl|night\s*lamp|led\s*light|spot\s*light|downlight|string\s*light|fairy\s*light|strip\s*light|rope\s*light)\b/i.test(nameLower) ||
        /\b\d+\s*w\s+(?:round\s+)?(?:led\s+)?bulb\b/i.test(nameLower);
      if (!isLighting) continue;
    }

    // Exact brand match (safe against generic labels & substring collisions like "cult" vs "cultured")
    if (brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy' && brandLower !== 'noice') {
      if (brandLower === keyLower) {
        return { brand: brandKey, threshold };
      }
    }

    const regex = buildBoundaryRegex(brandKey);
    if ((brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy' && regex.test(brandLower)) || regex.test(nameLower)) {
      return { brand: brandKey, threshold };
    }
  }

  return null;
}

function getBrandMaxPriceMatch(item, brandMaxPrices = defaultFilters.brandMaxPrices) {
  if (!brandMaxPrices || typeof brandMaxPrices !== 'object') return null;

  const brandLower = String(item.brand || '').trim().toLowerCase();
  const nameLower = String(item.name || '').trim().toLowerCase();

  for (const [brandKey, maxPriceVal] of Object.entries(brandMaxPrices)) {
    const maxPrice = typeof maxPriceVal === 'number' ? maxPriceVal : parseFloat(maxPriceVal);
    if (!Number.isFinite(maxPrice)) continue;

    const keyLower = brandKey.toLowerCase().trim();
    if (!keyLower) continue;

    if (brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy' && brandLower === keyLower) {
      return { brand: brandKey, maxPrice };
    }

    const regex = buildBoundaryRegex(brandKey);
    if ((brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy' && regex.test(brandLower)) || regex.test(nameLower)) {
      return { brand: brandKey, maxPrice };
    }
  }

  return null;
}

function isStaticCooldownCandidate(item) {
  const cat = String(item.category || '').toLowerCase();
  const sub = String(item.subCategory || '').toLowerCase();
  const name = String(item.name || '').toLowerCase();
  const brand = String(item.brand || '').toLowerCase();
  const text = `${brand} ${name} ${sub} ${cat}`;

  if (
    sub.includes('decor') ||
    name.includes('decor') ||
    name.includes('string light') ||
    name.includes('fairy light') ||
    name.includes('diya') ||
    name.includes('candle') ||
    name.includes('lamp') ||
    name.includes('curtain light')
  ) {
    return true;
  }

  if (
    sub.includes('cable') ||
    sub.includes('charger') ||
    sub.includes('battery') ||
    sub.includes('light') ||
    sub.includes('bulb') ||
    name.includes('cable') ||
    name.includes('charging') ||
    name.includes('cord') ||
    name.includes('adapter')
  ) {
    return true;
  }

  if (sub.includes('smartwatch') || name.includes('smartwatch') || name.includes('smart watch')) {
    return true;
  }

  if (
    /\b(dubstep|hammer|boat|bo-at|noise|goboult|boult|fire-boltt|fireboltt|nu republic|portronics|tizum|truke|tecsox|bersache|nvr|you bella|youbella|palmonas|meenaz|zeneme|tied ribbons|tiedribbons|desidiya|desi diya|rudraksh|bsb home|bsbhome|yellow chimes|shining diva|sukkhi|voylla|zaveri pearls|giva)\b/i.test(
      text
    )
  ) {
    return true;
  }

  if (
    sub.includes('necklace') ||
    sub.includes('bracelet') ||
    sub.includes('bangle') ||
    sub.includes('earring') ||
    sub.includes('jewel') ||
    sub.includes('anklet') ||
    name.includes('rakhi') ||
    name.includes('jhumk') ||
    name.includes('earring') ||
    name.includes('bracelet') ||
    name.includes('necklace') ||
    name.includes('bangle') ||
    name.includes('pendant') ||
    name.includes('studs') ||
    name.includes('evil eye')
  ) {
    return true;
  }

  if (
    sub.includes('footwear') ||
    name.includes('slipper') ||
    name.includes('clog') ||
    name.includes('slides') ||
    name.includes('sandals')
  ) {
    return true;
  }

  return false;
}

module.exports = {
  defaultFilters,
  getBrandThresholdMatch,
  getBrandMaxPriceMatch,
  isStaticCooldownCandidate
};

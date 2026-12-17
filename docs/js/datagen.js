// Генератор демонстрационного "мира": год закупок, заказов, возвратов и отзывов.
// Детерминированный (одинаковый seed -> одинаковые данные), чтобы цифры воспроизводились и тестировались.
// Сами данные в систему попадают не отсюда, а через имитацию API (mockapi.js) и ту же загрузку, что и боевая.
import { addDays, diffDays } from './periods.js';

export const WORLD_START = '2025-12-01';
export const WORLD_END = '2026-12-17';

// rate - заказов в день на площадке в начале периода; growth - рост спроса в месяц;
// season: winter - выше зимой, summer - выше летом; quality - качество товара 0..1 (влияет на оценки).
export const CATALOG = [
  { sku: 'TK-450', name: 'Термокружка 450 мл', ozon: 'TK-450-OZ', wb: '210400101', cost: 420, price: 990,
    rate: { ozon: 4.5, wb: 5.5 }, growth: 0.02, season: 'winter', returnP: 0.04, quality: 0.85,
    comm: { ozon: 0.14, wb: 0.16 }, log: { ozon: 85, wb: 70 }, adsP: 0.05, lead: 12, safety: 7, cover: 45 },
  { sku: 'NS-200', name: 'Беспроводные наушники NS-200', ozon: 'NS-200-OZ', wb: '210400102', cost: 1150, price: 2490,
    rate: { ozon: 2.6, wb: 2.2 }, growth: 0.03, season: 'winter', returnP: 0.09, quality: 0.62,
    comm: { ozon: 0.12, wb: 0.15 }, log: { ozon: 110, wb: 95 }, adsP: 0.08, lead: 35, safety: 10, cover: 60 },
  { sku: 'BG-20', name: 'Рюкзак городской 20 л', ozon: 'BG-20-OZ', wb: '210400103', cost: 900, price: 2190,
    rate: { ozon: 1.6, wb: 2.4 }, growth: 0.0, season: 'summer', returnP: 0.07, quality: 0.78,
    comm: { ozon: 0.15, wb: 0.17 }, log: { ozon: 130, wb: 120 }, adsP: 0.06, lead: 25, safety: 8, cover: 50 },
  { sku: 'CN-5', name: 'Набор контейнеров (5 шт.)', ozon: 'CN-5-OZ', wb: '210400104', cost: 380, price: 890,
    rate: { ozon: 3.2, wb: 3.8 }, growth: 0.01, season: 'flat', returnP: 0.03, quality: 0.9,
    comm: { ozon: 0.13, wb: 0.15 }, log: { ozon: 95, wb: 80 }, adsP: 0.04, lead: 14, safety: 7, cover: 40 },
  { sku: 'MS-G3', name: 'Игровая мышь G3', ozon: 'MS-G3-OZ', wb: '210400105', cost: 700, price: 1690,
    rate: { ozon: 2.8, wb: 2.0 }, growth: -0.03, season: 'flat', returnP: 0.13, quality: 0.55,
    comm: { ozon: 0.13, wb: 0.16 }, log: { ozon: 100, wb: 90 }, adsP: 0.10, lead: 30, safety: 10, cover: 45 },
  { sku: 'LP-7', name: 'Лампа настольная LED', ozon: 'LP-7-OZ', wb: '210400106', cost: 520, price: 1390,
    rate: { ozon: 1.8, wb: 1.6 }, growth: 0.015, season: 'winter', returnP: 0.05, quality: 0.8,
    comm: { ozon: 0.14, wb: 0.16 }, log: { ozon: 105, wb: 90 }, adsP: 0.05, lead: 21, safety: 7, cover: 45 },
];

const REASONS = {
  default: [['Передумал', 3], ['Не соответствует описанию', 2], ['Брак', 2], ['Повреждена упаковка', 1], ['Долгая доставка', 1]],
  'MS-G3': [['Брак', 6], ['Не соответствует описанию', 2], ['Передумал', 2]],
  'NS-200': [['Брак', 3], ['Не соответствует описанию', 3], ['Передумал', 2]],
  'BG-20': [['Не подошёл размер/объём', 4], ['Передумал', 3], ['Брак', 1]],
};

const PHRASES = {
  5: ['Отличный товар, всё как в описании.', 'Очень доволен покупкой, рекомендую!', 'Пришло быстро, качество на высоте.', 'Беру не первый раз, всё супер.'],
  4: ['Хороший товар за свои деньги.', 'В целом доволен, есть небольшие мелочи.', 'Неплохо, но упаковка могла быть лучше.'],
  3: ['Нормально, но ожидал большего.', 'Средне: работает, но есть замечания.'],
  2: ['Качество хуже, чем на фото.', 'Не оправдало ожиданий.'],
  1: ['Ужасно, вернул. Не покупайте.', 'Бракованный товар, деньги потрачены зря.'],
};
const ISSUES = {
  'MS-G3': ['Кнопка начала двойной клик через неделю.', 'Колёсико скрипит и заедает.', 'Сенсор срывается на коврике.'],
  'NS-200': ['Левый наушник отключается.', 'Звук тихий, быстро садится батарея.', 'Кейс плохо держит заряд.'],
  'BG-20': ['Молния заедает, лямки узкие.', 'Меньше, чем ожидал.'],
  default: ['Есть небольшой брак.', 'Пришло с царапиной.'],
};

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function poisson(lambda, rand) {
  if (lambda <= 0) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * (rand() + rand() + rand() + rand() - 2) * 1.7));
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= rand(); } while (p > L);
  return k - 1;
}
const pickWeighted = (list, rand) => {
  const total = list.reduce((a, [, w]) => a + w, 0);
  let r = rand() * total;
  for (const [v, w] of list) { r -= w; if (r <= 0) return v; }
  return list.at(-1)[0];
};
function ratingFor(q, rand) {
  const lo = [0.12, 0.10, 0.13, 0.25, 0.40], hi = [0.02, 0.02, 0.05, 0.16, 0.75];
  const t = Math.min(1, Math.max(0, (q - 0.55) / 0.35));
  const w = lo.map((x, i) => x + (hi[i] - x) * t);
  let r = rand();
  for (let i = 0; i < 5; i++) { r -= w[i]; if (r <= 0) return i + 1; }
  return 5;
}

function seasonFactor(kind, date) {
  const m = Number(date.slice(5, 7));
  if (kind === 'winter') return [1.35, 1.2, 1.0, 0.85, 0.75, 0.7, 0.7, 0.75, 0.9, 1.05, 1.3, 1.5][m - 1];
  if (kind === 'summer') return [0.75, 0.75, 0.9, 1.05, 1.25, 1.35, 1.35, 1.3, 1.1, 0.9, 0.8, 0.85][m - 1];
  return 1;
}

export function generateWorld(seed = 20261217) {
  const rand = rng(seed);
  const days = diffDays(WORLD_START, WORLD_END);
  const world = { purchases: [], orders: [], returns: [], reviews: [], pos: [] };
  let poN = 0;

  for (const p of CATALOG) {
    let stock = 0;
    const incoming = []; // {arrive, qty}
    const rateTotal = p.rate.ozon + p.rate.wb;
    const order = (d, arrive) => {
      const qty = Math.max(10, Math.round(rateTotal * p.cover * (0.8 + rand() * 0.4)));
      const drift = 1 + 0.025 * (d / 90) + (rand() - 0.5) * 0.06;
      const cost = Math.round(p.cost * drift);
      incoming.push({ arrive, qty, cost });
      world.pos.push({ sku: p.sku, placed: addDays(WORLD_START, d), arrive: addDays(WORLD_START, arrive), qty, cost });
    };
    order(0, 0);

    for (let d = 0; d <= days; d++) {
      const date = addDays(WORLD_START, d);
      for (const po of incoming.filter((x) => x.arrive === d)) {
        stock += po.qty;
        world.purchases.push({ externalId: `PO-${String(++poN).padStart(4, '0')}`, sku: p.sku, date, qty: po.qty, unitCost: po.cost });
      }
      const arrivedIdx = incoming.findIndex((x) => x.arrive === d);
      if (arrivedIdx >= 0) incoming.splice(0, incoming.length, ...incoming.filter((x) => x.arrive !== d));
      const onWay = incoming.reduce((a, x) => a + x.qty, 0);
      if (stock + onWay <= rateTotal * (p.lead + p.safety + 3) && d + p.lead <= days + 20) order(d, d + p.lead + Math.round((rand() - 0.5) * 6));

      const trend = Math.pow(1 + p.growth, d / 30);
      const weekday = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) ? 1.15 : 1;
      const month = date.slice(5, 10);
      const bf = month >= '11-26' && month <= '11-30' ? 1.7 : 1;
      const holiday = month >= '12-10' && month <= '12-31' && p.season === 'winter' ? 1.15 : 1;
      const promo = bf > 1 ? 0.85 : 1;

      for (const mp of ['ozon', 'wb']) {
        const lambda = p.rate[mp] * trend * seasonFactor(p.season, date) * weekday * bf * holiday;
        const want = poisson(lambda, rand);
        const qty = Math.min(want, stock);
        if (qty <= 0) continue;
        stock -= qty;
        const price = Math.round(p.price * (1 + 0.04 * (d / 365)) * promo / 10) * 10;
        const ads = p.adsP * (d < 30 ? 1.6 : 1) * (0.8 + rand() * 0.5);
        const prefix = mp === 'ozon' ? 'OZ' : 'WB';
        const externalId = `${prefix}-${date.replaceAll('-', '')}-${p.sku}`;
        world.orders.push({
          marketplace: mp, listingId: mp === 'ozon' ? p.ozon : p.wb, externalId, date, qty, price,
          fees: { commission: Math.round(price * qty * p.comm[mp]), logistics: p.log[mp] * qty, ads: Math.round(price * qty * ads) },
        });
        // возвраты и отзывы по единицам
        let returned = 0;
        for (let u = 0; u < qty; u++) {
          if (rand() < p.returnP) returned++;
          if (rand() < 0.08) {
            const rd = addDays(date, 2 + Math.floor(rand() * 11));
            if (rd <= WORLD_END) {
              const rating = ratingFor(p.quality, rand);
              const base = PHRASES[rating][Math.floor(rand() * PHRASES[rating].length)];
              const iss = rating <= 3 ? ` ${(ISSUES[p.sku] ?? ISSUES.default)[Math.floor(rand() * (ISSUES[p.sku] ?? ISSUES.default).length)]}` : '';
              world.reviews.push({ marketplace: mp, listingId: mp === 'ozon' ? p.ozon : p.wb,
                externalId: `RV-${prefix}-${externalId.slice(3)}-${u}`, date: rd, rating, text: base + iss });
            }
          }
        }
        if (returned > 0) {
          const rd = addDays(date, 3 + Math.floor(rand() * 16));
          if (rd <= WORLD_END) {
            world.returns.push({ marketplace: mp, saleExternalId: externalId, externalId: `RT-${externalId}`, date: rd, qty: returned,
              reason: pickWeighted(REASONS[p.sku] ?? REASONS.default, rand) });
          }
        }
      }
    }
  }
  return world;
}

// Выгрузка продаж и возвратов Wildberries в файл wb-sales.json (только чтение).
// Запуск (токен вводится в консоли, нигде не сохраняется и в файл не пишется):
//   $env:WB_TOKEN = Read-Host "Токен WB"
//   node scripts/wb-pull.mjs 90
// Дальше файл загружается на вкладке «API» сайта: «Загрузить файл продаж WB».
//
// Скрипт сам ждёт, сколько просит WB (заголовок X-Ratelimit-Retry), и печатает всё, что видит:
// статус, заголовки лимитов, тело ответа при ошибке. По этому выводу видно, кто и почему режет запросы.
import { writeFileSync } from 'node:fs';

const token = process.env.WB_TOKEN;
if (!token) { console.error('Задайте токен: $env:WB_TOKEN = Read-Host "Токен WB"'); process.exit(1); }
const days = Number(process.argv[2]) || 90;
const dateFrom = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
const url = `https://statistics-api.wildberries.ru/api/v1/supplier/sales?dateFrom=${dateFrom}&flag=0`;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

console.log(`Продажи WB с ${dateFrom} (${days} дн.)`);
for (let attempt = 1; attempt <= 15; attempt++) {
  let res;
  try { res = await fetch(url, { headers: { Authorization: token } }); }
  catch (e) { console.error(`Попытка ${attempt}: нет ответа (${e.message})`); await sleep(30); continue; }
  const limits = [...res.headers].filter(([k]) => k.toLowerCase().includes('ratelimit') || k.toLowerCase() === 'retry-after');
  console.log(`Попытка ${attempt}: статус ${res.status}${limits.length ? ', ' + limits.map(([k, v]) => `${k}=${v}`).join(', ') : ''}`);
  if (res.status === 429) {
    const wait = Number(res.headers.get('x-ratelimit-retry') || res.headers.get('retry-after') || 0) || 65;
    console.log(`  WB просит подождать ${wait} с, жду…`);
    await sleep(wait + 2);
    continue;
  }
  const text = await res.text();
  if (!res.ok) { console.error('  Ответ WB:', text.slice(0, 500)); process.exit(2); }
  const rows = JSON.parse(text);
  writeFileSync('wb-sales.json', JSON.stringify(rows));
  const dates = rows.map((r) => String(r.date).slice(0, 10)).sort();
  console.log(`Готово: строк ${rows.length}, с ${dates[0] ?? '—'} по ${dates.at(-1) ?? '—'}. Файл: wb-sales.json`);
  process.exit(0);
}
console.error('WB так и не снял ограничение за 15 попыток. Значит, метод продаж кто-то ещё использует этим токеном: выпустите отдельный токен.');
process.exit(3);

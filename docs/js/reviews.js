// Отзывы: правила автоответов. Решение принимает чистая функция decide(), её легко проверять тестом.
// На боевом сервере тот же цикл запускается планировщиком, а ответ уходит в API площадки;
// здесь ответ сохраняется в базе (имитация отправки).

export const DEFAULT_AUTO_REPLY = {
  enabled: true,
  // auto - ответить сразу шаблоном; draft - подготовить черновик, ответ подтверждает человек;
  // escalate - только человек (негатив): в очередь с черновиком от ИИ.
  rules: { 5: 'auto', 4: 'auto', 3: 'draft', 2: 'escalate', 1: 'escalate' },
};

export const TEMPLATES = {
  5: ['Спасибо за отзыв о товаре «{product}»! Очень рады, что всё понравилось. Будем рады видеть вас снова!',
      'Благодарим за высокую оценку! Нам важно, что «{product}» оправдал ожидания. Хорошего вам дня!'],
  4: ['Спасибо за отзыв! Рады, что «{product}» вам в целом понравился. Если есть пожелания по улучшению, напишите нам: мы их учтём.',
      'Благодарим за оценку «{product}»! Будем работать над мелочами, чтобы в следующий раз было на 5 из 5.'],
  3: ['Спасибо, что поделились мнением о «{product}». Нам жаль, что товар оправдал ожидания не полностью. Расскажите, что именно не устроило, и мы постараемся помочь.'],
  2: ['Нам очень жаль, что «{product}» вас разочаровал. Пожалуйста, напишите нам, и мы разберёмся в ситуации и предложим решение.'],
  1: ['Приносим извинения за неудобства с «{product}». Мы обязательно разберёмся: напишите нам, и мы вернём вам деньги или заменим товар.'],
};

export function templateFor(review) {
  const list = TEMPLATES[review.rating] ?? TEMPLATES[3];
  return list[review.id % list.length].replaceAll('{product}', review.product ?? 'товар');
}

export function decide(review, settings = DEFAULT_AUTO_REPLY) {
  if (review.answer) return 'skip';
  if (!settings.enabled) return 'draft';
  return settings.rules[review.rating] ?? 'escalate';
}

// Обработать неотвеченные отзывы за период: auto отправляем, остальные считаем для очереди.
export function runAutoReplies(store, { from, to }) {
  const settings = store.getSetting('auto_reply', DEFAULT_AUTO_REPLY);
  const out = { auto: 0, draft: 0, escalate: 0 };
  const pending = store.listReviews({ from, to, onlyUnanswered: true, limit: 100000 });
  store.tx(() => {
    for (const r of pending) {
      const d = decide(r, settings);
      if (d === 'auto') { store.setReviewAnswer(r.id, templateFor(r), 'auto'); out.auto++; }
      else if (d === 'draft') out.draft++;
      else if (d === 'escalate') out.escalate++;
    }
  });
  return out;
}

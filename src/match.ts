/**
 * Чистая логика отбора сообщений: режимы сравнения и отсечка по времени.
 * Без зависимостей от Telegram, чтобы её можно было покрыть юнит-тестами.
 */

export type Mode = "exact" | "contains";

/** Приводит текст к виду для сравнения: без пробелов по краям и без учёта регистра. */
export function normalize(text: string): string {
  return text.trim().toLocaleLowerCase();
}

/**
 * Проверяет, подходит ли текст сообщения под запрос.
 * exact    — «подстрочно»: текст сообщения целиком совпадает с запросом.
 * contains — «по контексту»: запрос встречается внутри текста как подстрока.
 * Пустой текст (стикер, медиа без подписи) не подходит никогда.
 */
export function matches(mode: Mode, query: string, text: string | undefined | null): boolean {
  if (!text) return false;
  const t = normalize(text);
  const q = normalize(query);
  if (!t || !q) return false;
  return mode === "exact" ? t === q : t.includes(q);
}

/** Сообщение учитывается, только если отправлено строго раньше отсечки (секунды Unix, время сервера). */
export function isBeforeCutoff(messageDate: number, cutoff: number): boolean {
  return messageDate < cutoff;
}

/** Делит массив на пачки заданного размера (Telegram удаляет максимум 100 id за запрос). */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

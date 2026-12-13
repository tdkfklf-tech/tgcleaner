/**
 * Чистая логика отбора сообщений: режимы сравнения и отсечка по времени.
 * Без зависимостей от Telegram, чтобы её можно было покрыть юнит-тестами.
 */

export type Mode = "exact" | "contains";

/**
 * Приводит текст к виду для сравнения, чтобы невидимые различия не мешали находить сообщения:
 * - регистр не важен, «ё» считается как «е»;
 * - похожие символы Юникода сводятся к одному виду (NFKC: «ﬁ» → «fi», полноширинные буквы и т. п.);
 * - невидимые символы (нулевой ширины, мягкий перенос) удаляются;
 * - любые пробелы, переносы строк и неразрывные пробелы считаются одним пробелом.
 */
export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "")
    .toLocaleLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();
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

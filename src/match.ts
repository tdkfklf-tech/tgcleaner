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
  if (mode === "exact") return t === q;
  if (t.includes(q)) return true;
  // Номера, IBAN, телефоны и коды часто пишут по-разному: с пробелами, дефисами, точками или слэшами
  // («DE89 3704 0044…», «+7 999 123-45-67»). Если в запросе есть хотя бы 4 цифры, сравниваем и без этих знаков.
  if (isCodeLike(q)) return compact(t).includes(compact(q));
  return false;
}

/** Запрос похож на номер или код: в нём не меньше 4 цифр. */
export function isCodeLike(q: string): boolean {
  return (q.match(/\d/g)?.length ?? 0) >= 4;
}

/** Убирает разделители, которыми обычно разбивают номера. */
function compact(s: string): string {
  return s.replace(/[\s\-–—.\/()+_]/g, "");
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

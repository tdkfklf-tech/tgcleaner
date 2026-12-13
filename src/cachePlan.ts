/**
 * Чистая логика локального кэша: что загружать в каждом чате и как объединять данные.
 * Без IndexedDB и Telegram, чтобы её можно было проверить тестами.
 */

/** Одно моё сообщение: id, дата (секунды Unix, время сервера), текст или подпись к медиа. */
export type CachedMessage = [id: number, date: number, text: string];

export interface ChatCache {
  key: string;
  /** Отсечка поиска, на момент которой кэш чата полон: все мои сообщения раньше неё в нём есть. */
  syncedUntil: number;
  /**
   * id последнего сообщения чата (от кого угодно), которое уже учтено в кэше.
   * Если верхнее сообщение чата не новее, в чате ничего не происходило и запросы не нужны.
   */
  topSeen?: number;
  messages: CachedMessage[];
}

/** Через сколько дней кэш перестаёт считаться надёжным и запускается полный проход. */
export const FULL_RESCAN_DAYS = 7;

export type ChatPlan =
  | { kind: "skip" }
  | { kind: "history"; fromId: number; ownMinId: number }
  | { kind: "incremental"; minId: number }
  | { kind: "full" };

/** Если новых сообщений в чате больше этого числа, дешевле искать только свои через поиск. */
export const HISTORY_LIMIT = 300;

export interface DialogState {
  /** id верхнего сообщения чата. */
  topId: number;
  /** Дата верхнего сообщения. */
  lastDate: number;
  /** id сообщений в чате идут подряд (супергруппы и каналы), и разницу можно считать числом новых. */
  sequentialIds: boolean;
}

/**
 * Решает, что делать с чатом.
 * skip        — в чате нет ничего нового с прошлой синхронизации, хватает кэша;
 * history     — новых сообщений немного: дочитать ленту чата от известного места (лёгкий запрос
 *               с мягкими лимитами) и взять из неё свои сообщения;
 * incremental — новых сообщений много: найти через поиск только свои, новее последнего известного id;
 * full        — загрузить всё заново (кэша нет или он не относится к текущему полному проходу).
 * validSince  — кэш чата годится, только если он обновлён не раньше этого момента (начало полного прохода).
 */
export function planChat(entry: ChatCache | undefined, d: DialogState, validSince: number): ChatPlan {
  if (!entry || entry.syncedUntil < validSince) return { kind: "full" };
  const ownMinId = entry.messages.reduce((m, [id]) => Math.max(m, id), 0);
  if (entry.topSeen !== undefined) {
    if (d.topId <= entry.topSeen) return { kind: "skip" };
    if (!d.sequentialIds || d.topId - entry.topSeen <= HISTORY_LIMIT) {
      return { kind: "history", fromId: entry.topSeen, ownMinId };
    }
    return { kind: "incremental", minId: ownMinId };
  }
  if (d.lastDate < entry.syncedUntil) return { kind: "skip" };
  return { kind: "incremental", minId: ownMinId };
}

/**
 * Полный проход: с какого момента кэш считается действительным.
 * Новый проход начинается по кнопке или если прошлый завершился больше FULL_RESCAN_DAYS назад.
 * Незавершённый проход (например, прерванный первый поиск) продолжается, а не начинается заново:
 * чаты, уже пройденные в нём, повторно не загружаются.
 */
export function fullPassStart(
  meta: { lastFullScan?: number; fullPassStart?: number },
  now: number,
  forced: boolean,
): { start: number; isNew: boolean } {
  if (forced) return { start: now, isNew: true };
  const inProgress = meta.fullPassStart !== undefined && meta.fullPassStart > (meta.lastFullScan ?? -1);
  if (inProgress) return { start: meta.fullPassStart!, isNew: false };
  if (meta.lastFullScan !== undefined && now - meta.lastFullScan <= FULL_RESCAN_DAYS * 24 * 3600) {
    return { start: 0, isNew: false }; // проход не нужен: годится любой кэш
  }
  return { start: now, isNew: true };
}

/** Добавляет новые сообщения к кэшу, заменяя записи с тем же id. */
export function mergeMessages(old: CachedMessage[], fresh: CachedMessage[]): CachedMessage[] {
  const byId = new Map<number, CachedMessage>();
  for (const m of old) byId.set(m[0], m);
  for (const m of fresh) byId.set(m[0], m);
  return [...byId.values()].sort((a, b) => a[0] - b[0]);
}

/**
 * Применяет результат сверки с сервером: удалённые сообщения убираются из кэша,
 * у отредактированных обновляется текст.
 */
export function applyServerCheck(
  messages: CachedMessage[],
  checked: Map<number, CachedMessage | null>,
): CachedMessage[] {
  const out: CachedMessage[] = [];
  for (const m of messages) {
    if (!checked.has(m[0])) out.push(m);
    else {
      const now = checked.get(m[0]);
      if (now) out.push(now);
    }
  }
  return out;
}

/** Убирает из кэша сообщения, которые мы удалили. */
export function withoutIds(messages: CachedMessage[], ids: Iterable<number>): CachedMessage[] {
  const gone = new Set(ids);
  return messages.filter(([id]) => !gone.has(id));
}

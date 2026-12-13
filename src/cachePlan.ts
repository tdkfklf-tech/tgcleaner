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
  messages: CachedMessage[];
}

/** Через сколько дней кэш перестаёт считаться надёжным и запускается полный проход. */
export const FULL_RESCAN_DAYS = 7;

export type ChatPlan = { kind: "skip" } | { kind: "incremental"; minId: number } | { kind: "full" };

/**
 * Решает, что делать с чатом.
 * skip        — после прошлой синхронизации в чате не было новых сообщений, хватает кэша;
 * incremental — догрузить только сообщения новее последнего известного id;
 * full        — загрузить всё заново (кэша нет или запрошена полная проверка).
 */
export function planChat(entry: ChatCache | undefined, lastMessageDate: number, full: boolean): ChatPlan {
  if (full || !entry) return { kind: "full" };
  if (lastMessageDate < entry.syncedUntil) return { kind: "skip" };
  const maxId = entry.messages.reduce((m, [id]) => Math.max(m, id), 0);
  return { kind: "incremental", minId: maxId };
}

/** Нужен ли полный проход по всем чатам: его просили явно или кэш старше FULL_RESCAN_DAYS. */
export function needsFullRescan(lastFullScan: number | undefined, now: number, forced: boolean): boolean {
  if (forced || !lastFullScan) return true;
  return now - lastFullScan > FULL_RESCAN_DAYS * 24 * 3600;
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

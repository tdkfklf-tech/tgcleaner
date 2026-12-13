/** Где искать сообщения: по типам чатов или в выбранных вручную чатах. */

export type ChatKind = "private" | "bots" | "groups" | "channels" | "saved";

export interface Scope {
  kinds: Record<ChatKind, boolean>;
  /** Искать и в архиве. */
  archived: boolean;
  /** Если задано и не пусто — искать только в этих чатах (ключи чатов), типы игнорируются. */
  chats?: string[];
}

export const KIND_LABELS: Record<ChatKind, string> = {
  private: "Личные",
  bots: "Боты",
  groups: "Группы",
  channels: "Каналы",
  saved: "Избранное",
};

export const DEFAULT_SCOPE: Scope = {
  kinds: { private: true, bots: true, groups: true, channels: true, saved: true },
  archived: true,
};

/** Ищем везде: только такой поиск может завершить полный проход кэша. */
export function isEverywhere(s: Scope): boolean {
  return !s.chats?.length && s.archived && Object.values(s.kinds).every(Boolean);
}

export interface ChatInfo {
  key: string;
  kind: ChatKind;
  archived: boolean;
}

export function inScope(c: ChatInfo, s: Scope): boolean {
  if (s.chats?.length) return s.chats.includes(c.key);
  if (c.archived && !s.archived) return false;
  return s.kinds[c.kind];
}

const KEY = "tgcleaner.scope";

/** Типы и архив запоминаются на устройстве; ручной выбор чатов — только до перезагрузки страницы. */
export function loadScope(): Scope {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULT_SCOPE);
    const s = JSON.parse(raw) as Scope;
    return { kinds: { ...DEFAULT_SCOPE.kinds, ...s.kinds }, archived: s.archived ?? true };
  } catch {
    return structuredClone(DEFAULT_SCOPE);
  }
}

export function saveScope(s: Scope): void {
  localStorage.setItem(KEY, JSON.stringify({ kinds: s.kinds, archived: s.archived }));
}

export function describeScope(s: Scope): string {
  if (s.chats?.length) return `только выбранные чаты: ${s.chats.length}`;
  if (isEverywhere(s)) return "все чаты, включая архив";
  const kinds = (Object.keys(s.kinds) as ChatKind[]).filter((k) => s.kinds[k]).map((k) => KIND_LABELS[k].toLowerCase());
  return `${kinds.join(", ") || "ничего не выбрано"}${s.archived ? ", с архивом" : ", без архива"}`;
}

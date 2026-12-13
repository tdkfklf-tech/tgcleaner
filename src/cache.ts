/**
 * Хранилище кэша в IndexedDB этого браузера. Здесь лежат тексты ваших собственных сообщений,
 * чтобы повторные поиски не загружали их из Telegram заново. Кэш стирается при выходе из аккаунта.
 */
import type { ChatCache } from "./cachePlan";

const DB_NAME = "tgcleaner-cache";
const CHATS = "chats";
const META = "meta";

export interface CacheMeta {
  userId: string;
  lastFullScan?: number;
  /** Начало текущего (возможно, незавершённого) полного прохода. */
  fullPassStart?: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(CHATS, { keyPath: "key" });
      req.result.createObjectStore(META);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB заблокирована другой вкладкой"));
  });
  dbPromise.catch(() => (dbPromise = null));
  return dbPromise;
}

function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function getAllChats(): Promise<Map<string, ChatCache>> {
  const all = await run<ChatCache[]>(CHATS, "readonly", (s) => s.getAll() as IDBRequest<ChatCache[]>);
  return new Map(all.map((c) => [c.key, c]));
}

export function putChat(entry: ChatCache): Promise<IDBValidKey> {
  return run(CHATS, "readwrite", (s) => s.put(entry));
}

export async function getMeta(): Promise<CacheMeta | undefined> {
  return run<CacheMeta | undefined>(META, "readonly", (s) => s.get("meta") as IDBRequest<CacheMeta | undefined>);
}

export function putMeta(meta: CacheMeta): Promise<IDBValidKey> {
  return run(META, "readwrite", (s) => s.put(meta, "meta"));
}

/** Полностью стирает кэш (при выходе, смене аккаунта или по кнопке). */
export async function clearCache(): Promise<void> {
  await run(CHATS, "readwrite", (s) => s.clear());
  await run(META, "readwrite", (s) => s.clear());
}

/** Кэш принадлежит конкретному аккаунту: если вошёл другой, старые данные стираются. */
export async function ensureOwner(userId: string): Promise<CacheMeta> {
  const meta = await getMeta();
  if (meta?.userId === userId) return meta;
  await clearCache();
  const fresh: CacheMeta = { userId };
  await putMeta(fresh);
  return fresh;
}

export async function cacheStats(): Promise<{ chats: number; messages: number; lastFullScan?: number }> {
  const [chats, meta] = await Promise.all([getAllChats(), getMeta()]);
  let messages = 0;
  for (const c of chats.values()) messages += c.messages.length;
  return { chats: chats.size, messages, lastFullScan: meta?.lastFullScan };
}

/** Удаляет базу кэша целиком (не просто очищает), закрыв перед этим своё соединение с ней. */
export async function deleteCacheDatabase(): Promise<void> {
  if (dbPromise) {
    try {
      (await dbPromise).close();
    } catch {
      /* база и не открывалась */
    }
    dbPromise = null;
  }
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

/**
 * Полное стирание следов приложения с этого устройства:
 * сессия завершается в Telegram, а из браузера удаляются ключи, настройки, кэш сообщений и служебные данные.
 */
import type { TelegramClient } from "telegram";
import { deleteCacheDatabase } from "./cache";
import { signOut } from "./telegram";

/** Ключи localStorage, которые пишет приложение и библиотека GramJS. Чужие данные сайта не трогаем. */
const OWN_PREFIXES = ["tgcleaner.", "GramJs:"];

export async function wipeEverything(client: TelegramClient | null): Promise<void> {
  // 1. Завершить сессию на стороне Telegram: она пропадёт из списка активных устройств.
  // Если сети нет, не ждём дольше 8 секунд: локальные данные стираем в любом случае.
  await Promise.race([signOut(client), new Promise((r) => setTimeout(r, 8000))]);
  localStorage.removeItem("tgcleaner.session");

  // 2. localStorage: сессия, api_id/api_hash, выбор «где искать», кэш схемы GramJS.
  for (const key of Object.keys(localStorage)) {
    if (OWN_PREFIXES.some((p) => key.startsWith(p))) localStorage.removeItem(key);
  }
  sessionStorage.clear();

  // 3. IndexedDB с кэшем текстов ваших сообщений.
  await deleteCacheDatabase();

  // 4. Cache Storage (приложение его не использует, но браузер или Telegram могли что-то положить).
  if ("caches" in window) {
    for (const name of await caches.keys()) await caches.delete(name);
  }
}

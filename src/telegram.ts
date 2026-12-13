/**
 * Подключение к Telegram через MTProto (GramJS) прямо из браузера.
 * Сессия хранится только в localStorage этого устройства и никуда не отправляется.
 */
import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";

const KEY_SESSION = "tgcleaner.session";
const KEY_API = "tgcleaner.api";

export interface ApiCreds {
  apiId: number;
  apiHash: string;
}

export function loadApiCreds(): ApiCreds | null {
  try {
    const raw = localStorage.getItem(KEY_API);
    return raw ? (JSON.parse(raw) as ApiCreds) : null;
  } catch {
    return null;
  }
}

export function saveApiCreds(c: ApiCreds): void {
  localStorage.setItem(KEY_API, JSON.stringify(c));
}

export function createClient(creds: ApiCreds): TelegramClient {
  const session = new StringSession(localStorage.getItem(KEY_SESSION) ?? "");
  return new TelegramClient(session, creds.apiId, creds.apiHash, {
    connectionRetries: 5,
    useWSS: true,
    // Все FLOOD_WAIT обрабатываем сами, чтобы показывать паузу в интерфейсе.
    floodSleepThreshold: 0,
    deviceModel: "TgCleaner",
    appVersion: "1.0",
    systemVersion: "web",
  });
}

export function persistSession(client: TelegramClient): void {
  const s = (client.session as StringSession).save();
  if (s) localStorage.setItem(KEY_SESSION, s);
}

export function hasSavedSession(): boolean {
  return !!localStorage.getItem(KEY_SESSION);
}

export interface AuthPrompts {
  phone: () => Promise<string>;
  code: () => Promise<string>;
  password: (hint?: string) => Promise<string>;
  onError: (err: Error) => void;
}

/** Вход по номеру, коду и паролю 2FA. Регистрацию новых аккаунтов не выполняем. */
export async function signIn(client: TelegramClient, p: AuthPrompts): Promise<void> {
  await client.start({
    phoneNumber: p.phone,
    phoneCode: p.code,
    password: p.password,
    firstAndLastNames: async () => {
      throw new Error("Этот номер не зарегистрирован в Telegram");
    },
    // true останавливает вход; при неверном коде или пароле GramJS просто спросит ещё раз.
    onError: async (err) => {
      p.onError(err);
      return err.message.includes("не зарегистрирован");
    },
  });
  persistSession(client);
}

/** Выход: завершает сессию на стороне Telegram и стирает её на устройстве. */
export async function signOut(client: TelegramClient | null): Promise<void> {
  try {
    if (client) await client.invoke(new Api.auth.LogOut());
  } catch {
    // даже если сеть недоступна, локальную сессию всё равно стираем
  } finally {
    localStorage.removeItem(KEY_SESSION);
    try {
      await client?.disconnect();
    } catch {
      /* ignore */
    }
  }
}

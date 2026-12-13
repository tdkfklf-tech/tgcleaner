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

/** Шаг 1 входа: отправить код подтверждения на номер. */
export async function requestCode(client: TelegramClient, creds: ApiCreds, phone: string) {
  return client.sendCode(creds, phone);
}

/** Шаг 2 входа: ввести код. Возвращает "password", если на аккаунте включена двухэтапная аутентификация. */
export async function submitCode(
  client: TelegramClient,
  phone: string,
  phoneCodeHash: string,
  code: string,
): Promise<"ok" | "password"> {
  try {
    const res = await client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }));
    if (res instanceof Api.auth.AuthorizationSignUpRequired) {
      throw new Error("Этот номер не зарегистрирован в Telegram");
    }
  } catch (err) {
    if ((err as { errorMessage?: string }).errorMessage === "SESSION_PASSWORD_NEEDED") return "password";
    throw err;
  }
  persistSession(client);
  return "ok";
}

/** Шаг 3 входа (если нужен): пароль двухэтапной аутентификации. */
export async function submitPassword(client: TelegramClient, creds: ApiCreds, password: string): Promise<void> {
  let failure: Error | null = null;
  try {
    await client.signInWithPassword(creds, {
      password: async () => password,
      onError: async (err) => {
        failure = err;
        return true; // не повторять: ошибку покажем в форме
      },
    });
  } catch (err) {
    throw failure ?? err;
  }
  persistSession(client);
}

/** Подсказка к паролю 2FA, если пользователь её задал. */
export async function passwordHint(client: TelegramClient): Promise<string | undefined> {
  try {
    const p = await client.invoke(new Api.account.GetPassword());
    return p.hint || undefined;
  } catch {
    return undefined;
  }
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

/** Интеграция с Telegram Mini Apps и удержание экрана включённым. */

interface TgWebApp {
  ready(): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  enableClosingConfirmation?(): void;
  disableClosingConfirmation?(): void;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TgWebApp & { initData?: string } };
  }
}

/** WebApp есть только если страница открыта внутри Telegram (initData не пустая). */
export const tg: TgWebApp | undefined = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

/**
 * Держит экран включённым через Screen Wake Lock API, где он поддерживается.
 * Система снимает блокировку, когда вкладка скрыта, поэтому при возврате берём её снова.
 * Возвращает функцию, которая отпускает блокировку.
 */
export async function keepAwake(): Promise<() => void> {
  if (!("wakeLock" in navigator)) return () => {};
  let lock: WakeLockSentinel | null = null;
  let active = true;
  const acquire = async () => {
    try {
      lock = await navigator.wakeLock.request("screen");
    } catch {
      /* не разрешено или не поддерживается — работаем без блокировки */
    }
  };
  const onVisible = () => {
    if (active && document.visibilityState === "visible") void acquire();
  };
  document.addEventListener("visibilitychange", onVisible);
  await acquire();
  return () => {
    active = false;
    document.removeEventListener("visibilitychange", onVisible);
    void lock?.release().catch(() => {});
  };
}

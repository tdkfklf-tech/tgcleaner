/** Понятные причины для отчёта по кодам ошибок Telegram. */
const REASONS: Record<string, string> = {
  MESSAGE_DELETE_FORBIDDEN: "Telegram запретил удалять эти сообщения",
  CHANNEL_PRIVATE: "нет доступа к чату (вы вышли или вас удалили)",
  CHANNEL_INVALID: "чат недоступен",
  CHAT_ADMIN_REQUIRED: "нужны права администратора",
  USER_BANNED_IN_CHANNEL: "вы заблокированы в этом чате",
  PEER_ID_INVALID: "чат недоступен",
  CHAT_WRITE_FORBIDDEN: "нет прав в этом чате",
};

export function errorCode(err: unknown): string {
  const e = err as { errorMessage?: string; message?: string };
  return e?.errorMessage || e?.message || String(err);
}

export function explainError(err: unknown): string {
  const code = errorCode(err);
  return REASONS[code] ? `${REASONS[code]} (${code})` : code;
}

/** Если это FLOOD_WAIT, возвращает число секунд ожидания, иначе null. */
export function floodWaitSeconds(err: unknown): number | null {
  const e = err as { seconds?: number; errorMessage?: string };
  if (typeof e?.seconds === "number" && /FLOOD/.test(e.errorMessage ?? "FLOOD")) return e.seconds;
  const m = /FLOOD_(?:PREMIUM_)?WAIT_(\d+)/.exec(errorCode(err));
  return m ? Number(m[1]) : null;
}

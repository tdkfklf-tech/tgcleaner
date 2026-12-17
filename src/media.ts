/**
 * Режим «Медиа и файлы»: поиск сообщений по типу вложения, без текста.
 * В личных чатах и с ботами находятся сообщения обеих сторон (Telegram разрешает удалять их у обоих),
 * в группах — только мои.
 */
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import type { Dialog } from "telegram/tl/custom/dialog";

export type MediaKind = "photo" | "video" | "file" | "voice" | "music" | "gif" | "all";

export const MEDIA_LABELS: Record<MediaKind, string> = {
  photo: "Фото",
  video: "Видео",
  file: "Файлы",
  voice: "Голосовые и кружки",
  music: "Музыка",
  gif: "GIF",
  all: "Все сообщения целиком",
};

export const DEFAULT_MEDIA: MediaKind[] = ["photo", "video", "file"];

function filterFor(kind: MediaKind): Api.TypeMessagesFilter {
  switch (kind) {
    case "photo":
      return new Api.InputMessagesFilterPhotos();
    case "video":
      return new Api.InputMessagesFilterVideo();
    case "file":
      return new Api.InputMessagesFilterDocument();
    case "voice":
      return new Api.InputMessagesFilterRoundVoice();
    case "music":
      return new Api.InputMessagesFilterMusic();
    case "gif":
      return new Api.InputMessagesFilterGif();
    case "all":
      return new Api.InputMessagesFilterEmpty();
  }
}

/** Если выбрано «Все сообщения целиком», остальные типы не нужны: они уже входят в него. */
export function effectiveKinds(kinds: MediaKind[]): MediaKind[] {
  return kinds.includes("all") ? ["all"] : kinds;
}

/**
 * Возвращает id подходящих сообщений в чате, отправленных строго раньше отсечки.
 * bothSides: искать сообщения обеих сторон (личные чаты), иначе только мои.
 */
export async function findMedia(
  client: TelegramClient,
  d: Dialog,
  kinds: MediaKind[],
  cutoff: number,
  bothSides: boolean,
  withFlood: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<number[]> {
  const ids = new Set<number>();
  for (const kind of effectiveKinds(kinds)) {
    let offsetId = 0;
    for (;;) {
      const page = await withFlood(() =>
        client.invoke(
          new Api.messages.Search({
            peer: d.inputEntity,
            q: "",
            fromId: bothSides ? undefined : new Api.InputPeerSelf(),
            filter: filterFor(kind),
            minDate: 0,
            maxDate: cutoff,
            offsetId,
            addOffset: 0,
            limit: 100,
            maxId: 0,
            minId: 0,
            hash: bigInt(0),
          }),
        ),
      );
      if (page instanceof Api.messages.MessagesNotModified || page.messages.length === 0) break;
      for (const m of page.messages) {
        // Служебные сообщения («звонок», «вступил в группу») удалить у собеседника нельзя — пропускаем.
        if (m instanceof Api.Message && m.date < cutoff) ids.add(m.id);
      }
      if (page instanceof Api.messages.Messages) break;
      const lastId = page.messages[page.messages.length - 1].id;
      if (lastId === offsetId) break;
      offsetId = lastId;
    }
  }
  return [...ids];
}

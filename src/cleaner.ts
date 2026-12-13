/**
 * Поиск и удаление своих сообщений во всех чатах.
 * Поиск идёт по всем моим сообщениям каждого чата (messages.search c from_id = я и пустым запросом),
 * а сравнение текста делается локально: серверный поиск Telegram работает по словам
 * и пропускает совпадения внутри слов, а нам важна полнота.
 */
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import type { Dialog } from "telegram/tl/custom/dialog";
import { chunk, isBeforeCutoff, matches, type Mode } from "./match";
import { runPool } from "./pool";
import { explainError, floodWaitSeconds } from "./errors";

/** Сколько чатов обрабатывать одновременно. Больше — быстрее, но чаще FLOOD_WAIT. */
export const CONCURRENCY = 3;
const PAGE_SIZE = 100;
const DELETE_BATCH = 100;

export interface ChatResult {
  title: string;
  peer: Api.TypeInputPeer;
  ids: number[];
  deleted: number;
  error?: string;
}

export interface Progress {
  phase: "scan" | "delete";
  chatsDone: number;
  chatsTotal: number;
  found: number;
  deleted: number;
  current?: string;
  waitSeconds?: number;
}

type ProgressFn = (p: Progress) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Выполняет запрос, а при FLOOD_WAIT ждёт ровно указанное время и повторяет тот же запрос. */
async function withFlood<T>(fn: () => Promise<T>, onWait: (s: number) => void): Promise<T> {
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const s = floodWaitSeconds(err);
      if (s === null) throw err;
      onWait(s);
      await sleep((s + 1) * 1000);
      onWait(0);
    }
  }
}

/** Точное серверное время Telegram: отсечка не зависит от часов телефона. */
export async function serverNow(client: TelegramClient): Promise<number> {
  const cfg = await client.invoke(new Api.help.GetConfig());
  return cfg.date;
}

function titleOf(d: Dialog): string {
  if (d.isUser && d.entity instanceof Api.User && d.entity.self) return "Избранное";
  return d.title || d.name || String(d.id);
}

/**
 * Каналы-ленты, где я не владелец и не админ, пропускаем: писать туда я не могу,
 * значит и моих сообщений там нет. Это экономит запросы и время.
 */
function canHaveMyMessages(d: Dialog): boolean {
  const e = d.entity;
  if (e instanceof Api.Channel && e.broadcast) return !!(e.creator || e.adminRights);
  return true;
}

function textOf(m: Api.TypeMessage): string | null {
  // В GramJS поле message содержит и текст сообщения, и подпись к медиа.
  return m instanceof Api.Message ? m.message : null;
}

export async function scan(
  client: TelegramClient,
  query: string,
  mode: Mode,
  cutoff: number,
  onProgress: ProgressFn,
): Promise<ChatResult[]> {
  const state: Progress = { phase: "scan", chatsDone: 0, chatsTotal: 0, found: 0, deleted: 0, current: "загрузка списка чатов" };
  const report = () => onProgress({ ...state });
  report();

  const onWait = (s: number) => {
    state.waitSeconds = s;
    report();
  };
  // Без folder GramJS возвращает все диалоги: основной список и архив.
  const dialogs = (await withFlood(() => client.getDialogs({}), onWait)).filter(canHaveMyMessages);
  state.chatsTotal = dialogs.length;
  report();

  const results: ChatResult[] = [];

  await runPool(dialogs, CONCURRENCY, async (d) => {
    const res: ChatResult = { title: titleOf(d), peer: d.inputEntity, ids: [], deleted: 0 };
    state.current = res.title;
    report();
    try {
      let offsetId = 0;
      for (;;) {
        const page = await withFlood(
          () =>
            client.invoke(
              new Api.messages.Search({
                peer: d.inputEntity,
                q: "",
                fromId: new Api.InputPeerSelf(),
                filter: new Api.InputMessagesFilterEmpty(),
                minDate: 0,
                maxDate: cutoff, // сервер отдаёт сообщения не позже отсечки; строгую границу проверяем ниже
                offsetId,
                addOffset: 0,
                limit: PAGE_SIZE,
                maxId: 0,
                minId: 0,
                hash: bigInt(0),
              }),
            ),
          onWait,
        );
        if (page instanceof Api.messages.MessagesNotModified) break;
        const msgs = page.messages;
        if (msgs.length === 0) break;
        for (const m of msgs) {
          if (!(m instanceof Api.Message)) continue; // служебные сообщения не трогаем
          if (!isBeforeCutoff(m.date, cutoff)) continue;
          if (matches(mode, query, textOf(m))) res.ids.push(m.id);
        }
        // Тип messages.Messages означает, что сервер отдал всё сразу. В остальных случаях
        // листаем до пустой страницы: Telegram иногда возвращает меньше limit, хотя сообщения ещё есть.
        if (page instanceof Api.messages.Messages) break;
        const lastId = msgs[msgs.length - 1].id;
        if (lastId === offsetId) break;
        offsetId = lastId;
      }
    } catch (err) {
      res.error = explainError(err);
    }
    state.found += res.ids.length;
    state.chatsDone++;
    if (res.ids.length || res.error) results.push(res);
    report();
  });

  return results;
}

export async function deleteFound(client: TelegramClient, chats: ChatResult[], onProgress: ProgressFn): Promise<void> {
  const work = chats.filter((c) => c.ids.length > 0);
  const state: Progress = {
    phase: "delete",
    chatsDone: 0,
    chatsTotal: work.length,
    found: work.reduce((s, c) => s + c.ids.length, 0),
    deleted: 0,
  };
  const report = () => onProgress({ ...state });
  report();

  await runPool(work, CONCURRENCY, async (chat) => {
    state.current = chat.title;
    report();
    const isChannel = chat.peer instanceof Api.InputPeerChannel;
    for (const batch of chunk(chat.ids, DELETE_BATCH)) {
      try {
        const affected = await withFlood(
          () =>
            isChannel
              ? client.invoke(
                  new Api.channels.DeleteMessages({
                    channel: new Api.InputChannel({
                      channelId: (chat.peer as Api.InputPeerChannel).channelId,
                      accessHash: (chat.peer as Api.InputPeerChannel).accessHash,
                    }),
                    id: batch,
                  }),
                )
              : client.invoke(new Api.messages.DeleteMessages({ id: batch, revoke: true })),
          (s) => {
            state.waitSeconds = s;
            report();
          },
        );
        // ptsCount — сколько сообщений сервер действительно удалил.
        const n = affected.ptsCount ?? batch.length;
        chat.deleted += n;
        state.deleted += n;
        report();
      } catch (err) {
        chat.error = explainError(err);
      }
    }
    state.chatsDone++;
    report();
  });
}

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
import { applyServerCheck, mergeMessages, needsFullRescan, planChat, withoutIds, type CachedMessage } from "./cachePlan";
import { ensureOwner, getAllChats, putChat, putMeta } from "./cache";
import { explainError, floodWaitSeconds } from "./errors";

/** Сколько чатов обрабатывать одновременно. Больше — быстрее, но чаще FLOOD_WAIT. */
export const CONCURRENCY = 3;
const PAGE_SIZE = 100;
const DELETE_BATCH = 100;

export interface ChatResult {
  /** Ключ чата в кэше. */
  key: string;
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

/** Загружает мои сообщения в чате (только с текстом) от minId и до отсечки. */
async function fetchOwn(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  cutoff: number,
  minId: number,
  onWait: (s: number) => void,
): Promise<CachedMessage[]> {
  const out: CachedMessage[] = [];
  let offsetId = 0;
  for (;;) {
    const page = await withFlood(
      () =>
        client.invoke(
          new Api.messages.Search({
            peer,
            q: "",
            fromId: new Api.InputPeerSelf(),
            filter: new Api.InputMessagesFilterEmpty(),
            minDate: 0,
            maxDate: cutoff, // сервер отдаёт сообщения не позже отсечки; строгую границу проверяем ниже
            offsetId,
            addOffset: 0,
            limit: PAGE_SIZE,
            maxId: 0,
            minId,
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
      const text = textOf(m);
      if (text && isBeforeCutoff(m.date, cutoff)) out.push([m.id, m.date, text]);
    }
    // Тип messages.Messages означает, что сервер отдал всё сразу. В остальных случаях
    // листаем до пустой страницы: Telegram иногда возвращает меньше limit, хотя сообщения ещё есть.
    if (page instanceof Api.messages.Messages) break;
    const lastId = msgs[msgs.length - 1].id;
    if (lastId === offsetId) break;
    offsetId = lastId;
  }
  return out;
}

/**
 * Сверяет сообщения из кэша с сервером: возвращает актуальный текст для каждого id
 * или null, если сообщения уже нет. Нужна, чтобы не удалить то, что было отредактировано.
 */
async function checkOnServer(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  ids: number[],
  onWait: (s: number) => void,
): Promise<Map<number, CachedMessage | null>> {
  const result = new Map<number, CachedMessage | null>();
  for (const batch of chunk(ids, 100)) {
    const id = batch.map((i) => new Api.InputMessageID({ id: i }));
    const res = await withFlood(
      () =>
        peer instanceof Api.InputPeerChannel
          ? client.invoke(new Api.channels.GetMessages({ channel: toInputChannel(peer), id }))
          : client.invoke(new Api.messages.GetMessages({ id })),
      onWait,
    );
    for (const i of batch) result.set(i, null);
    if (res instanceof Api.messages.MessagesNotModified) continue;
    for (const m of res.messages) {
      if (m instanceof Api.Message && result.has(m.id)) {
        const text = textOf(m);
        result.set(m.id, text ? [m.id, m.date, text] : null);
      }
    }
  }
  return result;
}

function toInputChannel(peer: Api.InputPeerChannel): Api.InputChannel {
  return new Api.InputChannel({ channelId: peer.channelId, accessHash: peer.accessHash });
}

export interface ScanOptions {
  /** Игнорировать кэш и загрузить всё заново. */
  full: boolean;
}

export interface ScanSummary {
  results: ChatResult[];
  /** Был ли этот поиск полным проходом (по просьбе или потому что кэш устарел). */
  fullScan: boolean;
  /** Сколько чатов взято из кэша без запросов к Telegram. */
  fromCache: number;
}

export async function scan(
  client: TelegramClient,
  query: string,
  mode: Mode,
  cutoff: number,
  opts: ScanOptions,
  onProgress: ProgressFn,
): Promise<ScanSummary> {
  const state: Progress = { phase: "scan", chatsDone: 0, chatsTotal: 0, found: 0, deleted: 0, current: "загрузка списка чатов" };
  const report = () => onProgress({ ...state });
  report();
  const onWait = (s: number) => {
    state.waitSeconds = s;
    report();
  };

  const me = await client.getMe();
  const meta = await ensureOwner(me.id.toString());
  const full = needsFullRescan(meta.lastFullScan, cutoff, opts.full);
  const cache = await getAllChats();

  // Без folder GramJS возвращает все диалоги: основной список и архив.
  const dialogs = (await withFlood(() => client.getDialogs({}), onWait)).filter(canHaveMyMessages);
  state.chatsTotal = dialogs.length;
  report();

  const results: ChatResult[] = [];
  let fromCache = 0;

  await runPool(dialogs, CONCURRENCY, async (d) => {
    const key = d.id?.toString() ?? String(d.title);
    const res: ChatResult = { key, title: titleOf(d), peer: d.inputEntity, ids: [], deleted: 0 };
    state.current = res.title;
    report();
    try {
      const entry = cache.get(key);
      const plan = planChat(entry, d.date, full);
      let messages: CachedMessage[];
      const freshIds = new Set<number>();
      if (plan.kind === "skip") {
        fromCache++;
        messages = entry!.messages;
      } else {
        const fresh = await fetchOwn(client, d.inputEntity, cutoff, plan.kind === "incremental" ? plan.minId : 0, onWait);
        for (const m of fresh) freshIds.add(m[0]);
        messages = plan.kind === "incremental" ? mergeMessages(entry!.messages, fresh) : fresh;
      }

      const isMatch = (m: CachedMessage) => isBeforeCutoff(m[1], cutoff) && matches(mode, query, m[2]);
      // Найденное из кэша сверяем с сервером: сообщение могли удалить или отредактировать.
      const stale = messages.filter((m) => isMatch(m) && !freshIds.has(m[0])).map((m) => m[0]);
      if (stale.length) messages = applyServerCheck(messages, await checkOnServer(client, d.inputEntity, stale, onWait));

      res.ids = messages.filter(isMatch).map((m) => m[0]);
      if (plan.kind !== "skip" || stale.length) await putChat({ key, syncedUntil: cutoff, messages });
    } catch (err) {
      res.error = explainError(err);
    }
    state.found += res.ids.length;
    state.chatsDone++;
    if (res.ids.length || res.error) results.push(res);
    report();
  });

  if (full) await putMeta({ ...meta, lastFullScan: cutoff });
  return { results, fullScan: full, fromCache };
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
  const cache = await getAllChats();

  await runPool(work, CONCURRENCY, async (chat) => {
    state.current = chat.title;
    report();
    const removed: number[] = [];
    const isChannel = chat.peer instanceof Api.InputPeerChannel;
    for (const batch of chunk(chat.ids, DELETE_BATCH)) {
      try {
        const affected = await withFlood(
          () =>
            isChannel
              ? client.invoke(
                  new Api.channels.DeleteMessages({ channel: toInputChannel(chat.peer as Api.InputPeerChannel), id: batch }),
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
        removed.push(...batch);
        state.deleted += n;
        report();
      } catch (err) {
        chat.error = explainError(err);
      }
    }
    // Удалённые сообщения убираем из кэша, чтобы следующий поиск их не находил.
    const entry = cache.get(chat.key);
    if (entry && removed.length) await putChat({ ...entry, messages: withoutIds(entry.messages, removed) }).catch(() => {});
    state.chatsDone++;
    report();
  });
}

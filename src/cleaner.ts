/**
 * Поиск и удаление своих сообщений во всех чатах.
 * Поиск идёт по всем моим сообщениям каждого чата (messages.search c from_id = я и пустым запросом),
 * а сравнение текста делается локально: серверный поиск Telegram работает по словам
 * и пропускает совпадения внутри слов, а нам важна полнота.
 */
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import { getPeerId } from "telegram/Utils";
import type { Dialog } from "telegram/tl/custom/dialog";
import { chunk, isBeforeCutoff, matches, type Mode } from "./match";
import { runPool } from "./pool";
import { findMedia, type MediaKind } from "./media";
import { inScope, isEverywhere, type ChatInfo, type ChatKind, type Scope } from "./scope";
import { applyServerCheck, fullPassStart, mergeMessages, planChat, withoutIds, type CachedMessage, type ChatCache } from "./cachePlan";
import { ensureOwner, getAllChats, putChat, putMeta, type CacheMeta } from "./cache";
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

/** Обрывает ожидание, если операция не завершилась за отведённое время. */
function timeLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("TIMEOUT")), ms))]);
}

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

/** Сколько страниц ленты читать в чатах, где по id нельзя заранее оценить число новых сообщений. */
const HISTORY_MAX_PAGES = 3;

/**
 * Дочитывает ленту чата после сообщения fromId (messages.getHistory — запрос с мягкими лимитами,
 * в отличие от поиска) и возвращает из неё мои сообщения с текстом.
 * Возвращает null, если новых сообщений больше HISTORY_MAX_PAGES страниц: тогда дешевле поиск.
 */
async function fetchNewHistory(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  fromId: number,
  cutoff: number,
  isSelf: boolean,
  onWait: (s: number) => void,
): Promise<{ own: CachedMessage[]; topSeen?: number } | null> {
  const own: CachedMessage[] = [];
  let topSeen: number | undefined;
  let offsetId = 0;
  for (let pageNo = 0; ; pageNo++) {
    if (pageNo >= HISTORY_MAX_PAGES) return null;
    const page = await withFlood(
      () =>
        client.invoke(
          new Api.messages.GetHistory({
            peer,
            offsetId,
            offsetDate: 0,
            addOffset: 0,
            limit: PAGE_SIZE,
            maxId: 0,
            minId: fromId,
            hash: bigInt(0),
          }),
        ),
      onWait,
    );
    if (page instanceof Api.messages.MessagesNotModified) break;
    const msgs = page.messages;
    if (msgs.length === 0) break;
    for (const m of msgs) {
      if (m.id <= fromId) continue;
      const date = (m as { date?: number }).date ?? 0;
      if (!isBeforeCutoff(date, cutoff)) continue;
      topSeen = Math.max(topSeen ?? 0, m.id);
      if (!(m instanceof Api.Message)) continue;
      // В «Избранном» все сообщения — мои, в остальных чатах смотрим на флаг out.
      const text = textOf(m);
      if (text && (m.out || isSelf)) own.push([m.id, m.date, text]);
    }
    if (page instanceof Api.messages.Messages) break;
    const lastId = msgs[msgs.length - 1].id;
    if (lastId === offsetId || lastId <= fromId + 1) break;
    offsetId = lastId;
  }
  return { own, topSeen };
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

/**
 * Загружает список всех диалогов (основной список и архив) постранично.
 * Если Telegram просит паузу, GramJS ждёт и повторяет ту же страницу, а не начинает список заново:
 * раньше пауза перезапускала загрузку с нуля, и на больших аккаунтах она могла не закончиться никогда.
 */
export async function loadDialogs(client: TelegramClient, onCount: (n: number) => void): Promise<Dialog[]> {
  const prevThreshold = client.floodSleepThreshold;
  client.floodSleepThreshold = 24 * 3600;
  const byId = new Map<string, Dialog>();
  let repeats = 0;
  try {
    // Без folder GramJS возвращает все диалоги: основной список и архив.
    for await (const d of client.iterDialogs({})) {
      const id = d.id?.toString() ?? `${d.title}`;
      if (byId.has(id)) {
        // Защита от зацикливания постраничной загрузки: одни и те же чаты подряд — значит, список кончился.
        if (++repeats > 200) break;
        continue;
      }
      repeats = 0;
      byId.set(id, d);
      if (byId.size % 20 === 0) onCount(byId.size);
    }
  } finally {
    client.floodSleepThreshold = prevThreshold;
  }
  onCount(byId.size);
  return [...byId.values()];
}

/**
 * Второй проход: серверный поиск Telegram сразу по всем личным чатам (messages.searchGlobal с users_only).
 * Ограничен личными чатами, чтобы не листать тысячи чужих сообщений из групп. Он делает две вещи:
 * - находит чужие сообщения с этим текстом в личных чатах: там Telegram разрешает удалять их у обеих сторон;
 * - подстраховывает поиск по чатам: если какое-то моё сообщение не загрузилось, оно найдётся здесь.
 * Каждый результат проверяется локально тем же сравнением и отсечкой. Возвращает число добавленных сообщений.
 */
async function globalSearch(
  client: TelegramClient,
  query: string,
  mode: Mode,
  cutoff: number,
  dialogs: Dialog[],
  results: ChatResult[],
  onStage: (t: string) => void,
  onWait: (s: number) => void,
): Promise<number> {
  const q = query.replace(/\s+/g, " ").trim();
  if (!q) return 0;
  const byKey = new Map(dialogs.map((d) => [chatInfo(d).key, d]));
  const resultByKey = new Map(results.map((r) => [r.key, r]));
  let added = 0;
  let offsetRate = 0;
  let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty();
  let offsetId = 0;
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    onStage(`поиск Telegram по личным чатам: страница ${pageNo + 1}`);
    const page = await withFlood(
      () =>
        client.invoke(
          new Api.messages.SearchGlobal({
            usersOnly: true,
            q,
            filter: new Api.InputMessagesFilterEmpty(),
            minDate: 0,
            maxDate: cutoff,
            offsetRate,
            offsetPeer,
            offsetId,
            limit: PAGE_SIZE,
          }),
        ),
      onWait,
    );
    if (page instanceof Api.messages.MessagesNotModified || page.messages.length === 0) break;
    for (const m of page.messages) {
      if (!(m instanceof Api.Message)) continue;
      const key = getPeerId(m.peerId);
      const d = byKey.get(key);
      if (!d) continue; // чат вне выбранной области поиска
      const info = chatInfo(d);
      const privateChat = info.kind === "private" || info.kind === "bots" || info.kind === "saved";
      if (!m.out && !privateChat) continue; // чужие сообщения в группах удалить нельзя
      if (!isBeforeCutoff(m.date, cutoff) || !matches(mode, query, textOf(m))) continue;
      let r = resultByKey.get(key);
      if (!r) {
        r = { key, title: titleOf(d), peer: d.inputEntity, ids: [], deleted: 0 };
        resultByKey.set(key, r);
        results.push(r);
      }
      if (!r.ids.includes(m.id)) {
        r.ids.push(m.id);
        added++;
      }
    }
    if (page instanceof Api.messages.Messages) break; // сервер отдал всё сразу
    const last = page.messages[page.messages.length - 1] as Api.Message;
    const next = page instanceof Api.messages.MessagesSlice && page.nextRate ? page.nextRate : last.date;
    if (next === offsetRate && last.id === offsetId) break;
    offsetRate = next;
    offsetId = last.id;
    offsetPeer = await client.getInputEntity(last.peerId);
  }
  return added;
}

/** Поиск по типу вложения (режим «Медиа и файлы») во всех выбранных чатах. */
export async function scanMedia(
  client: TelegramClient,
  kinds: MediaKind[],
  cutoff: number,
  scope: Scope,
  onProgress: ProgressFn,
): Promise<ScanSummary> {
  const state: Progress = { phase: "scan", chatsDone: 0, chatsTotal: 0, found: 0, deleted: 0, current: "загрузка списка чатов" };
  const report = () => onProgress({ ...state });
  report();
  const onWait = (s: number) => {
    state.waitSeconds = s;
    report();
  };
  const dialogs = (await loadDialogs(client, (n) => {
    state.current = `загрузка списка чатов: ${n}`;
    report();
  })).filter((d) => canHaveMyMessages(d) && inScope(chatInfo(d), scope));
  state.chatsTotal = dialogs.length;
  report();

  const results: ChatResult[] = [];
  await runPool(dialogs, CONCURRENCY, async (d) => {
    const info = chatInfo(d);
    const res: ChatResult = { key: info.key, title: titleOf(d), peer: d.inputEntity, ids: [], deleted: 0 };
    state.current = res.title;
    report();
    try {
      const bothSides = info.kind === "private" || info.kind === "bots" || info.kind === "saved";
      res.ids = await findMedia(client, d, kinds, cutoff, bothSides, (fn) => withFlood(fn, onWait));
    } catch (err) {
      res.error = explainError(err);
    }
    state.found += res.ids.length;
    state.chatsDone++;
    if (res.ids.length || res.error) results.push(res);
    report();
  });
  return { results, fullScan: false, fromCache: 0, scannedMessages: state.found, scannedChats: dialogs.length, extraFromServer: 0, media: true };
}

export interface ScanOptions {
  /** Игнорировать кэш и загрузить всё заново. */
  full: boolean;
  /** Где искать. */
  scope: Scope;
}

/** Ключ, тип и признак архива чата — для фильтра «где искать». */
export function chatInfo(d: Dialog): ChatInfo {
  const e = d.entity;
  let kind: ChatKind = "groups";
  if (e instanceof Api.User) kind = e.self ? "saved" : e.bot ? "bots" : "private";
  else if (e instanceof Api.Channel && e.broadcast) kind = "channels";
  return { key: d.id?.toString() ?? `${d.title}`, kind, archived: d.archived || d.folderId === 1 };
}

export interface ScanSummary {
  results: ChatResult[];
  /** Был ли этот поиск полным проходом (по просьбе или потому что кэш устарел). */
  fullScan: boolean;
  /** Сколько чатов взято из кэша без запросов к Telegram. */
  fromCache: number;
  /** Сколько моих сообщений с текстом проверено и в скольких чатах — чтобы видеть полноту поиска. */
  scannedMessages: number;
  scannedChats: number;
  /** Сколько подходящих сообщений нашёл только серверный поиск (чужие в личных чатах и пропущенные свои). */
  extraFromServer: number;
  /** Это был поиск по типу вложения. */
  media?: boolean;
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
  // Кэш необязателен: если хранилище браузера недоступно или зависло, ищем без него.
  let meta: CacheMeta = { userId: me.id.toString() };
  let cache = new Map<string, ChatCache>();
  let cacheOk = true;
  try {
    meta = await timeLimit(ensureOwner(me.id.toString()), 5000);
    cache = await timeLimit(getAllChats(), 10000);
  } catch {
    cacheOk = false;
  }
  const pass = fullPassStart(meta, cutoff, opts.full || !cacheOk);
  const save = async (entry: ChatCache) => {
    if (cacheOk) await putChat(entry).catch(() => {});
  };
  if (pass.isNew && cacheOk) await putMeta({ ...meta, fullPassStart: pass.start }).catch(() => {});

  const dialogs = (await loadDialogs(client, (n) => {
    state.current = `загрузка списка чатов: ${n}`;
    report();
  })).filter((d) => canHaveMyMessages(d) && inScope(chatInfo(d), opts.scope));
  state.chatsTotal = dialogs.length;
  report();

  const results: ChatResult[] = [];
  let fromCache = 0;
  let scannedMessages = 0;
  let scannedChats = 0;

  await runPool(dialogs, CONCURRENCY, async (d) => {
    const key = chatInfo(d).key;
    const res: ChatResult = { key, title: titleOf(d), peer: d.inputEntity, ids: [], deleted: 0 };
    state.current = res.title;
    report();
    try {
      const entry = cache.get(key);
      const top = d.dialog instanceof Api.Dialog ? d.dialog.topMessage : (d.message?.id ?? 0);
      const isSelf = d.entity instanceof Api.User && !!d.entity.self;
      const plan = planChat(
        entry,
        { topId: top, lastDate: d.date, sequentialIds: d.inputEntity instanceof Api.InputPeerChannel },
        pass.start,
      );
      let messages: CachedMessage[];
      let topSeen = entry?.topSeen;
      const freshIds = new Set<number>();

      if (plan.kind === "skip") {
        fromCache++;
        messages = entry!.messages;
      } else {
        let fresh: CachedMessage[] | null = null;
        if (plan.kind === "history") {
          // Лёгкий путь: дочитываем ленту чата от известного места. Если новых сообщений
          // неожиданно много, переключаемся на поиск только своих.
          const h = await fetchNewHistory(client, d.inputEntity, plan.fromId, cutoff, isSelf, onWait);
          if (h) {
            fresh = h.own;
            topSeen = h.topSeen ?? topSeen;
          }
        }
        if (!fresh) {
          const minId = plan.kind === "full" ? 0 : entry!.messages.reduce((m, [id]) => Math.max(m, id), 0);
          fresh = await fetchOwn(client, d.inputEntity, cutoff, minId, onWait);
          topSeen = d.date < cutoff ? top : plan.kind === "full" ? undefined : topSeen;
        }
        for (const m of fresh) freshIds.add(m[0]);
        messages = plan.kind === "full" ? fresh : mergeMessages(entry!.messages, fresh);
      }

      const isMatch = (m: CachedMessage) => isBeforeCutoff(m[1], cutoff) && matches(mode, query, m[2]);
      // Найденное из кэша сверяем с сервером: сообщение могли удалить или отредактировать.
      const stale = messages.filter((m) => isMatch(m) && !freshIds.has(m[0])).map((m) => m[0]);
      if (stale.length) messages = applyServerCheck(messages, await checkOnServer(client, d.inputEntity, stale, onWait));

      res.ids = messages.filter(isMatch).map((m) => m[0]);
      scannedMessages += messages.length;
      scannedChats++;
      if (plan.kind !== "skip" || stale.length) {
        await save({ key, syncedUntil: Math.max(cutoff, entry?.syncedUntil ?? 0), topSeen, messages });
      }
    } catch (err) {
      res.error = explainError(err);
    }
    state.found += res.ids.length;
    state.chatsDone++;
    if (res.ids.length || res.error) results.push(res);
    report();
  });

  const extra = await globalSearch(client, query, mode, cutoff, dialogs, results, (t) => {
    state.current = t;
    report();
  }, onWait).catch(() => 0);
  state.found += extra;
  report();

  // Проход завершён, только если искали везде: тогда все чаты обновлены после его начала.
  // Поиск по части чатов продолжает проход, но не закрывает его.
  const wasFull = pass.start > 0 && isEverywhere(opts.scope);
  if (wasFull && cacheOk) await putMeta({ ...meta, fullPassStart: pass.start, lastFullScan: pass.start }).catch(() => {});
  return { results, fullScan: wasFull, fromCache, scannedMessages, scannedChats, extraFromServer: extra };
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
  const cache = await timeLimit(getAllChats(), 10000).catch(() => new Map<string, ChatCache>());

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

import { describe, expect, it } from "vitest";
import {
  applyServerCheck,
  FULL_RESCAN_DAYS,
  mergeMessages,
  fullPassStart,
  HISTORY_LIMIT,
  planChat,
  withoutIds,
  type CachedMessage,
  type ChatCache,
} from "../src/cachePlan";

const entry: ChatCache = {
  key: "1",
  syncedUntil: 1000,
  messages: [
    [5, 100, "a"],
    [9, 200, "b"],
  ],
};

const dlg = (topId: number, lastDate: number, sequentialIds = false) => ({ topId, lastDate, sequentialIds });
const withTop: ChatCache = { ...entry, topSeen: 50 };

describe("planChat", () => {
  it("без кэша — полная загрузка", () => expect(planChat(undefined, dlg(60, 50), 0)).toEqual({ kind: "full" }));
  it("кэш старше начала полного прохода — полная загрузка", () =>
    expect(planChat(entry, dlg(60, 50), 1001)).toEqual({ kind: "full" }));
  it("кэш обновлён в текущем проходе — используется", () =>
    expect(planChat(withTop, dlg(50, 50), 1000)).toEqual({ kind: "skip" }));
  it("верхнее сообщение не изменилось — из кэша", () => expect(planChat(withTop, dlg(50, 5000), 0)).toEqual({ kind: "skip" }));
  it("немного новых — дочитать ленту", () =>
    expect(planChat(withTop, dlg(80, 5000, true), 0)).toEqual({ kind: "history", fromId: 50, ownMinId: 9 }));
  it("в личном чате id не подряд — тоже лента (с ограничением страниц)", () =>
    expect(planChat(withTop, dlg(99999, 5000, false), 0)).toEqual({ kind: "history", fromId: 50, ownMinId: 9 }));
  it("в супергруппе много новых — поиск только своих", () =>
    expect(planChat(withTop, dlg(50 + HISTORY_LIMIT + 1, 5000, true), 0)).toEqual({ kind: "incremental", minId: 9 }));
  it("старый кэш без topSeen: ничего нового по дате — из кэша", () =>
    expect(planChat(entry, dlg(60, 999), 0)).toEqual({ kind: "skip" }));
  it("старый кэш без topSeen: есть новое — поиск своих", () =>
    expect(planChat(entry, dlg(60, 1000), 0)).toEqual({ kind: "incremental", minId: 9 }));
});

describe("fullPassStart", () => {
  const day = 86400;
  it("первый запуск — новый проход", () => expect(fullPassStart({}, 10 * day, false)).toEqual({ start: 10 * day, isNew: true }));
  it("по кнопке — новый проход", () =>
    expect(fullPassStart({ lastFullScan: 10 * day }, 11 * day, true)).toEqual({ start: 11 * day, isNew: true }));
  it("кэш свежий — проход не нужен", () =>
    expect(fullPassStart({ lastFullScan: 10 * day, fullPassStart: 10 * day }, 12 * day, false)).toEqual({ start: 0, isNew: false }));
  it("кэш устарел — новый проход", () =>
    expect(fullPassStart({ lastFullScan: 0, fullPassStart: 0 }, FULL_RESCAN_DAYS * day + 1, false).isNew).toBe(true));
  it("прерванный проход продолжается, а не начинается заново", () =>
    expect(fullPassStart({ fullPassStart: 5 * day }, 6 * day, false)).toEqual({ start: 5 * day, isNew: false }));
  it("прерванный повторный проход тоже продолжается", () =>
    expect(fullPassStart({ lastFullScan: 1 * day, fullPassStart: 9 * day }, 9 * day + 100, false)).toEqual({ start: 9 * day, isNew: false }));
});

describe("слияние и сверка", () => {
  it("новые сообщения добавляются, совпадающие id заменяются", () => {
    const merged = mergeMessages(entry.messages, [
      [9, 200, "b2"],
      [12, 300, "c"],
    ]);
    expect(merged).toEqual([
      [5, 100, "a"],
      [9, 200, "b2"],
      [12, 300, "c"],
    ]);
  });
  it("удалённые на сервере убираются, отредактированные обновляются", () => {
    const checked = new Map<number, CachedMessage | null>([
      [5, null],
      [9, [9, 200, "изменено"]],
    ]);
    expect(applyServerCheck(entry.messages, checked)).toEqual([[9, 200, "изменено"]]);
  });
  it("непроверенные остаются как были", () => {
    expect(applyServerCheck(entry.messages, new Map())).toEqual(entry.messages);
  });
  it("удалённые нами убираются из кэша", () => {
    expect(withoutIds(entry.messages, [5])).toEqual([[9, 200, "b"]]);
  });
});

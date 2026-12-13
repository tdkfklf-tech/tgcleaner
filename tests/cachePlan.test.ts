import { describe, expect, it } from "vitest";
import {
  applyServerCheck,
  FULL_RESCAN_DAYS,
  mergeMessages,
  needsFullRescan,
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

describe("planChat", () => {
  it("без кэша — полная загрузка", () => expect(planChat(undefined, 50, false)).toEqual({ kind: "full" }));
  it("полная проверка игнорирует кэш", () => expect(planChat(entry, 50, true)).toEqual({ kind: "full" }));
  it("в чате ничего нового — берём из кэша", () => expect(planChat(entry, 999, false)).toEqual({ kind: "skip" }));
  it("в чате есть новое — догружаем от последнего id", () =>
    expect(planChat(entry, 1000, false)).toEqual({ kind: "incremental", minId: 9 }));
  it("пустой кэш чата с новыми сообщениями — догрузка с нуля", () =>
    expect(planChat({ ...entry, messages: [] }, 2000, false)).toEqual({ kind: "incremental", minId: 0 }));
});

describe("needsFullRescan", () => {
  const day = 86400;
  it("первый запуск", () => expect(needsFullRescan(undefined, 10 * day, false)).toBe(true));
  it("по кнопке", () => expect(needsFullRescan(10 * day, 10 * day, true)).toBe(true));
  it("кэш свежий", () => expect(needsFullRescan(10 * day, (10 + FULL_RESCAN_DAYS) * day, false)).toBe(false));
  it("кэш устарел", () => expect(needsFullRescan(10 * day, (10 + FULL_RESCAN_DAYS) * day + 1, false)).toBe(true));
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

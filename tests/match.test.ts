import { describe, expect, it } from "vitest";
import { chunk, isBeforeCutoff, matches } from "../src/match";
import { floodWaitSeconds } from "../src/errors";

describe("режим «подстрочно» (exact)", () => {
  it("совпадение целиком", () => expect(matches("exact", "привет", "привет")).toBe(true));
  it("регистр не важен", () => expect(matches("exact", "Привет Мир", "привет мир")).toBe(true));
  it("пробелы по краям обрезаются", () => expect(matches("exact", "  привет ", "\nпривет  ")).toBe(true));
  it("частичное совпадение не подходит", () => expect(matches("exact", "привет", "привет всем")).toBe(false));
  it("подпись к медиа сравнивается как обычный текст", () => expect(matches("exact", "фото", "Фото")).toBe(true));
});

describe("режим «по контексту» (contains)", () => {
  it("слово внутри фразы", () => expect(matches("contains", "кот", "у меня есть кот")).toBe(true));
  it("совпадение внутри слова", () => expect(matches("contains", "кот", "котёнок")).toBe(true));
  it("фраза целиком", () => expect(matches("contains", "добрый вечер", "Ну, ДОБРЫЙ ВЕЧЕР всем")).toBe(true));
  it("нет совпадения", () => expect(matches("contains", "собака", "у меня есть кот")).toBe(false));
});

describe("нормализация текста", () => {
  it("ё и е считаются одной буквой", () => {
    expect(matches("contains", "еще", "ну ЕЩЁ раз")).toBe(true);
    expect(matches("contains", "ещё", "ну еще раз")).toBe(true);
  });
  it("перенос строки и двойные пробелы внутри фразы", () =>
    expect(matches("contains", "добрый вечер", "добрый\n  вечер всем")).toBe(true));
  it("неразрывный пробел", () => expect(matches("exact", "привет мир", "привет\u00A0мир")).toBe(true));
  it("невидимые символы", () => expect(matches("contains", "привет", "при\u200Bвет")).toBe(true));
});

describe("номера и коды (вымышленные данные)", () => {
  it("IBAN с пробелами находится по слитному запросу", () =>
    expect(matches("contains", "DE89370400440532013000", "IBAN:\nDE89 3704 0044 0532 0130 00")).toBe(true));
  it("номер с дефисами находится по запросу с пробелами", () =>
    expect(matches("contains", "+7 999 000 00 00", "звони 8-999-000-00-00 или +7(999)000-00-00")).toBe(true));
  it("обычные слова без цифр так не сравниваются", () => expect(matches("contains", "кот", "к о т")).toBe(false));
});

describe("пустые сообщения и пустой запрос", () => {
  it("сообщение без текста не подходит", () => {
    expect(matches("contains", "a", "")).toBe(false);
    expect(matches("contains", "a", undefined)).toBe(false);
    expect(matches("exact", "a", null)).toBe(false);
  });
  it("пустой запрос не подходит ни к чему", () => {
    expect(matches("contains", "   ", "текст")).toBe(false);
    expect(matches("exact", "", "")).toBe(false);
  });
});

describe("отсечка по времени", () => {
  const cutoff = 1_700_000_000;
  it("раньше отсечки учитывается", () => expect(isBeforeCutoff(cutoff - 1, cutoff)).toBe(true));
  it("ровно на границе не учитывается", () => expect(isBeforeCutoff(cutoff, cutoff)).toBe(false));
  it("после отсечки не учитывается", () => expect(isBeforeCutoff(cutoff + 5, cutoff)).toBe(false));
});

describe("вспомогательное", () => {
  it("пачки по 100", () => {
    const parts = chunk(Array.from({ length: 250 }, (_, i) => i), 100);
    expect(parts.map((p) => p.length)).toEqual([100, 100, 50]);
  });
  it("распознаёт FLOOD_WAIT", () => {
    expect(floodWaitSeconds({ errorMessage: "FLOOD_WAIT_17" })).toBe(17);
    expect(floodWaitSeconds({ errorMessage: "FLOOD", seconds: 30 })).toBe(30);
    expect(floodWaitSeconds({ errorMessage: "CHANNEL_PRIVATE" })).toBe(null);
  });
});

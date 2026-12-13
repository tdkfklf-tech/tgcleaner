import { describe, expect, it } from "vitest";
import { DEFAULT_SCOPE, inScope, isEverywhere, type Scope } from "../src/scope";

const clone = (): Scope => structuredClone(DEFAULT_SCOPE);

describe("где искать", () => {
  it("по умолчанию — везде", () => {
    expect(isEverywhere(clone())).toBe(true);
    expect(inScope({ key: "1", kind: "groups", archived: true }, clone())).toBe(true);
  });
  it("выключенный тип не ищется", () => {
    const s = clone();
    s.kinds.groups = false;
    expect(inScope({ key: "1", kind: "groups", archived: false }, s)).toBe(false);
    expect(inScope({ key: "2", kind: "private", archived: false }, s)).toBe(true);
    expect(isEverywhere(s)).toBe(false);
  });
  it("без архива", () => {
    const s = clone();
    s.archived = false;
    expect(inScope({ key: "1", kind: "private", archived: true }, s)).toBe(false);
    expect(inScope({ key: "1", kind: "private", archived: false }, s)).toBe(true);
  });
  it("ручной выбор важнее типов", () => {
    const s = clone();
    s.kinds.private = false;
    s.chats = ["7"];
    expect(inScope({ key: "7", kind: "private", archived: false }, s)).toBe(true);
    expect(inScope({ key: "8", kind: "groups", archived: false }, s)).toBe(false);
    expect(isEverywhere(s)).toBe(false);
  });
});

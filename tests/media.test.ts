import { describe, expect, it } from "vitest";
import { effectiveKinds } from "../src/media";

describe("типы вложений", () => {
  it("обычный выбор не меняется", () => expect(effectiveKinds(["photo", "file"])).toEqual(["photo", "file"]));
  it("«все сообщения» заменяет остальные типы", () => expect(effectiveKinds(["photo", "all"])).toEqual(["all"]));
});

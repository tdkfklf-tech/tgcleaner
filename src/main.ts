import "./polyfills"; // должен идти первым: GramJS ждёт глобальный Buffer
import type { TelegramClient } from "telegram";
import { CONCURRENCY, deleteFound, scan, serverNow, type ChatResult, type Progress } from "./cleaner";
import type { Mode } from "./match";
import { createClient, hasSavedSession, loadApiCreds, persistSession, saveApiCreds, signIn, signOut } from "./telegram";
import { tg, keepAwake } from "./platform";

const app = document.getElementById("app")!;
let client: TelegramClient | null = null;

/** Небольшой помощник для DOM. Текст всегда ставится через textContent, без innerHTML. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

function screen(...nodes: Node[]) {
  app.replaceChildren(h("h1", { textContent: "TgCleaner" }), ...nodes);
}

/* ---------- Шаг 1: api_id и api_hash ---------- */

function showCredsForm() {
  const id = h("input", { inputMode: "numeric", placeholder: "api_id" });
  const hash = h("input", { placeholder: "api_hash", autocomplete: "off" });
  const err = h("div", { class: "error" });
  const btn = h("button", { textContent: "Продолжить" });
  btn.onclick = () => {
    const apiId = Number(id.value.trim());
    const apiHash = hash.value.trim();
    if (!Number.isInteger(apiId) || apiId <= 0 || !/^[0-9a-f]{32}$/i.test(apiHash)) {
      err.textContent = "Проверьте api_id (число) и api_hash (32 символа).";
      return;
    }
    saveApiCreds({ apiId, apiHash });
    void startLogin();
  };
  screen(
    h(
      "div",
      { class: "card" },
      h("p", { class: "hint", textContent: "Получите api_id и api_hash на my.telegram.org → API development tools. Они хранятся только на этом устройстве." }),
      h("label", { textContent: "api_id" }),
      id,
      h("label", { textContent: "api_hash" }),
      hash,
      err,
      btn,
    ),
  );
}

/* ---------- Шаг 2: вход в аккаунт ---------- */

/** Показывает одно поле ввода и ждёт ответа пользователя. */
function ask(title: string, opts: { type?: string; hint?: string; error?: string } = {}): Promise<string> {
  return new Promise((resolve) => {
    const input = h("input", { type: opts.type ?? "text", autocomplete: "off" });
    const btn = h("button", { textContent: "Далее" });
    const submit = () => {
      if (input.value.trim()) resolve(input.value.trim());
    };
    btn.onclick = submit;
    input.onkeydown = (e) => e.key === "Enter" && submit();
    screen(
      h(
        "div",
        { class: "card" },
        h("label", { textContent: title }),
        opts.hint ? h("p", { class: "hint", textContent: opts.hint }) : null,
        input,
        opts.error ? h("div", { class: "error", textContent: opts.error }) : null,
        btn,
      ),
      resetCredsLink(),
    );
    input.focus();
  });
}

function resetCredsLink() {
  const b = h("button", { class: "ghost", textContent: "Сменить api_id / api_hash" });
  b.onclick = async () => {
    await signOut(client);
    client = null;
    localStorage.removeItem("tgcleaner.api");
    showCredsForm();
  };
  return b;
}

async function startLogin() {
  const creds = loadApiCreds();
  if (!creds) return showCredsForm();
  screen(h("p", { class: "hint", textContent: "Подключение к Telegram…" }));
  client = createClient(creds);
  let lastError = "";
  try {
    await client.connect();
    if (hasSavedSession() && (await client.checkAuthorization())) {
      return showMain();
    }
    await signIn(client, {
      phone: () => ask("Номер телефона", { type: "tel", hint: "В международном формате, например +79991234567" }),
      code: () =>
        ask("Код из Telegram", {
          type: "text",
          hint: "Код пришёл в приложение Telegram (чат «Telegram»).",
          error: takeError(),
        }),
      password: (hint) =>
        ask("Пароль двухэтапной аутентификации", {
          type: "password",
          hint: hint ? `Подсказка: ${hint}` : undefined,
          error: takeError(),
        }),
      onError: (e) => {
        lastError = humanAuthError(e.message);
      },
    });
    showMain();
  } catch (e) {
    screen(
      h("div", { class: "card" }, h("div", { class: "error", textContent: `Не удалось войти: ${(e as Error).message}` })),
      retryButton(),
      resetCredsLink(),
    );
  }
  function takeError() {
    const e = lastError;
    lastError = "";
    return e;
  }
}

function humanAuthError(code: string): string {
  if (code.includes("PHONE_CODE_INVALID")) return "Неверный код, попробуйте ещё раз.";
  if (code.includes("PHONE_CODE_EXPIRED")) return "Код устарел. Перезапустите вход.";
  if (code.includes("PASSWORD_HASH_INVALID")) return "Неверный пароль.";
  if (code.includes("PHONE_NUMBER_INVALID")) return "Неверный номер телефона.";
  if (code.includes("API_ID_INVALID")) return "Неверные api_id / api_hash.";
  return code;
}

function retryButton() {
  const b = h("button", { textContent: "Попробовать снова" });
  b.onclick = () => void startLogin();
  return b;
}

/* ---------- Шаг 3: поиск и удаление ---------- */

function showMain() {
  persistSession(client!);
  const query = h("textarea", { placeholder: "Текст, слово или фраза" });
  const modes = h(
    "div",
    { class: "modes" },
    modeOption("contains", "По контексту", "фраза встречается в сообщении", true),
    modeOption("exact", "Подстрочно", "сообщение совпадает полностью", false),
  );
  const findBtn = h("button", { textContent: "Найти" });
  const err = h("div", { class: "error" });
  const logout = h("button", { class: "ghost", textContent: "Выйти из аккаунта" });
  logout.onclick = async () => {
    await signOut(client);
    client = null;
    void startLogin();
  };

  findBtn.onclick = () => {
    const q = query.value;
    if (!q.trim()) {
      err.textContent = "Введите текст для поиска.";
      return;
    }
    const mode = (modes.querySelector("input:checked") as HTMLInputElement).value as Mode;
    void runScan(q, mode);
  };

  screen(
    h(
      "div",
      { class: "card" },
      h("label", { textContent: "Что удалить" }),
      query,
      modes,
      h("p", {
        class: "hint",
        textContent:
          "Ищутся только ваши сообщения во всех чатах, включая архив. Удаляются у всех собеседников. Регистр букв не важен.",
      }),
      err,
      findBtn,
    ),
    h("div", { class: "row" }, logout),
  );
}

function modeOption(value: Mode, title: string, sub: string, checked: boolean) {
  return h(
    "label",
    {},
    h("input", { type: "radio", name: "mode", value, checked }),
    h("span", { textContent: title }),
    h("small", { textContent: sub }),
  );
}

function progressView() {
  const title = h("div", { textContent: "" });
  const bar = h("div");
  const stats = h("div", { class: "stats" });
  const current = h("p", { class: "hint" });
  const wait = h("p", { class: "hint" });
  const node = h(
    "div",
    { class: "card" },
    title,
    h("div", { class: "bar" }, bar),
    stats,
    current,
    wait,
  );
  const update = (p: Progress) => {
    title.textContent = p.phase === "scan" ? "Поиск сообщений…" : "Удаление…";
    const pct = p.chatsTotal ? Math.round((p.chatsDone / p.chatsTotal) * 100) : 0;
    bar.style.width = `${pct}%`;
    stats.replaceChildren(
      h("span", { textContent: `Чаты: ${p.chatsDone} / ${p.chatsTotal}` }),
      h("span", {
        textContent: p.phase === "scan" ? `Найдено: ${p.found}` : `Удалено: ${p.deleted} / ${p.found}`,
      }),
    );
    current.textContent = p.current ? `Сейчас: ${p.current}` : "";
    wait.textContent = p.waitSeconds ? `Telegram попросил паузу: ${p.waitSeconds} с. Продолжу автоматически.` : "";
  };
  return { node, update };
}

function warningBanner() {
  return h("div", {
    class: "warning",
    textContent: "Не сворачивайте приложение и не гасите экран до окончания. При сворачивании телефон приостанавливает работу.",
  });
}

async function busy<T>(fn: () => Promise<T>): Promise<T> {
  const release = await keepAwake();
  tg?.enableClosingConfirmation?.();
  try {
    return await fn();
  } finally {
    tg?.disableClosingConfirmation?.();
    release();
  }
}

async function runScan(query: string, mode: Mode) {
  const pv = progressView();
  screen(warningBanner(), pv.node);
  try {
    const results = await busy(async () => {
      // Отсечка: точное время сервера Telegram в момент нажатия «Найти».
      const cutoff = await serverNow(client!);
      return scan(client!, query, mode, cutoff, pv.update);
    });
    showFound(results);
  } catch (e) {
    showFatal(e);
  }
}

function showFound(results: ChatResult[]) {
  const withIds = results.filter((r) => r.ids.length > 0);
  const total = withIds.reduce((s, r) => s + r.ids.length, 0);
  const failed = results.filter((r) => r.error);
  const back = h("button", { class: "ghost", textContent: "← Изменить запрос" });
  back.onclick = () => showMain();

  if (total === 0) {
    screen(
      h("div", { class: "card" }, h("div", { textContent: "Подходящих сообщений не найдено." }), errorsBlock(failed, "Не удалось проверить")),
      back,
    );
    return;
  }

  const del = h("button", { class: "danger", textContent: `Удалить ${total} у всех` });
  del.onclick = () => void runDelete(results);
  screen(
    h(
      "div",
      { class: "card" },
      h("div", { textContent: `Найдено ${total} сообщений в ${withIds.length} чатах.` }),
      h("p", { class: "hint", textContent: "Удаление необратимо. Сообщения пропадут у всех собеседников, где Telegram это позволяет." }),
      chatsTable(withIds, false),
      errorsBlock(failed, "Не удалось проверить"),
      del,
    ),
    back,
  );
}

async function runDelete(results: ChatResult[]) {
  const pv = progressView();
  screen(warningBanner(), pv.node);
  try {
    await busy(() => deleteFound(client!, results, pv.update));
    showReport(results);
  } catch (e) {
    showFatal(e);
  }
}

function showReport(results: ChatResult[]) {
  const withIds = results.filter((r) => r.ids.length > 0);
  const found = withIds.reduce((s, r) => s + r.ids.length, 0);
  const deleted = withIds.reduce((s, r) => s + r.deleted, 0);
  const failed = results.filter((r) => r.error);
  const again = h("button", { textContent: "Новый поиск" });
  again.onclick = () => showMain();
  screen(
    h(
      "div",
      { class: "card" },
      h("div", { textContent: `Готово. Удалено ${deleted} из ${found}.` }),
      chatsTable(withIds, true),
      errorsBlock(failed, "Не удалось удалить"),
      limitsBlock(),
    ),
    again,
  );
}

function chatsTable(rows: ChatResult[], withDeleted: boolean) {
  const table = h("table");
  for (const r of rows) {
    table.append(
      h(
        "tr",
        {},
        h("td", { textContent: r.title }),
        h("td", { class: "num", textContent: withDeleted ? `${r.deleted} / ${r.ids.length}` : String(r.ids.length) }),
      ),
    );
  }
  return h("details", {}, h("summary", { textContent: "По чатам" }), table);
}

function errorsBlock(rows: ChatResult[], title: string) {
  if (!rows.length) return null;
  const table = h("table");
  for (const r of rows) table.append(h("tr", {}, h("td", { textContent: r.title }), h("td", { class: "error", textContent: r.error ?? "" })));
  return h("details", { open: true }, h("summary", { textContent: `${title}: ${rows.length}` }), table);
}

function limitsBlock() {
  return h(
    "details",
    {},
    h("summary", { textContent: "Что приложение не видит" }),
    h("p", {
      class: "hint",
      textContent:
        "Секретные чаты (они хранятся только на исходном устройстве), чаты, из которых вы вышли или где вас заблокировали, " +
        "комментарии в каналах, на группу обсуждения которых вы не подписаны, и сообщения, отправленные от имени канала. " +
        "Чтобы перепроверить, просто запустите тот же поиск ещё раз.",
    }),
  );
}

function showFatal(e: unknown) {
  const back = h("button", { textContent: "Назад" });
  back.onclick = () => showMain();
  screen(h("div", { class: "card" }, h("div", { class: "error", textContent: `Ошибка: ${(e as Error)?.message ?? e}` })), back);
}

/* ---------- Запуск ---------- */

tg?.ready();
tg?.expand();
tg?.disableVerticalSwipes?.();
if (tg) document.documentElement.classList.add("tg");
console.info(`TgCleaner: параллельность ${CONCURRENCY}`);
void startLogin();

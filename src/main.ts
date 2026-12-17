import "./polyfills"; // должен идти первым: GramJS ждёт глобальный Buffer
import type { TelegramClient } from "telegram";
import { CONCURRENCY, chatInfo, deleteFound, loadDialogs, scan, scanMedia, serverNow, type ChatResult, type Progress, type ScanSummary } from "./cleaner";
import { cacheStats, clearCache } from "./cache";
import { wipeEverything } from "./wipe";
import { DEFAULT_MEDIA, MEDIA_LABELS, type MediaKind } from "./media";
import { FULL_RESCAN_DAYS } from "./cachePlan";
import type { Mode } from "./match";
import {
  createClient,
  hasSavedSession,
  loadApiCreds,
  passwordHint,
  persistSession,
  requestCode,
  saveApiCreds,
  signOut,
  submitCode,
  submitPassword,
  qrSignIn,
  type ApiCreds,
  type Cancel,
} from "./telegram";
import { tg, keepAwake } from "./platform";
import qrcode from "qrcode-generator";
import { Api } from "telegram";
import { KIND_LABELS, loadScope, saveScope, type ChatKind, type Scope } from "./scope";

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

/* ---------- Вход: api_id, api_hash и номер на одном экране, затем код и пароль ---------- */

/**
 * Карточка с формой: кнопка блокируется на время запроса и показывает, что идёт работа,
 * а любая ошибка выводится прямо под полями.
 */
function formCard(opts: {
  fields: Node[];
  button: string;
  busyText: string;
  onSubmit: () => Promise<void>;
  extra?: Node[];
}) {
  const err = h("div", { class: "error" });
  const btn = h("button", { textContent: opts.button });
  const submit = async () => {
    if (btn.disabled) return;
    err.textContent = "";
    btn.disabled = true;
    btn.textContent = opts.busyText;
    try {
      await opts.onSubmit();
    } catch (e) {
      err.textContent = humanAuthError(e);
      btn.disabled = false;
      btn.textContent = opts.button;
    }
  };
  btn.onclick = () => void submit();
  for (const f of opts.fields) {
    if (f instanceof HTMLInputElement) f.onkeydown = (e) => e.key === "Enter" && void submit();
  }
  screen(h("div", { class: "card" }, ...opts.fields, err, btn), ...(opts.extra ?? []));
  (opts.fields.find((f) => f instanceof HTMLInputElement && !f.value) as HTMLInputElement | undefined)?.focus();
}

function field(label: string, input: HTMLInputElement, hint?: string) {
  return h("div", { class: "field" }, h("label", { textContent: label }), input, hint ? h("p", { class: "hint", textContent: hint }) : null);
}

/**
 * Ограничение по времени для сетевых шагов входа. Если Telegram недоступен, GramJS переподключается
 * бесконечно, и без этого кнопка навсегда осталась бы в состоянии «Отправляю код…».
 */
async function withTimeout<T>(work: Promise<T>, ms = 25000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("CONNECT_TIMEOUT")), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function boot() {
  const creds = loadApiCreds();
  if (creds && hasSavedSession()) {
    screen(h("p", { class: "hint", textContent: "Подключение к Telegram…" }));
    try {
      client = createClient(creds);
      if (await withTimeout(client.connect().then(() => client!.checkAuthorization()))) return showMain();
    } catch {
      /* сессия недействительна или нет сети — покажем форму входа */
    }
  }
  showLoginForm();
}

function showLoginForm() {
  const saved = loadApiCreds();
  const apiId = h("input", { inputMode: "numeric", autocomplete: "off", value: saved ? String(saved.apiId) : "" });
  const apiHash = h("input", { autocomplete: "off", value: saved?.apiHash ?? "" });
  const phone = h("input", { type: "tel", autocomplete: "tel", placeholder: "+79991234567" });
  const qrButton = h("button", { class: "secondary", textContent: "Войти по QR-коду" });
  const qrErr = h("div", { class: "error" });
  qrButton.onclick = () => {
    try {
      showQrLogin(readCreds(apiId, apiHash));
    } catch (e) {
      qrErr.textContent = (e as Error).message;
    }
  };

  formCard({
    fields: [
      h("p", {
        class: "hint",
        textContent: "api_id и api_hash берутся на my.telegram.org → API development tools. Всё хранится только на этом устройстве.",
      }),
      field("api_id", apiId),
      field("api_hash", apiHash),
      field("Номер телефона", phone, "В международном формате, с плюсом и кодом страны."),
    ],
    button: "Получить код",
    busyText: "Отправляю код…",
    onSubmit: async () => {
      const creds = readCreds(apiId, apiHash);
      const number = phone.value.replace(/[\s()-]/g, "");
      if (!/^\+?\d{7,15}$/.test(number)) throw new Error("Проверьте номер телефона: только цифры и плюс в начале.");
      const c = await freshClient(creds);
      const { phoneCodeHash, isCodeViaApp } = await withTimeout(c.connect().then(() => requestCode(c, creds, number)));
      showCodeForm(creds, number, phoneCodeHash, isCodeViaApp);
    },
    extra: [qrButton, qrErr, wipeButton()],
  });
}

/** Проверяет и сохраняет api_id / api_hash из полей формы. */
function readCreds(apiId: HTMLInputElement, apiHash: HTMLInputElement): ApiCreds {
  const creds = { apiId: Number(apiId.value.trim()), apiHash: apiHash.value.trim() };
  if (!Number.isInteger(creds.apiId) || creds.apiId <= 0) throw new Error("api_id должен быть числом.");
  if (!/^[0-9a-f]{32}$/i.test(creds.apiHash)) throw new Error("api_hash должен состоять из 32 символов (0-9, a-f).");
  saveApiCreds(creds);
  return creds;
}

/** Новый клиент на случай, если api_id/api_hash поменялись. */
async function freshClient(creds: ApiCreds): Promise<TelegramClient> {
  await client?.disconnect().catch(() => {});
  client = createClient(creds);
  return client;
}

/** Вход по QR-коду: код сканируется в Telegram на другом устройстве. */
function showQrLogin(creds: ApiCreds) {
  const cancel: Cancel = { cancelled: false };
  const img = h("img", { class: "qr", alt: "QR-код для входа" });
  const status = h("p", { class: "hint", textContent: "Подключение к Telegram…" });
  const err = h("div", { class: "error" });
  const back = h("button", { class: "ghost", textContent: "← Войти по номеру телефона" });
  back.onclick = () => {
    cancel.cancelled = true;
    showLoginForm();
  };
  screen(
    h(
      "div",
      { class: "card" },
      h("div", { textContent: "Вход по QR-коду" }),
      h("p", {
        class: "hint",
        textContent:
          "Откройте Telegram на другом устройстве, где вы уже вошли: Настройки → Устройства → Подключить устройство, и наведите камеру на код.",
      }),
      img,
      status,
      err,
    ),
    back,
  );

  // Если за 25 секунд не пришёл ни один код, Telegram недоступен: сообщаем, а не крутим загрузку вечно.
  let gotToken = false;
  const noNetwork = setTimeout(() => {
    if (gotToken || cancel.cancelled) return;
    cancel.cancelled = true;
    err.textContent = humanAuthError(new Error("CONNECT_TIMEOUT"));
    status.textContent = "";
  }, 25000);

  void (async () => {
    try {
      const c = await freshClient(creds);
      await withTimeout(c.connect());
      const r = await qrSignIn(
        c,
        creds,
        (url) => {
          gotToken = true;
          const qr = qrcode(0, "M");
          qr.addData(url);
          qr.make();
          img.src = qr.createDataURL(6, 2);
          status.textContent = "Код обновляется автоматически каждые 30 секунд.";
        },
        cancel,
      );
      if (cancel.cancelled) return;
      if (r === "ok") showMain();
      else await showPasswordForm(creds);
    } catch (e) {
      if (cancel.cancelled || (e as Error)?.message === "QR_CANCELLED") return;
      err.textContent = humanAuthError(e);
      status.textContent = "";
    } finally {
      clearTimeout(noNetwork);
    }
  })();
}

function showCodeForm(creds: ApiCreds, phone: string, phoneCodeHash: string, viaApp: boolean) {
  const code = h("input", { inputMode: "numeric", autocomplete: "one-time-code" });
  const back = h("button", { class: "ghost", textContent: "← Изменить номер или api_id" });
  back.onclick = () => showLoginForm();
  formCard({
    fields: [
      field(
        "Код подтверждения",
        code,
        viaApp ? "Код пришёл в приложение Telegram, в чат «Telegram»." : "Код пришёл по SMS.",
      ),
    ],
    button: "Войти",
    busyText: "Проверяю код…",
    onSubmit: async () => {
      if (!code.value.trim()) throw new Error("Введите код.");
      const r = await withTimeout(submitCode(client!, phone, phoneCodeHash, code.value.trim()));
      if (r === "ok") showMain();
      else await showPasswordForm(creds);
    },
    extra: [back],
  });
}

async function showPasswordForm(creds: ApiCreds) {
  const hint = await passwordHint(client!);
  const pwd = h("input", { type: "password", autocomplete: "current-password" });
  formCard({
    fields: [field("Пароль двухэтапной аутентификации", pwd, hint ? `Подсказка: ${hint}` : undefined)],
    button: "Войти",
    busyText: "Проверяю пароль…",
    onSubmit: async () => {
      if (!pwd.value) throw new Error("Введите пароль.");
      await withTimeout(submitPassword(client!, creds, pwd.value));
      showMain();
    },
  });
}

function humanAuthError(e: unknown): string {
  const code = (e as { errorMessage?: string })?.errorMessage || (e as Error)?.message || String(e);
  const map: [string, string][] = [
    ["CONNECT_TIMEOUT", "Telegram не ответил за 25 секунд. Проверьте интернет или VPN и попробуйте ещё раз."],
    ["API_ID_INVALID", "Неверные api_id или api_hash. Скопируйте их заново с my.telegram.org."],
    ["API_ID_PUBLISHED_FLOOD", "Этот api_id заблокирован Telegram. Создайте новое приложение на my.telegram.org."],
    ["PHONE_NUMBER_INVALID", "Telegram не принял номер. Введите его с кодом страны, например +79991234567."],
    ["PHONE_NUMBER_BANNED", "Этот номер заблокирован в Telegram."],
    ["PHONE_NUMBER_FLOOD", "Слишком много попыток входа с этого номера. Попробуйте позже."],
    ["PHONE_CODE_INVALID", "Неверный код, попробуйте ещё раз."],
    ["PHONE_CODE_EXPIRED", "Код устарел. Вернитесь назад и запросите новый."],
    ["PASSWORD_HASH_INVALID", "Неверный пароль."],

  ];
  for (const [k, v] of map) if (code.includes(k)) return v;
  const secs = (e as { seconds?: number })?.seconds ?? Number(/FLOOD_WAIT_(\d+)/.exec(code)?.[1]);
  if (secs) return `Telegram просит подождать ${Math.ceil(secs / 60)} мин перед следующей попыткой.`;
  return code;
}

/* ---------- Шаг 3: поиск и удаление ---------- */

/** Состояние формы поиска сохраняется при переходе к выбору чатов и обратно. */
let scope: Scope = loadScope();
let draftQuery = "";
let draftMode: Mode | "media" = "contains";
let mediaKinds: MediaKind[] = [...DEFAULT_MEDIA];

function showMain() {
  persistSession(client!);
  const query = h("textarea", { placeholder: "Текст, слово или фраза", value: draftQuery });
  query.oninput = () => (draftQuery = query.value);
  const modes = h(
    "div",
    { class: "modes" },
    modeOption("contains", "По контексту", "фраза встречается в сообщении", draftMode === "contains"),
    modeOption("exact", "Подстрочно", "сообщение совпадает полностью", draftMode === "exact"),
    modeOption("media", "Медиа и файлы", "по типу, без текста", draftMode === "media"),
  );
  const mediaBox = mediaChooser();
  const textBox = h("div", { class: "field" }, h("label", { textContent: "Что удалить" }), query);
  const syncMode = () => {
    const media = draftMode === "media";
    mediaBox.hidden = !media;
    textBox.hidden = media;
    findBtn.textContent = "Найти";
  };
  modes.onchange = () => {
    draftMode = (modes.querySelector("input:checked") as HTMLInputElement).value as Mode | "media";
    syncMode();
  };
  const findBtn = h("button", { textContent: "Найти" });
  const err = h("div", { class: "error" });
  const fullBox = h("input", { type: "checkbox" });
  const fullLabel = h(
    "label",
    { class: "check" },
    fullBox,
    h("span", { textContent: "Полная проверка (без кэша, дольше)" }),
  );
  const cacheInfo = h("p", { class: "hint" });
  void describeCache(cacheInfo);
  const logout = h("button", { class: "ghost", textContent: "Выйти из аккаунта" });
  logout.onclick = async () => {
    await clearCache().catch(() => {});
    await signOut(client);
    client = null;
    void boot();
  };
  const resetCache = h("button", { class: "ghost", textContent: "Очистить кэш" });
  resetCache.onclick = async () => {
    await clearCache();
    void describeCache(cacheInfo);
  };

  findBtn.onclick = () => {
    if (draftMode === "media") {
      if (!mediaKinds.length) {
        err.textContent = "Выберите хотя бы один тип.";
        return;
      }
      if (!scope.chats?.length && !Object.values(scope.kinds).some(Boolean)) {
        err.textContent = "Выберите, где искать: хотя бы один тип чатов.";
        return;
      }
      void runMediaScan();
      return;
    }
    const q = query.value;
    if (!q.trim()) {
      err.textContent = "Введите текст для поиска.";
      return;
    }
    if (!scope.chats?.length && !Object.values(scope.kinds).some(Boolean)) {
      err.textContent = "Выберите, где искать: хотя бы один тип чатов.";
      return;
    }
    const mode = (modes.querySelector("input:checked") as HTMLInputElement).value as Mode;
    void runScan(q, mode, fullBox.checked);
  };

  screen(
    h(
      "div",
      { class: "card" },
      modes,
      textBox,
      mediaBox,
      scopeBlock(),
      h("p", {
        class: "hint",
        textContent:
          "Ищутся ваши сообщения, а в личных чатах ещё и сообщения собеседников с этим текстом. Удаляются у всех. Регистр букв не важен.",
      }),
      fullLabel,
      cacheInfo,
      err,
      findBtn,
    ),
    h("div", { class: "row" }, logout, resetCache),
    apiKeysBlock(),
    wipeButton(),
  );
  syncMode();
}

/** Выбор типов вложений для режима «Медиа и файлы». */
function mediaChooser() {
  const chips = h("div", { class: "chips" });
  for (const k of Object.keys(MEDIA_LABELS) as MediaKind[]) {
    const box = h("input", { type: "checkbox", checked: mediaKinds.includes(k) });
    box.onchange = () => {
      mediaKinds = box.checked ? [...mediaKinds, k] : mediaKinds.filter((x) => x !== k);
    };
    chips.append(h("label", { class: "chip" }, box, h("span", { textContent: MEDIA_LABELS[k] })));
  }
  return h(
    "div",
    { class: "field" },
    h("label", { textContent: "Какие сообщения удалить" }),
    chips,
    h("p", {
      class: "hint",
      textContent:
        "В личных чатах и с ботами удаляются вложения обеих сторон, у вас и у собеседника. В группах только ваши. " +
        "«Все сообщения целиком» удалит в личных чатах всю переписку.",
    }),
  );
}

async function runMediaScan() {
  const pv = progressView();
  screen(warningBanner(), pv.node);
  try {
    const summary = await busy(async () => {
      const cutoff = await serverNow(client!);
      return scanMedia(client!, mediaKinds, cutoff, scope, pv.update);
    });
    showFound(summary.results, summary);
  } catch (e) {
    showFatal(e);
  }
}

/**
 * Кнопка полного стирания данных приложения с устройства. Срабатывает со второго нажатия,
 * чтобы не стереть всё случайно.
 */
function wipeButton() {
  const btn = h("button", { class: "ghost danger-text", textContent: "Стереть все данные приложения с устройства" });
  let armed = false;
  btn.onclick = async () => {
    if (!armed) {
      armed = true;
      btn.textContent = "Точно стереть? Нажмите ещё раз";
      setTimeout(() => {
        armed = false;
        btn.textContent = "Стереть все данные приложения с устройства";
      }, 5000);
      return;
    }
    btn.disabled = true;
    btn.textContent = "Стираю…";
    await wipeEverything(client).catch(() => {});
    client = null;
    scope = loadScope();
    draftQuery = "";
    screen(
      h(
        "div",
        { class: "card" },
        h("div", { textContent: "Все данные приложения стёрты с этого устройства." }),
        h("p", {
          class: "hint",
          textContent:
            "Сессия завершена в Telegram, удалены API-ключи, кэш сообщений и настройки. " +
            "Сам браузер ещё помнит, что вы открывали этот адрес: историю посещений можно очистить в настройках браузера. " +
            "В Telegram уведомление о входе нового устройства остаётся в чате «Telegram», его можно удалить вручную.",
        }),
      ),
    );
  };
  return btn;
}

/** Блок «Где искать»: типы чатов, архив и ручной выбор конкретных чатов. */
function scopeBlock() {
  const wrap = h("div", { class: "field" }, h("label", { textContent: "Где искать" }));
  if (scope.chats?.length) {
    const reset = h("button", { class: "ghost", textContent: "Сбросить выбор" });
    reset.onclick = () => {
      scope.chats = undefined;
      showMain();
    };
    const edit = h("button", { class: "ghost", textContent: "Изменить" });
    edit.onclick = () => void showChatPicker();
    wrap.append(h("div", { class: "row" }, h("span", { textContent: `Выбрано чатов: ${scope.chats.length}` }), edit), reset);
    return wrap;
  }
  const chips = h("div", { class: "chips" });
  for (const k of Object.keys(KIND_LABELS) as ChatKind[]) {
    const box = h("input", { type: "checkbox", checked: scope.kinds[k] });
    box.onchange = () => {
      scope.kinds[k] = box.checked;
      saveScope(scope);
    };
    chips.append(h("label", { class: "chip" }, box, h("span", { textContent: KIND_LABELS[k] })));
  }
  const arch = h("input", { type: "checkbox", checked: scope.archived });
  arch.onchange = () => {
    scope.archived = arch.checked;
    saveScope(scope);
  };
  chips.append(h("label", { class: "chip" }, arch, h("span", { textContent: "Архив" })));
  const pick = h("button", { class: "ghost", textContent: "Выбрать конкретные чаты…" });
  pick.onclick = () => void showChatPicker();
  wrap.append(chips, pick);
  return wrap;
}

/** Экран выбора конкретных чатов: список всех диалогов с поиском по названию. */
async function showChatPicker() {
  const status = h("p", { class: "hint", textContent: "Загрузка списка чатов…" });
  const cancel = h("button", { class: "ghost", textContent: "← Назад" });
  cancel.onclick = () => showMain();
  screen(h("div", { class: "card" }, status), cancel);

  let dialogs: Awaited<ReturnType<typeof loadDialogs>>;
  try {
    dialogs = await loadDialogs(client!, (n) => (status.textContent = `Загрузка списка чатов: ${n}`));
  } catch (e) {
    status.textContent = "";
    screen(h("div", { class: "card" }, h("div", { class: "error", textContent: humanAuthError(e) })), cancel);
    return;
  }

  const selected = new Set(scope.chats ?? []);
  const filter = h("input", { type: "search", placeholder: "Поиск по названию" });
  const list = h("div", { class: "picklist" });
  const done = h("button");
  const updateDone = () => (done.textContent = selected.size ? `Готово: выбрано ${selected.size}` : "Готово");
  const rows = dialogs.map((d) => {
    const info = chatInfo(d);
    const title = d.entity instanceof Api.User && d.entity.self ? "Избранное" : d.title || d.name || info.key;
    const box = h("input", { type: "checkbox", checked: selected.has(info.key) });
    box.onchange = () => {
      if (box.checked) selected.add(info.key);
      else selected.delete(info.key);
      updateDone();
    };
    const row = h(
      "label",
      { class: "pick" },
      box,
      h("span", { textContent: title }),
      h("small", { textContent: KIND_LABELS[info.kind] + (info.archived ? " · архив" : "") }),
    );
    return { row, text: title.toLocaleLowerCase() };
  });
  for (const r of rows) list.append(r.row);
  filter.oninput = () => {
    const q = filter.value.trim().toLocaleLowerCase();
    for (const r of rows) r.row.hidden = !!q && !r.text.includes(q);
  };
  done.onclick = () => {
    scope.chats = selected.size ? [...selected] : undefined;
    showMain();
  };
  updateDone();
  screen(
    h("div", { class: "card" }, h("div", { textContent: `Выберите чаты (${dialogs.length})` }), filter, list, done),
    cancel,
  );
  filter.focus();
}

/** Показывает, какие api_id и api_hash сейчас сохранены на устройстве. api_hash скрыт, пока не нажать «Показать». */
function apiKeysBlock() {
  const creds = loadApiCreds();
  if (!creds) return h("p", { class: "hint", textContent: "API-ключи не сохранены." });
  const masked = `${creds.apiHash.slice(0, 4)}${"•".repeat(24)}${creds.apiHash.slice(-4)}`;
  const hashText = h("code", { textContent: masked });
  const toggle = h("button", { class: "ghost", textContent: "Показать" });
  let shown = false;
  toggle.onclick = () => {
    shown = !shown;
    hashText.textContent = shown ? creds.apiHash : masked;
    toggle.textContent = shown ? "Скрыть" : "Показать";
  };
  return h(
    "details",
    { class: "card" },
    h("summary", { textContent: "API-ключи на этом устройстве" }),
    h("div", { class: "row" }, h("span", { textContent: "api_id" }), h("code", { textContent: String(creds.apiId) })),
    h("div", { class: "row" }, h("span", { textContent: "api_hash" }), hashText),
    toggle,
    h("p", {
      class: "hint",
      textContent: "Чтобы сменить ключи, выйдите из аккаунта и введите новые на экране входа.",
    }),
  );
}

/** Строка о состоянии кэша под формой поиска. */
async function describeCache(el: HTMLElement) {
  try {
    const st = await cacheStats();
    if (!st.chats) {
      el.textContent = "Кэш пуст: первый поиск загрузит все ваши сообщения, это займёт время. Следующие будут быстрыми.";
      return;
    }
    const days = st.lastFullScan ? Math.floor((Date.now() / 1000 - st.lastFullScan) / 86400) : null;
    const when = days === null ? "ещё не было" : days === 0 ? "сегодня" : `${days} дн. назад`;
    el.textContent =
      `В кэше ${st.messages} ваших сообщений из ${st.chats} чатов. Полная проверка: ${when}. ` +
      `Раз в ${FULL_RESCAN_DAYS} дней она запускается сама.`;
  } catch {
    el.textContent = "Кэш недоступен в этом браузере: каждый поиск будет полным.";
  }
}

function modeOption(value: Mode | "media", title: string, sub: string, checked: boolean) {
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

async function runScan(query: string, mode: Mode, full: boolean) {
  const pv = progressView();
  screen(warningBanner(), pv.node);
  try {
    const summary = await busy(async () => {
      // Отсечка: точное время сервера Telegram в момент нажатия «Найти».
      const cutoff = await serverNow(client!);
      return scan(client!, query, mode, cutoff, { full, scope }, pv.update);
    });
    showFound(summary.results, summary);
  } catch (e) {
    showFatal(e);
  }
}

function showFound(results: ChatResult[], summary?: ScanSummary) {
  const withIds = results.filter((r) => r.ids.length > 0);
  const total = withIds.reduce((s, r) => s + r.ids.length, 0);
  const failed = results.filter((r) => r.error);
  const back = h("button", { class: "ghost", textContent: "← Изменить запрос" });
  back.onclick = () => showMain();
  const how = summary
    ? h("p", {
        class: "hint",
        textContent: summary.media
          ? `Проверено чатов: ${summary.scannedChats}. Типы: ${mediaKinds.map((k) => MEDIA_LABELS[k].toLowerCase()).join(", ")}.`
          : `Проверено ваших сообщений с текстом: ${summary.scannedMessages} в ${summary.scannedChats} чатах. ` +
          (summary.extraFromServer
            ? `Поиск Telegram по личным чатам добавил ещё ${summary.extraFromServer}. `
            : "") +
          (summary.fullScan
            ? "Это была полная проверка."
            : `Из кэша без запросов к Telegram: ${summary.fromCache} чатов, найденное сверено с сервером.`),
      })
    : null;

  if (total === 0) {
    screen(
      h("div", { class: "card" }, h("div", { textContent: "Подходящих сообщений не найдено." }), how, errorsBlock(failed, "Не удалось проверить")),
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
      how,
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
void boot();

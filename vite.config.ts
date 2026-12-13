import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

/**
 * Content-Security-Policy для собранной версии: браузер может соединяться только с серверами Telegram,
 * а скрипты грузятся только с этого сайта и с telegram.org (официальный скрипт Mini Apps).
 * В режиме разработки CSP не добавляется, иначе ломается горячая перезагрузка Vite.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "connect-src 'self' wss://*.web.telegram.org",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function csp(): Plugin {
  return {
    name: "tgcleaner-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [csp()],
  // GramJS рассчитан и на Node.js. В браузере подменяем нужные ему встроенные модули маленькими заглушками.
  resolve: {
    alias: {
      util: fileURLToPath(new URL("./src/shims/util.ts", import.meta.url)),
      os: fileURLToPath(new URL("./src/shims/os.ts", import.meta.url)),
      events: fileURLToPath(new URL("./src/shims/events.ts", import.meta.url)),
      path: "path-browserify",
      // Как в официальной браузерной сборке GramJS: crypto берётся из его собственной реализации на WebCrypto.
      crypto: fileURLToPath(new URL("./node_modules/telegram/crypto/crypto.js", import.meta.url)),
    },
  },
  build: { target: "es2022", sourcemap: false },
});

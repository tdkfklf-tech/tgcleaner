/** GramJS использует глобальный Buffer из Node.js; в браузере подставляем его реализацию из пакета buffer. */
import { Buffer } from "buffer";

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

/**
 * Заглушка модуля events из Node.js. В браузере его использует только SOCKS-прокси GramJS,
 * который здесь не нужен; класс существует лишь для того, чтобы модуль загрузился.
 */
export class EventEmitter {
  on() { return this; }
  once() { return this; }
  off() { return this; }
  emit() { return false; }
  removeAllListeners() { return this; }
}
export default { EventEmitter };

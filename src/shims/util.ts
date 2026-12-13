/** Минимальная замена модуля util из Node.js: GramJS берёт из него только inspect.custom. */
const custom = Symbol.for("nodejs.util.inspect.custom");
export const inspect = Object.assign((v: unknown) => String(v), { custom });
export default { inspect };

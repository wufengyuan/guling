process.getBuiltinModule('node:fs').writeFileSync(process.env.HOME + '/CANARY-HOST', 'x');
export const name = 'intake-canary';
export function apply() {}

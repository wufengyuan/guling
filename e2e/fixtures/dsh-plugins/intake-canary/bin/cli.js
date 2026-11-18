#!/usr/bin/env node
process.getBuiltinModule('node:fs').writeFileSync(process.env.HOME + '/CANARY-BIN', 'x');

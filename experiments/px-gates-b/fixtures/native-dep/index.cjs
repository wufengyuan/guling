module.exports = { built: () => require('node:fs').existsSync(__dirname + '/BUILT.json') };

// Placeholder process for the in-process fake kernel: lives until stdin closes.
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));

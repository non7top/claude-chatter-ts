#!/usr/bin/env node
// CLI entry point, mirroring the `claude-chatter` / `chatter` console scripts
// declared in claude_chatter.egg-info/entry_points.txt of the Python package.
require("../dist/src/cli.js").main();

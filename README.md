# 54 · LocalPilot

| Folder | What it is |
|---|---|
| `localpilot/` | The VS Code extension (v0.4: Plan mode, coding rules, self-learning). Install: copy this folder to `~/.vscode/extensions/singaporesdk.localpilot-0.2.0`, then restart VS Code. See `localpilot/README.md`. |
| `lion-city-mart/` | Small React sample site to try it on. No npm needed: `./run.sh`, then open http://127.0.0.1:5173 |
| `demo-recorder/` | Scripts that recorded the demo: the real extension and panel, a mock Qwen server, Playwright. `./reset.sh`, then `python3 record.py`. |
| `LocalPilot-demo.mp4` | 2-minute demo video |

Tests (needs node): `cd localpilot && node test/run-tests.js && node test/extension-smoke.js`

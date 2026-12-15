# 54 · LocalPilot

| Folder | What it is |
|---|---|
| `localpilot/` | The VS Code extension (v0.4: Plan mode, coding rules, self-learning). Install: copy this folder to `~/.vscode/extensions/singaporesdk.localpilot-0.2.0`, then restart VS Code. See `localpilot/README.md`. |
| `lion-city-mart/` | Small React sample site to try it on. No npm needed: `./run.sh`, then open http://127.0.0.1:5173 |
| `demo-recorder/` | Scripts that recorded the demo: the real extension and panel, a mock Qwen server, Playwright. `./reset.sh`, then `python3 record.py`. |
| `LocalPilot-demo.mp4` | 2-minute demo video |

Tests (needs node): `cd localpilot && node test/run-tests.js && node test/extension-smoke.js`

## License

Free to use, copy and modify for **non-commercial** purposes, under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). This includes personal projects, study, research, hobby use and use by charities, schools and public bodies. **Commercial use is not allowed** without written permission from the author: no selling it, bundling it into a paid product or service, or using it for a company's commercial work. For a commercial licence, contact [@LalitKumarVermaCoding](https://github.com/LalitKumarVermaCoding).

Third-party files keep their own licences: React and Babel in `lion-city-mart/vendor/` are MIT (see `LICENSE-react.txt` and `LICENSE-babel.txt` there).

## Contributions

This project does **not accept outside contributions**. Pull requests are closed without review. You're welcome to use and modify it for non-commercial purposes under the license above.

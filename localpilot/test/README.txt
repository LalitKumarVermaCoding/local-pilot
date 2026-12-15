Run the tests (no npm needed):
  node test/run-tests.js        engine: index, search, edits, model client, agent, runner, CLI
  node test/extension-smoke.js  the VS Code extension against a fake vscode API + mock model
  node test/mock-llm.js         start a mock model server to try the extension without Qwen

# LocalPilot (prototype, v0.4)

LocalPilot is a chat-to-code assistant for VS Code that works only with **your company's local model** (Qwen or similar). It sends nothing to outside services and needs **no npm install, no build step and no dependencies**. It is plain JavaScript that runs on the Node that ships inside VS Code.

```
 you: "make the login button blue"
   │
   ▼
 ┌────────────── LocalPilot (inside VS Code) ──────────────┐
 │ 1. Local RAG index of your repo (keyword search over     │
 │    code-structure chunks + class/function symbol table,  │
 │    optional embeddings). Updated automatically on save.  │
 │ 2. Picks the smallest useful context: the open file and   │
 │    selection, classes/screens you name, @files, files     │
 │    named in the last error log, then the best search hits │
 │ 3. Sends that context to your Qwen API (streams tokens)    │
 │ 4. Reads SEARCH/REPLACE edits back and matches them even  │
 │    if the model gets the indentation wrong; if an edit     │
 │    doesn't match, it asks the model once more to fix it   │
 │ 5. Shows you a diff  →  Apply / Apply & Run / Reject / Undo│
 │ 6. Runs your app command, captures errors → "Fix error"   │
 └───────────────────────────────────────────────────────────┘
```

The model can also answer `NEED: path/File.kt`. When it does, LocalPilot sends that file and asks again (one extra round at most), so a slow model doesn't waste time guessing.

---

## 1. Install (no npm, no marketplace)

**Option A: copy the folder** (works on any VS Code version)
```bash
mkdir -p ~/.vscode/extensions
cp -R localpilot ~/.vscode/extensions/singaporesdk.localpilot-0.1.0
```
Then quit VS Code fully and reopen it. A chat icon appears in the left activity bar.

**Option B:** Command Palette → `Developer: Install Extension from Location…` → pick the `localpilot` folder (available in recent VS Code versions).

> If your company's VS Code policy blocks side-loaded extensions, use the **CLI** in section 5 instead. It uses the same engine and runs on VS Code's own Node, so nothing gets installed.

## 2. Point it at your Qwen server

In Settings, search for **LocalPilot**, or add these lines to `settings.json`:

```jsonc
// vLLM / LM Studio / llama.cpp server / most internal gateways (OpenAI-compatible)
"localPilot.baseUrl": "http://your-qwen-host:8000/v1",
"localPilot.model": "Qwen2.5-Coder-14B-Instruct",
"localPilot.apiKey": "",                       // if your endpoint needs a token
"localPilot.headers": { "X-Team": "mobile" },  // any extra headers your gateway needs
"localPilot.allowSelfSigned": true,            // internal HTTPS with corporate CA

// Ollama instead:
// "localPilot.baseUrl": "http://localhost:11434", "localPilot.model": "qwen2.5-coder:7b"
```

Then run **LocalPilot: Test Model Connection** from the ⋯ menu. It lists the models the server has, and you can pick one if the name is wrong.

**Qwen3:** `noThink` is on by default. It adds `/no_think` so the model skips long reasoning. On vLLM you can also set
`"localPilot.extraBody": {"chat_template_kwargs": {"enable_thinking": false}}`.

## 3. Set how your app runs

Click **▶ Run** the first time. LocalPilot looks at the repo and suggests a command, which you can edit:

| Project | Example run command |
|---|---|
| React / Vite web | `npm run dev` (hot reload: no restart needed after Apply) |
| React Native | `npx react-native run-ios` / `run-android` |
| Android | `./gradlew installDebug && adb shell am start -n com.your.app/.MainActivity` |
| iOS | `xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 15' -derivedDataPath build/lp build && xcrun simctl install booted build/lp/Build/Products/Debug-iphonesimulator/App.app && xcrun simctl launch booted com.your.app` |
| Flutter | `flutter run` |

The command is saved in the workspace settings (`localPilot.runCommand`). Output appears at the bottom of the panel, and the full log is in the **LocalPilot Run** output channel.

## 4. Daily use

1. Open the screen's file, or just name it: *"On ProfileView make the name bold and blue"*.
2. If it's useful, select the exact code first. It's sent as the main context.
3. Use `@theme.js` / `@colors.xml` to force a whole file into the context.
4. Watch the model stream its answer. Expand **Sent N files** to see exactly what context went out.
5. **Apply & Run**. If the build fails, press **Fix error**. The error lines and the files they point to go back to the model.
6. **↶** reverts the last applied change (the History tab can revert any step). **＋** starts a new chat. Follow-ups like *"make it a bit darker"* work within a chat.

### Plan mode (🗺 Plan)
For anything bigger than one edit, such as *"add a favourites feature with a page and a header link"*, switch the toggle under the chat to **🗺 Plan**:
1. **Plan.** Qwen gets a compact overview of the repo: the folder tree, the screens and routes, the files and classes most related to your request, `package.json`, one real file as a style example, and your coding rules. It returns 2–8 small steps, each listing the files to **create** or **modify**. Steps that create a file are moved before steps that use it.
2. **You edit the plan.** Change titles, details and file lists, reorder, untick or delete steps, add your own, or press **Re-plan**. Nothing touches your code yet.
3. **Build it.** Each step becomes a queued task. Its prompt contains the whole plan (with done steps marked), *"do ONLY this step"*, the step's files, and the files earlier steps created or changed.
   - By default, each step **waits for your Apply / Reject** before the next one starts.
   - **Apply each step automatically:** hands-off. Every step is still in History and on the git safety-net branch, so you can revert any of them.
   - **Build check after each step:** runs `localPilot.checkCommand` (e.g. `npx tsc --noEmit`, `./gradlew compileDebugKotlin`, `./run.sh --check`). If it fails, the errors go back to Qwen for **one automatic fix**. If it still fails, the plan pauses.
4. A rejected or failed step pauses the plan. Edit the step, then **Retry step** or **Skip**, and the plan carries on. **⏸ Pause** stops after the current step.

Plans are saved in `.localpilot/plans/` and survive restarts.

### Self-learning (Learned tab)
LocalPilot notices what goes wrong with **your** model in **your** project and turns it into short lessons. The lessons most relevant to each request (≈500 tokens at most) are added to its prompt, for both edits and plans, so the same mistake isn't repeated.

| What happens | What it learns | How |
|---|---|---|
| The model repeats an edit-format slip (line numbers in SEARCH, `...` placeholders, missing file path, indentation drift, short paths, whole-file listings, asking NEED for files it already has) | a **model habit**, e.g. *"Never put line numbers in SEARCH"* | detected without a model call; becomes active the 2nd time it's seen. Stored per model and shared by all projects |
| An error is fixed (**Fix error**, or the plan's automatic fix) | why it broke, e.g. *"Use ./router, never react-router-dom"* | one short background model call with the request, the change, the error and the fix |
| You **Reject** or **Revert** a change | your reason, made specific | one click on *why* (wrong place, changed too much, style, would break, misunderstood, or type your own; **Skip** learns nothing) |
| You edit the file yourself within 20 minutes of Apply | what you corrected, e.g. *"text colour is #1d1d1f, never #000"* | your diff vs. the model's diff (small corrections only, under 40 changed lines) |

- Reflection calls run **only when nothing else is waiting** for the model. They reply with one specific rule of 25 words or fewer, or `NONE`. Generic advice is thrown away, and near-duplicates bump a counter (`×3`) instead of piling up.
- Each lesson the model learns shows up in the chat (📚 Learned: …, **edit**). Expand **Sent N files** on any request to see which lessons were sent with it.
- **Learned tab:** a scorecard for the model (right first time %, applied, rejected/reverted, seconds per answer, format slips) plus tuning tips, e.g. *"often asks for more files → raise Context Tokens"*. Every lesson can be edited, switched off (**use**), deleted or promoted with **→ rules**, which moves it into `localpilot-skill.md` so the whole team gets it. You can also type your own lesson.
- Storage: project lessons live in `.localpilot/lessons.json`. Model habits and stats live in VS Code's global storage under `models/<model>.json`, because they belong to the model, not the repo.
- Settings: `localPilot.learning` (on/off), `localPilot.askWhy` (the reason prompt), `localPilot.lessonTokens` (default 500).

### Coding rules: `localpilot-skill.md`
Put your **coding style, architecture and guardrails** in `localpilot-skill.md` at the repo root and commit it, so the team shares it. It's attached to **every** request, edits and plans, as part of the system prompt.
- **⋯ → Edit coding rules** creates the file with best-practice defaults (architecture, style, guardrails, plus React, Android/Kotlin and iOS/Swift sections) and opens it. Edits apply to the next request; no reload needed.
- If a repo has no such file, the same built-in best practices are used, so there are always guardrails.
- `<!-- comments -->` are stripped before sending, so notes for humans cost nothing.
- Optional personal rules: `localPilot.globalSkillFile` (e.g. `~/localpilot-skill.md`) is sent before the repo's file.
- The status line shows **📘 rules ~N tok**. Keep the file short (≈60 lines): every token is sent on every request to a slow model. Anything over ~2,300 tokens is cut and flagged ⚠.
- Turn rules off with `localPilot.useSkill: false`.

### Task queue
You can keep sending while the model works. **Send** turns into **Queue**, and each request waits its turn and runs on its own. Tick **one task per line** to queue a list in one go (bullets and `1.` numbering are removed). Each finished task waits in the chat for **Apply / Apply & Run / Reject**. Nothing is applied without you, unless `autoApply` is on.
- Queued cards have **remove**. The bar at the top has **Pause / Resume** and **Clear queue**. **Cancel current** stops only the request that is running.
- The editor context (open file, selection, screen) is captured **when you queue**, so you can keep working in other files.
- If two queued changes touch the same file, the second is re-applied on top of the first when you apply it.
- When a batch finishes you get a notification: *"3 changes are ready to review"*.

### History tab
Every request is saved in `.localpilot/history.json` (git-ignored), with before/after copies of each file, and survives restarts. For each entry you can:
- click a file to see **before ↔ after** (or **now ↔ proposal**) in VS Code's diff view
- **Apply** a proposal you left earlier, **Re-run** a request, **Revert** an applied change, or **Delete** an entry
- **Revert works on any step, not just the last one.** It reverses just that step's lines, so later changes to the same file stay. If a later change rewrote the same lines, it tells you and offers to revert the other files only.

### Git safety net
If the folder is a git repo, every Apply (and every Revert) is also committed to a private branch, **`localpilot/<your-branch>`**. LocalPilot builds those commits with git plumbing and a separate index file. **It never switches your branch, touches your staging area or commits to your branch.**
```bash
git log --stat localpilot/main          # every LocalPilot step
git show <sha>                          # one step's exact diff
git checkout <sha> -- src/Login.tsx     # restore a file from any step
```
The ⋯ menu has *Show git safety-net steps*. If git isn't available, the History tab's revert still works.

### Screen picker
**📱 Screen** above the input lists the app's screens:
- **Android:** Activities, Fragments, `@Composable` *Screen/*Page/*Route functions (with their Navigation routes) and `activity_/fragment_` layouts
- **iOS:** screen-level SwiftUI Views and UIViewControllers
- **React / React Native:** react-router routes, React Navigation screens, Next.js pages, components in `screens/` and `pages/`, plus the nav label that links to them (e.g. "Menu")
- **Flutter:** `*Screen` / `*Page` widgets

Pick one and its file is pinned to your requests until you clear it. You don't even have to pick: *"on the **menu page** add sorting"* or *"the **login screen** button"* auto-selects the matching screen and tags the request *(auto)*. If you have a Swift file open, iOS screens win over Android ones with the same name. You can also use **LocalPilot: Pick Screen** (`⌃⌘P`).

### Making a slow model faster
- Lower `localPilot.contextTokens` (default 6000). 3000–4000 is often enough when you name the screen/class or have the file open.
- Lower `localPilot.maxTokens` to 1024. Edits are short.
- Leave `embeddingModel` empty. Keyword + symbol search is instant and works well on code.
- Be specific: the class or screen name gets the right chunk on the first try.

## 5. CLI fallback (same engine, nothing to install)

VS Code's app binary can act as Node:
```bash
NODE="/Applications/Visual Studio Code.app/Contents/MacOS/Electron"   # check the name with: ls "/Applications/Visual Studio Code.app/Contents/MacOS/"
alias lp='ELECTRON_RUN_AS_NODE=1 "$NODE" ~/localpilot/cli.js'

lp ping  ~/code/myapp
lp ask   ~/code/myapp "make the login button blue" --file app/src/main/java/com/x/LoginScreen.kt
lp chat  ~/code/myapp        # interactive:  :run <cmd>   :fix   :stop   :quit
```
CLI settings go in `<repo>/.localpilot/config.json`:
```json
{ "baseUrl": "http://your-qwen-host:8000/v1", "model": "Qwen2.5-Coder-14B-Instruct",
  "contextTokens": 4000, "runCommand": "npm run dev" }
```

## Files

```
extension.js         VS Code glue: chat panel, diff review, apply/undo, run & fix loop
core/walker.js       finds source files (skips node_modules, Pods, build, .gradle, …)
core/chunker.js      splits by class/function/composable/SwiftUI view; symbol table
core/tokenize.js     camelCase/snake_case aware tokens + UI synonyms (color→tint/background…)
core/indexer.js      BM25 index, incremental, saved in <repo>/.localpilot/ (git-ignored)
core/retriever.js    builds the context pack within a token budget; parses error logs
core/llm.js          OpenAI-compatible + Ollama client, streaming, cancel, Qwen3 <think> strip
core/edits.js        SEARCH/REPLACE parser + tolerant applier + diff
core/agent.js        retrieve → prompt → NEED round → repair round → proposal
core/runner.js       runs your app command, keeps error excerpt for "Fix error"
core/detect.js       suggests run commands (npm, Gradle, Xcode, Flutter)
core/screens.js      screen picker: finds screens/routes, auto-detects "the menu page"
core/history.js      request history + before/after snapshots + revert-any-step
core/gitsafe.js      git safety net on localpilot/<branch> (plumbing, never touches your branch)
core/planner.js      Plan mode: repo overview prompt, tolerant plan parser, per-step instructions
core/skill.js        coding rules (localpilot-skill.md) attached to every request
core/learning.js     self-learning: lessons, model habits, reflection, scorecard
templates/           best-practice localpilot-skill.md template
media/               chat panel UI
cli.js               terminal version
test/                mock Qwen server, sample Android/iOS/React repo, tests
```

## Limits of this prototype
- It finds code by **names and words**, not by looking at your running app's screen. "This button" works best when the file is open or the screen/class is named.
- It has only been tested against a mock server that speaks the same API as vLLM and Ollama, not against your actual Qwen deployment. The first real run may need a settings tweak (model name, path, headers).
- The iOS run command needs your scheme, simulator and bundle ID filled in.
- Very large monorepos (50k+ files): add `localPilot.exclude` globs for generated or vendored code.

## Try it on the sample site
`lion-city-mart` is a small React shop that runs with no npm install. Open its folder in VS Code and press ▶ Run. Its README has a list of requests to try, including queue, revert and fix-error scenarios.

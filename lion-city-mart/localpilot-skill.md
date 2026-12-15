# LocalPilot skill: project rules

<!--
LocalPilot sends this file with EVERY request to your local model, for both edits and plans.
- Lines inside comments like this one are NOT sent. Use them for notes to humans.
- Keep it short: every line costs time on a slow model. Aim for under ~60 lines of rules.
- Edit freely: delete rules that don't fit, and add your team's conventions.
- Commit it, so everyone on the team gets the same rules.
-->

## This project (Lion City Mart)
- React 18 with NO npm packages: use `./router` (Routes, Route, Link, useNavigate, useParams), never react-router-dom or other imports.
- Shared state lives in React context under `src/context/` (see CartContext). One context per concern.
- Colours, radius, spacing and font sizes come from `src/theme.js`. Global CSS classes go in `src/styles.css`.
- Screens go in `src/screens/<Name>Screen.jsx` (default export) and get a `<Route>` in `src/App.jsx`. Reusable UI goes in `src/components/`.
- Prices are SGD with two decimals: `$${price.toFixed(2)}`.

## Architecture
- Follow the existing folder structure. Put new files next to similar ones: screens in the screens folder, shared UI in components, logic in services/hooks/view models.
- Keep screens thin. They show state and forward user actions. Business logic, data fetching and validation go in services, hooks or view models, not in UI code.
- Reuse existing components, theme values and helpers before creating new ones. Never duplicate a component that already exists.
- One responsibility per file and per function. Split anything that grows past ~200 lines.
- Data flows one way: state goes down to children, events come up through callbacks. No hidden global mutable state.

## Coding style
- Match the style of the surrounding code: naming, quotes, semicolons, indentation, import order.
- Use clear, descriptive names. No abbreviations except well-known ones (id, url, ui).
- Small functions with early returns. Avoid deep nesting.
- Comments explain why, not what. Don't leave commented-out code.
- No magic numbers or colours: use theme/constants (colors, spacing, radius, strings).
- User-visible text is short and plain. Keep strings in the existing strings/i18n files if the project has them.

## Guardrails
- Change only what the request needs. Don't reformat, rename or "clean up" unrelated code.
- Never delete or weaken tests, types, validation or error handling to make something compile.
- Never add a new dependency or package without saying so in your reply. Prefer what the project already uses.
- Never hard-code secrets, API keys, passwords, tokens or personal data. Never log them.
- Keep public APIs (exported functions, props, routes) backward compatible unless asked.
- Handle loading, empty and error states for anything async or list-based.
- Every tappable element gives visible feedback (pressed or disabled state, loader while busy).
- Accessibility: labels for icons and buttons, sufficient contrast, tap targets at least 44 pt.
- If the request is unclear or would break something, ask with NEED: or explain in one sentence instead of guessing.

## React / web
- Function components and hooks only. Lift shared state to context or a store; keep local UI state local.
- Keys on list items must be stable ids, never array indexes for dynamic lists.
- Side effects only in useEffect, with correct dependencies and cleanup.
- Style with the project's approach (theme.js, CSS classes or styled components). Don't mix new approaches in.

## Android (Kotlin)
- Jetpack Compose with state hoisting. Logic in ViewModel; UI collects StateFlow.
- Colours, dimensions and strings come from the theme and resources, not literals in composables.
- Coroutines in viewModelScope. No blocking calls on the main thread.

## iOS (Swift)
- SwiftUI views stay small. Logic lives in an ObservableObject view model. Use @MainActor for UI state.
- Use async/await. Never block the main thread. Avoid force unwraps (!) outside tests.
- Colours and fonts come from the asset catalogue or theme, not inline literals.

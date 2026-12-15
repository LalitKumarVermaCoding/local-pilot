# Lion City Mart: sample React site for testing LocalPilot

This is a small React shop with 8 screens. It runs with **no npm install and no internet**: React 18 and Babel are in `vendor/`, and `serve.js` is a dev server with no dependencies.

## Run it
```bash
./run.sh            # uses node if you have it, otherwise the Node built into VS Code
# open http://127.0.0.1:5173
./run.sh --check    # compile every file once (a quick "build"); exits 1 on errors
```
- **Live reload:** save a file and the browser refreshes.
- **Compile errors** print as `src/screens/X.jsx:15:7 error: …` and also show as a red overlay in the page.
- **Browser runtime errors** (crashes, `console.error`) are sent back to the terminal with `src/...jsx:line`, so LocalPilot's **Fix error** sees them too.

`.vscode/settings.json` already sets `localPilot.runCommand` to `./run.sh`.

## Screens (what the Screen picker should list)
| Route | Screen | Nav label |
|---|---|---|
| `/` | HomeScreen | |
| `/products` | ProductsScreen | "Menu" |
| `/products/:id` | ProductDetailScreen | |
| `/cart` | CartScreen | |
| `/login` | LoginScreen | "Log in" |
| `/profile` | ProfileScreen | |
| `/settings` | SettingsScreen | ⚙ |
| `*` | NotFoundScreen | |

## Coding rules
`localpilot-skill.md` holds the project rules (no npm packages, our tiny router, theme.js, where screens go) plus general best practices. LocalPilot sends it with every request. Edit it to see the model follow different rules.

## Things to try with LocalPilot
**Plan mode** (🗺 Plan, under the chat). Try *"add a favourites feature: heart button on each dish, a favourites page and a link in the header"*. Edit the steps, tick *Build check* (`./run.sh --check`, already set in `.vscode/settings.json`), then **Build it**.

**Simple, one file**
- "make the login button blue" (LoginScreen has a hard-coded `#333333`)
- "on the menu page, add a sort by price dropdown" (should auto-pick ProductsScreen through the "Menu" label)
- "change the primary theme colour to green" (`theme.js`)

**Several files**
- "show the cart count badge in green instead of red" (Header + styles.css)
- "add a Favourites screen at /favourites with a heart button on each product card"

**Queue test:** tick *one task per line* and send:
```
make the hero title bigger
add a footer link to settings
show 'Free delivery over $30' under the cart total
```

**Fix-error loop**
- "rename useCart to useShoppingCart in CartContext only". This breaks the other files on purpose. Run, then press **Fix error**.
- Or break something by hand (`products.filtr`), open `/products`, and press **Fix error**.

**Revert any step:** apply 3 changes, then in the **History** tab revert the first one. The later changes stay.

The product cards don't line up in height on the home page, which makes a good "make the product cards the same height" request.

## Files
```
index.html        import map → vendor/react*.mjs
serve.js          zero-dependency dev server (JSX compile, live reload, error relay)
run.sh            finds node or VS Code's built-in Node
src/App.jsx       routes
src/router.jsx    tiny router with the react-router API (Routes/Route/Link/useNavigate/useParams)
src/screens/      one file per screen
src/components/   Header, Footer, Button, ProductCard
src/context/      CartContext (cart + logged-in user)
src/theme.js      colours, radius, spacing
src/styles.css    global styles
vendor/           React 18.3.1 (MIT) and @babel/standalone (MIT), prebuilt
```
If your company npm registry works, you can move to Vite later. The `src/` code is standard React.

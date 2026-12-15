import asyncio, time, json, os, shutil, urllib.request
from playwright.async_api import async_playwright
FR='frames'; shutil.rmtree(FR, ignore_errors=True); os.makedirs(FR)
log=[]; rec={'on':True}
def openfile(f,line=1): urllib.request.urlopen(f'http://127.0.0.1:7000/open?file={f}&line={line}')

async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(); pg=await b.new_page(viewport={"width":1920,"height":1080})
        pg.on('pageerror',lambda e: print('ERR',e))
        await pg.goto('http://127.0.0.1:7000/stage'); await pg.wait_for_timeout(1200)
        P=pg.frame_locator('#panel')
        async def cap(t,s=''): await pg.evaluate("([t,s])=>caption(t,s)",[t,s])
        async def step(t): await pg.evaluate("t=>step(t)",t)
        async def card(h): await pg.evaluate("h=>card(h)",h)
        async def app(u): await pg.evaluate("u=>app(u)",u)
        async def wait(ms): await pg.wait_for_timeout(ms)
        async def point(loc):
            await loc.scroll_into_view_if_needed()
            bb=await loc.bounding_box()
            await pg.evaluate("([x,y])=>cursor(x,y)",[bb['x']+bb['width']/2, bb['y']+bb['height']/2]); await wait(650)
        async def tap(loc):
            await point(loc); await pg.evaluate("click()"); await loc.click(); await wait(250)
        async def typ(loc,text,delay=38):
            await tap(loc); await loc.press_sequentially(text,delay=delay)

        async def capture():
            n=0
            while rec['on']:
                t=time.monotonic()
                await pg.screenshot(path=f'{FR}/{n:05d}.jpg',type='jpeg',quality=92)
                log.append((n,t)); n+=1
        # ---------- title
        await card("<h1>LocalPilot</h1><h2>Chat-to-code in VS Code, powered by your <b>local</b> Qwen</h2><ul><li>🔒 No cloud AI APIs · no npm install</li><li>🔎 Finds the right code in your repo by itself</li><li>✅ You review and approve every change</li></ul>")
        capt=asyncio.create_task(capture())
        await wait(4200); await card('')
        openfile('src/App.jsx',10)
        await wait(600)
        await cap('Your repo is indexed on your machine','LocalPilot panel · editor · your running app')
        await wait(2600)
        await cap('▶ Run starts your app','Here: a small React shop. Same button runs Gradle, Xcode or Flutter builds')
        await tap(P.locator('#btnRun')); await wait(1800); await app('http://127.0.0.1:5173/'); await wait(2600)

        # ---------- 1. screen picker + ask + diff + apply
        await step('1 · Ask for a change')
        await app('http://127.0.0.1:5173/login'); await wait(900)
        await cap('Pick the screen you are talking about','Activities, Composables, SwiftUI views, React routes are found automatically')
        await tap(P.locator('#screenChip')); await wait(900)
        await typ(P.locator('#screenFilter'),'login',90); await wait(700)
        await tap(P.locator('.srow').first); await wait(500)
        openfile('src/screens/LoginScreen.jsx',38)
        await cap('Then just say what you want')
        await typ(P.locator('#input'),'make the login button blue',55); await wait(400)
        await tap(P.locator('#btnSend'))
        await cap('It sends only the relevant code to your local Qwen…','…and streams the answer (model time sped up for this demo)')
        await P.locator('.card .btns button.primary').wait_for(timeout=30000); await wait(900)
        await cap('Review the exact change before anything is written')
        await tap(P.locator('.card .file .name').last); await wait(2600)
        await cap('Apply → file saved, committed to git, app reloads','Commits go to a private branch localpilot/main — your branch is untouched')
        await tap(P.locator('.card .btns button.primary').last); await wait(3800)

        # ---------- 2. queue
        await step('2 · Queue several changes')
        await app('http://127.0.0.1:5173/'); await wait(700)
        await tap(P.locator('#screenClear'))
        await cap('Slow model? Queue several changes and go for a coffee','Tick “one task per line” — each line becomes its own task')
        await tap(P.locator('#batch'))
        inp=P.locator('#input'); await tap(inp)
        for i,line in enumerate(['make the hero title bigger','change the primary colour to green',"add 'Free delivery over $30' under the hero subtitle"]):
            if i: await inp.press('Shift+Enter')
            await inp.press_sequentially(line,delay=28)
        await wait(400); await tap(P.locator('#btnSend')); await wait(1200)
        await cap('They run one by one, in the background','Each one waits for your review — nothing is applied on its own')
        await P.locator('.turn').nth(3).locator('.card .btns button.primary').wait_for(timeout=60000); await wait(800)
        await cap('Approve each one — the app updates live')
        for k in (1,2,3):
            await tap(P.locator('.turn').nth(k).locator('.card .btns button.primary')); await wait(2200)
        await wait(1200)

        # ---------- 3. history + revert a middle step
        await step('3 · Undo any step')
        await cap('History: every request, its diff and its git commit')
        await tap(P.locator('#tabHistory')); await wait(2200)
        await cap('Changed your mind about the green? Revert just that step','The bigger title and the delivery line stay')
        green=P.locator('.hitem', has_text='primary colour to green')
        await point(green.locator('button', has_text='Revert')); await wait(500)
        await pg.evaluate("click()"); await green.locator('button', has_text='Revert').click(); await wait(3800)

        # ---------- 4. run & fix loop
        await step('4 · Run → error → fix')
        await tap(P.locator('#tabChat'))
        await app('http://127.0.0.1:5173/products'); await wait(900)
        await cap('No need to name files: “menu page” finds the right screen')
        await typ(P.locator('#input'),'show the dish count on the menu page',45)
        await tap(P.locator('#btnSend'))
        await P.locator('.turn').nth(4).locator('.card .btns button.primary').wait_for(timeout=30000); await wait(700)
        await tap(P.locator('.turn').nth(4).locator('.card .btns button.primary')); await wait(2600)
        await cap('Oops — the model made a typo and the page crashed','The browser error lands in the run log with file and line')
        await wait(2800)
        await cap('Fix error sends that error + the failing code back to Qwen')
        await tap(P.locator('#btnFix'))
        await P.locator('.turn').nth(5).locator('.card .btns button.primary').wait_for(timeout=30000); await wait(800)
        await tap(P.locator('.turn').nth(5).locator('.card .btns button.primary')); await wait(1200)
        await cap('Fixed — “6 dishes”, page works again'); await wait(3200)
        await cap(''); await step('')

        # ---------- end card
        await card("<h1>LocalPilot</h1><h2>prototype v0.2</h2><ul><li>Local code search (RAG) · reviewable diffs · Apply &amp; Run</li><li>Task queue · History · revert any step</li><li>Git safety net on <code>localpilot/&lt;branch&gt;</code></li><li>Screen picker · Fix-error loop</li></ul><div class=foot>Model replies in this demo come from a scripted mock Qwen server. Everything else is the real extension code editing a real repo.</div>")
        await wait(5500)
        rec['on']=False; await capt
        json.dump(log,open('frames.json','w'))
        await b.close()
asyncio.run(main())

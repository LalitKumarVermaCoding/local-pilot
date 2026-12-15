import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(); pg=await b.new_page(viewport={"width":1920,"height":1080})
        pg.on('pageerror',lambda e: print('ERR',e))
        await pg.goto('http://127.0.0.1:7000/stage'); await pg.wait_for_timeout(1500)
        P=pg.frame_locator('#panel')
        await P.locator('#modePlan').click()
        await P.locator('#input').fill('add a favourites feature: heart button on each dish, a favourites page, and a link in the header')
        await P.locator('#btnSend').click()
        await P.locator('.plancard').wait_for(timeout=30000); await pg.wait_for_timeout(600)
        await pg.screenshot(path='plan1.jpg',type='jpeg',quality=90)
        await b.close()
asyncio.run(main())

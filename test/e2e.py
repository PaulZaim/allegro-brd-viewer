# SPDX-License-Identifier: GPL-3.0-or-later
"""End-to-end check of the built site in headless Chrome/Chromium.

    pip install playwright && playwright install chromium   # once
    make site
    python3 test/e2e.py path/to/board.brd [--shots DIR] [--chrome /path/to/chrome]

Serves dist/ on 127.0.0.1, opens the board through the file picker, checks
the parsed stats, that no request left 127.0.0.1, and that the app reloads
and opens the board again while offline (service worker cache).
Nothing is written except optional screenshots.
"""
import argparse, json, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument('brd')
ap.add_argument('--dist', default=os.path.join(os.path.dirname(__file__), '..', 'dist'))
ap.add_argument('--shots')
ap.add_argument('--chrome')
ap.add_argument('--port', type=int, default=8123)
a = ap.parse_args()

origin = f'http://127.0.0.1:{a.port}/'
srv = subprocess.Popen([sys.executable, '-m', 'http.server', str(a.port), '--bind', '127.0.0.1'],
                       cwd=a.dist, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
reqs, problems, fails = [], [], 0

def check(ok, msg):
    global fails
    print(('ok   ' if ok else 'FAIL ') + msg)
    fails += not ok

def shot(pg, name):
    if a.shots:
        os.makedirs(a.shots, exist_ok=True)
        pg.screenshot(path=os.path.join(a.shots, name + '.png'))

try:
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=a.chrome) if a.chrome else p.chromium.launch()
        ctx = b.new_context(viewport={'width': 1400, 'height': 900})
        ctx.on('request', lambda r: reqs.append(r.url))
        pg = ctx.new_page()
        pg.on('console', lambda m: problems.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
        pg.on('pageerror', lambda e: problems.append(f'pageerror: {e}'))

        pg.goto(origin)
        shot(pg, '0-landing')
        t = time.time()
        pg.set_input_files('#file', a.brd)
        pg.wait_for_selector('body.loaded', timeout=180000)
        print(f'opened in {time.time() - t:.2f} s')
        pg.wait_for_timeout(300)
        shot(pg, '1-board')

        stats = pg.evaluate('__bv.board.stats')
        print('stats', json.dumps(stats))
        check(stats['parts'] > 0 and stats['pins'] > 0 and stats['nets'] > 1, 'board has parts, pins and nets')

        # Search and select the first part, then its first net.
        ref = pg.evaluate('__bv.board.parts[0].r')
        pg.fill('#q', ref); pg.wait_for_timeout(150); pg.keyboard.press('Enter'); pg.wait_for_timeout(300)
        check(ref in pg.inner_text('#info'), f'search selects part {ref}')
        shot(pg, '2-part')
        pg.click('#info a[data-net]'); pg.wait_for_timeout(300)
        check(pg.locator('#noteText').count() == 1, 'clicking a net in the pin table shows the net')
        shot(pg, '3-net')
        pg.keyboard.press('Escape')
        before = pg.get_attribute('#sBot', 'aria-pressed')
        pg.keyboard.press('b'); pg.wait_for_timeout(300)
        check(pg.get_attribute('#sBot', 'aria-pressed') != before, 'B flips the board side')
        shot(pg, '4-bottom')

        pg.wait_for_timeout(800)
        check(pg.evaluate('!!navigator.serviceWorker.controller'), 'service worker controls the page')
        ctx.set_offline(True)
        srv.terminate(); srv.wait()
        pg.reload(); pg.wait_for_timeout(500)
        pg.set_input_files('#file', a.brd)
        pg.wait_for_selector('body.loaded', timeout=180000)
        check(pg.evaluate('__bv.board.stats.parts') == stats['parts'], 'reloads and parses again while offline')
        b.close()
finally:
    srv.poll() is None and srv.terminate()

# Only requests made by the page and its workers are recorded (not the
# browser's own background traffic).
external = [u for u in reqs if not u.startswith(origin)]
check(not external, f'no requests outside {origin} ({len(reqs)} requests)' + (f': {external}' if external else ''))
check(not problems, 'no console errors' + (f': {problems}' if problems else ''))
sys.exit(1 if fails else 0)

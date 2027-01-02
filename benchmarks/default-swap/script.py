# The Python twin of script.mjs. Usage: python script.py <stock|compat> <url> <iterations>
import json, os, sys, time
started = time.perf_counter()
arm, url, iterations = sys.argv[1], sys.argv[2], int(sys.argv[3])
if arm == "stock":
    from playwright.sync_api import sync_playwright
else:
    from bloodwright.sync_api import sync_playwright
imported = time.perf_counter()
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ["BENCH_EXECUTABLE"])
    page = browser.new_context().new_page()
    launched = time.perf_counter()
    for i in range(iterations):
        page.goto(url)
        page.get_by_label("New task").fill(f"Task {i}")
        page.get_by_role("button", name="Add task").click()
        assert page.locator("#summary").text_content() == "3 tasks"
        assert page.evaluate("() => document.querySelectorAll('li').length") == 3
        page.get_by_role("listitem").filter(has_text=f"Task {i}").wait_for()
    worked = time.perf_counter()
    browser.close()
closed = time.perf_counter()
ms = lambda a, b: round((b - a) * 1000, 1)
print(json.dumps({"importMs": ms(started, imported), "launchMs": ms(imported, launched), "workMs": ms(launched, worked), "closeMs": ms(worked, closed)}))

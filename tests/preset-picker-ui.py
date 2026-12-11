"""Browser regression: draft edits must not reload or flash the mode picker.

Run against an already authenticated DSH verification URL:
    DSH_TEST_URL='http://127.0.0.1:PORT/?token=...' python3 tests/preset-picker-ui.py

Creates no model turn; clears its unsent test draft before exit.
"""
import json
import os
import re
from playwright.sync_api import sync_playwright, expect

report = {"errors": [], "checks": []}
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=["--disable-dev-shm-usage"])
    page = browser.new_page(viewport={"width": 1440, "height": 960})
    page.on("pageerror", lambda error: report["errors"].append(str(error)))
    calls = []
    page.on("request", lambda request: calls.append(request.url.split("?")[0])
            if "/api/agentPresets/" in request.url else None)
    editor = None
    try:
        page.goto(os.environ["DSH_TEST_URL"], wait_until="load", timeout=60000)
        page.locator("button").filter(has_text=re.compile(r"^(新会话|New Session)$")).first.click(timeout=30000)
        mode = page.get_by_role("button", name=re.compile(r"^(模式|Mode)$"), exact=True)
        expect(mode).to_be_enabled(timeout=20000)
        editor = page.locator('[contenteditable="true"]:visible').first
        page.evaluate("""() => {
            const group = document.querySelector('.apx-preset-picker');
            const button = group.querySelector('button');
            window.__modeRegression = {group, button, removed: 0, disabled: 0, loading: 0};
            window.__modeObserver = new MutationObserver(records => {
                const test = window.__modeRegression;
                for (const record of records) {
                    if (record.target === button && record.type === 'attributes' && record.attributeName === 'disabled') test.disabled++;
                    if (record.type === 'childList') for (const node of record.removedNodes) {
                        if (node === group || node === button || node.contains?.(button)) test.removed++;
                    }
                }
                if (group.querySelector('[role="status"]')) test.loading++;
            });
            window.__modeObserver.observe(document.body, {subtree:true, childList:true, characterData:true,
                attributes:true, attributeFilter:['disabled']});
        }""")
        calls.clear()
        editor.click()
        editor.type("typing a new message", delay=100)
        for _ in range(8):
            editor.press("Backspace")
        editor.press("End")
        page.keyboard.insert_text("中文输入")
        page.wait_for_timeout(400)
        expect(editor).to_contain_text("中文输入")
        state = page.evaluate("""() => {
            const test=window.__modeRegression;
            return {sameButton:document.querySelector('.apx-preset-picker button')===test.button,
                sameGroup:document.querySelector('.apx-preset-picker')===test.group,
                removed:test.removed, disabled:test.disabled, loading:test.loading};
        }""")
        assert state == {"sameButton": True, "sameGroup": True, "removed": 0, "disabled": 0, "loading": 0}, state
        assert not any(url.endswith("/list") for url in calls), calls
        report["checks"].append({"draftEdits": state, "listRequestsDuringEdits": 0})
        page.evaluate("window.__modeObserver.disconnect()")
        # Explicit mode selection must keep working, with its intentional busy state.
        mode.click()
        menu = page.get_by_role("listbox", name=re.compile(r"^(模式|Mode)$"), exact=True)
        options = menu.get_by_role("option")
        expect(options.first).to_be_visible()
        selected = menu.locator('[role="option"][aria-selected="true"]')
        selected.click() if selected.count() else options.first.click()
        expect(mode).to_be_enabled(timeout=15000)
        assert any(url.endswith("/select") for url in calls), calls
        assert not any(url.endswith("/list") for url in calls), calls
        report["checks"].append("mode selection still works without reloading the roster")
        assert not report["errors"], report["errors"]
        report["passed"] = True
    except Exception as error:
        report["passed"] = False
        report["failure"] = str(error)
    finally:
        if editor is not None:
            editor.fill("")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        browser.close()
    if not report.get("passed"):
        raise SystemExit(1)

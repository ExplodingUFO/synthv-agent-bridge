"""One JSON request per process. Optional Linux system package: python3-pyatspi.

Only use the target's exposed File menu. No keyboard fallback. A chooser
button cannot bind a supplied path, so open/saveAs are never advertised.
Switching requires an explicit modified:false frame attribute. Hosts that
omit this optional evidence cannot switch projects through this driver.
Unknown window layouts, translations and title transitions fail closed.
"""

import json
import sys
import time


PRODUCT = "Synthesizer V Studio 2 Pro"
UNTITLED = {"Untitled", "Untitled - " + PRODUCT, PRODUCT + " - Untitled"}
UNAVAILABLE = "PROJECT_DRIVER_UNAVAILABLE"
MISMATCH = "PROJECT_TARGET_MISMATCH"
PENDING = "PROJECT_DIALOG_PENDING"
FAILED = "PROJECT_ACTION_FAILED"
INVALID = "INVALID_ARGUMENT"
LABELS = {
    "new": ("New Project", "New"),
    "save": ("Save Project", "Save"),
    "close": ("Close Project",),  # Never close a window or quit the application.
}


class Rejected(Exception):
    pass


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise Rejected(INVALID)
    return result


def request():
    try:
        data = json.loads(sys.stdin.buffer.read().decode("utf-8"), object_pairs_hook=unique_keys)
    except (ValueError, RecursionError):
        raise Rejected(INVALID)
    if type(data) is not dict or data.keys() - {"operation", "pid", "expectedTitle", "filePath"}:
        raise Rejected(INVALID)
    op = data.get("operation")
    if op not in ("inspect", "open", "saveAs", *LABELS):
        raise Rejected(INVALID)
    if op != "inspect" or "pid" in data:
        pid = data.get("pid")
        if type(pid) is not int or not 0 < pid <= 2147483647:
            raise Rejected(INVALID)
    for key in ("expectedTitle", "filePath"):
        if key in data and (not isinstance(data[key], str) or not data[key].strip()
                            or "\0" in data[key]):
            raise Rejected(INVALID)
    if op != "inspect" and "expectedTitle" not in data:
        raise Rejected(INVALID)
    if op in ("open", "saveAs"):
        # File existence is checked by the caller. Never touch a project here.
        if not data.get("filePath", "").startswith("/") or data["filePath"].startswith("//"):
            raise Rejected(INVALID)
    elif "filePath" in data:
        raise Rejected(INVALID)
    return data


def children(node):
    count = node.childCount
    if not 0 <= count <= 256:
        raise Rejected(UNAVAILABLE)
    return [node.getChildAtIndex(i) for i in range(count)]


def refresh(node):
    # A short-lived synchronous client may not have processed change events.
    clear = getattr(node, "clear_cache", None)
    if clear is not None:
        clear()


def target(api, pid):
    apps = []
    desktop = api.Registry.getDesktop(0)
    refresh(desktop)
    for app in children(desktop):
        if pid is not None and app.get_process_id() != pid:
            continue
        if app.name == PRODUCT:
            apps.append(app)
    if len(apps) != 1:
        raise Rejected(MISMATCH if apps or pid is not None else UNAVAILABLE)
    app = apps[0]
    refresh(app)
    actual = app.get_process_id()
    if (app.name != PRODUCT or type(actual) is not int or actual <= 0
            or (pid is not None and actual != pid)):
        raise Rejected(MISMATCH)

    frames = []
    modal = False
    dialogs = (api.ROLE_DIALOG, api.ROLE_ALERT, api.ROLE_FILE_CHOOSER)
    for window in children(app):
        refresh(window)
        if window.get_process_id() != actual:
            raise Rejected(MISMATCH)
        role = window.getRole()
        if role == api.ROLE_FRAME:
            frames.append(window)
            modal = modal or window.getState().contains(api.STATE_MODAL)
        elif role in dialogs or window.getState().contains(api.STATE_MODAL):
            modal = True
        else:
            raise Rejected(MISMATCH)
    if len(frames) != 1:
        raise Rejected(PENDING if modal else MISMATCH)
    frame = frames[0]
    # Some toolkits attach the chooser to its parent frame.
    modal = modal or any(child.getRole() in dialogs or child.getState().contains(api.STATE_MODAL)
                         for child in children(frame))
    title = frame.name
    if not isinstance(title, str) or not title.strip():
        raise Rejected(MISMATCH)
    return frame, actual, title, modal


def transitions(frame, title):
    """Return the dirty observation and permitted operation postconditions."""
    # Only advertise operations for which the title can provide evidence.
    if "*" in title:
        if title.count("*") != 1:
            return None, {}
        before, after = title.split("*")
        if not before or before == PRODUCT + " - ":
            clean = before + after.lstrip()
        elif not after or after == " - " + PRODUCT:
            clean = before.rstrip() + after
        else:
            return None, {}
        return (True, {"save": {clean}}) if clean.strip() else (None, {})

    # A missing asterisk alone cannot establish that switching is safe.
    try:
        flags = [attr for attr in frame.getAttributes() if attr.startswith("modified:")]
    except (AttributeError, NotImplementedError, TypeError):
        flags = []
    if flags != ["modified:false"]:
        return (True if flags == ["modified:true"] else None), {}
    result = {}
    if title not in UNTITLED:
        result["new"] = UNTITLED
    if title != PRODUCT:
        result["close"] = {PRODUCT}
    return False, result


def menu_actions(api, frame, pid, allowed):
    bars = [c for c in children(frame) if c.getRole() == api.ROLE_MENU_BAR]
    if len(bars) != 1 or bars[0].get_process_id() != pid:
        return {}
    menus = [c for c in children(bars[0]) if c.getRole() == api.ROLE_MENU and c.name == "File"]
    if len(menus) != 1 or menus[0].get_process_id() != pid:
        return {}
    items = [c for c in children(menus[0]) if c.getRole() == api.ROLE_MENU_ITEM]
    actions = {}
    for op in allowed:
        matches = [item for item in items if item.name in LABELS[op]]
        if len(matches) != 1:
            continue
        item = matches[0]
        state = item.getState()
        if (item.get_process_id() != pid or not state.contains(api.STATE_ENABLED)
                or not state.contains(api.STATE_SENSITIVE)):
            continue
        try:
            action = item.queryAction()
        except NotImplementedError:
            continue
        if action.nActions == 1 and action.getName(0) in ("click", "activate", "press"):
            actions[op] = (item, action)
    return actions


def snapshot(api, frame, pid, title, modal, triggered):
    dirty, allowed = transitions(frame, title)
    actions = {} if modal else menu_actions(api, frame, pid, allowed)
    return dict(ok=True, triggered=triggered, pid=pid, title=title, modal=modal,
                dirty=dirty,
                capabilities=["inspect", *actions])


def run():
    triggered = False
    try:
        data = request()
        if sys.platform != "linux":
            raise Rejected(UNAVAILABLE)
        import pyatspi as api

        op = data["operation"]
        frame, pid, title, modal = target(api, data.get("pid"))
        if data.get("expectedTitle", title) != title:
            raise Rejected(MISMATCH)
        if op == "inspect":
            return snapshot(api, frame, pid, title, modal, False)
        if modal:
            raise Rejected(PENDING)
        _, allowed = transitions(frame, title)
        if op not in allowed:
            raise Rejected(UNAVAILABLE)
        actions = menu_actions(api, frame, pid, [op])
        if op not in actions:
            raise Rejected(UNAVAILABLE)

        # Recheck after probing the menu. Never retry an attempted action.
        current, _, current_title, blocked = target(api, pid)
        if current != frame or current_title != title:
            raise Rejected(MISMATCH)
        if blocked:
            raise Rejected(PENDING)
        ready = menu_actions(api, current, pid, [op])
        refresh(current)
        if op not in ready or ready[op][0] != actions[op][0] or current.name != title:
            raise Rejected(MISMATCH)
        _, rechecked = transitions(current, title)
        if op not in rechecked:
            raise Rejected(UNAVAILABLE)
        action = ready[op][1]
        # Even a negative acknowledgement cannot rule out side effects.
        triggered = True
        if not action.doAction(0):
            raise Rejected(FAILED)

        expected = allowed[op]
        candidate = None
        for attempt in range(11):
            if attempt:
                time.sleep(0.05)
            current, _, observed, blocked = target(api, pid)
            if blocked:
                raise Rejected(PENDING)
            if current != frame:
                raise Rejected(MISMATCH)
            # A transient title may precede a confirmation dialog.
            if observed == candidate:
                state = snapshot(api, current, pid, observed, False, True)
                if op == "close" and state["dirty"] is not False:
                    raise Rejected(FAILED)
                return state
            if observed in expected:
                candidate = observed
            elif observed != title or candidate is not None:
                break
        raise Rejected(FAILED)
    except Rejected as error:
        code = error.args[0]
    except Exception:
        code = FAILED if triggered else UNAVAILABLE
    return dict(ok=False, code=code, triggered=triggered)


if __name__ == "__main__":
    print(json.dumps(run(), ensure_ascii=True, allow_nan=False))

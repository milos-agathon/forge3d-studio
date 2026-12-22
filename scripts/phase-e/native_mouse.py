"""P03 native Win32 control. Read only pixels inside this test's viewport.

No tracing, viewport hooks, devtools input, clipboard or desktop screenshots.
The harness checks for an idle desktop before starting. Unexpected pointer
movement, modifiers, occlusion or a focus change abort the drag.
"""
import ctypes
import hashlib
import json
import sys
import time
from pathlib import Path

user = ctypes.windll.user32 if sys.platform == "win32" else None


class LastInput(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint), ("tick", ctypes.c_uint)]


def last_input():
    entry = LastInput(ctypes.sizeof(LastInput), 0)
    if not user.GetLastInputInfo(ctypes.byref(entry)):
        raise OSError("Input state unavailable")
    return {"stamp": entry.tick, "idleMs": (ctypes.windll.kernel32.GetTickCount() - entry.tick) % 2**32}


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def activate(target, expected, owns, window_at, api, con, gui):
    """Focus only an owned, visible Studio window, or leave the desktop alone."""
    def idle():
        require(owns(target) and gui.IsWindowVisible(target) and not gui.IsIconic(target),
                "Lost the owned window")
        require(last_input()["stamp"] == expected, "Other activity before native control")
        require(not any(api.GetAsyncKeyState(key) & 0x8000 for key in (1, 2, 4, 16, 17, 18, 91, 92)),
                "External button or modifier in use")

    idle()
    if gui.GetForegroundWindow() == target:
        return expected, "foreground"
    try:
        gui.SetForegroundWindow(target)
    except gui.error:
        # Windows can refuse a background process without setting a last error.
        pass
    time.sleep(.1)
    idle()
    if gui.GetForegroundWindow() == target:
        return expected, "request"
    # Temporarily raise only this window. A native click is allowed exclusively
    # on its non-client caption. Never send a key or click through an overlay.
    flags = con.SWP_NOSIZE | con.SWP_NOMOVE | con.SWP_SHOWWINDOW
    raised = not (gui.GetWindowLong(target, con.GWL_EXSTYLE) & con.WS_EX_TOPMOST)
    if raised:
        gui.SetWindowPos(target, con.HWND_TOPMOST, 0, 0, 0, 0, flags)
    try:
        try:
            gui.SetForegroundWindow(target)
        except gui.error:
            pass
        time.sleep(.3)
        idle()
        if gui.GetForegroundWindow() != target:
            # Restore just the test window if Windows has left it behind other apps.
            gui.ShowWindow(target, con.SW_MINIMIZE)
            time.sleep(.28)
            require(owns(target) and last_input()["stamp"] == expected, "Other activity during restore")
            gui.ShowWindow(target, con.SW_RESTORE)
            time.sleep(.65)
            idle()
        if gui.GetForegroundWindow() == target:
            return expected, "raised"
        ox, oy = gui.ClientToScreen(target, (0, 0))
        point = ox + 220, oy - 14
        require(all(0 <= v < api.GetSystemMetrics(k) for k, v in enumerate(point)),
                "Caption is off screen")

        def caption():
            require(window_at(point) == target and owns(target), "Occluded Studio caption")
            hit = gui.SendMessage(target, con.WM_NCHITTEST, 0, (point[1] << 16) | point[0])
            require(hit == con.HTCAPTION, "No safe title bar")

        caption()
        original = api.GetCursorPos()
        idle()
        api.SetCursorPos(point)
        try:
            caption()
            idle()
            require(api.GetCursorPos() == point, "Pointer moved before activation")
            api.mouse_event(con.MOUSEEVENTF_LEFTDOWN, 0, 0)
            api.mouse_event(con.MOUSEEVENTF_LEFTUP, 0, 0)
            expected = last_input()["stamp"]
        finally:
            if api.GetCursorPos() == point:
                api.SetCursorPos(original)
        time.sleep(.12)
        idle()
        require(gui.GetForegroundWindow() == target, "Owned window did not activate")
        return expected, "caption"
    finally:
        if raised and gui.IsWindow(target) and owns(target):
            gui.SetWindowPos(target, con.HWND_NOTOPMOST, 0, 0, 0, 0, flags | con.SWP_NOACTIVATE)


def drag(pid, region, expected):
    user.SetProcessDPIAware()
    import numpy as np
    import win32api as api
    import win32con as con
    import win32gui as gui
    import win32process as proc
    import win32ui as ui

    def owns(window):
        return proc.GetWindowThreadProcessId(window)[1] == pid

    def window_at(point):
        return gui.GetAncestor(gui.WindowFromPoint(point), 2)

    windows = []

    def collect(window, _):
        if owns(window) and gui.IsWindowVisible(window) and gui.GetClientRect(window)[2] > 600:
            windows.append(window)

    gui.EnumWindows(collect, None)
    require(len(windows) == 1, "Missing or ambiguous Studio window")
    target = windows[0]
    expected, activation = activate(target, expected, owns, window_at, api, con, gui)
    ox, oy = gui.ClientToScreen(target, (0, 0))
    width, height = gui.GetClientRect(target)[2:]
    sx, sy = width / region["width"], height / region["height"]
    require(abs(sx - sy) < .06, "Inconsistent device scaling")
    x, y = round(ox + sx * region["x"]), round(oy + sy * region["y"])
    w, h = 160, 112
    left, top = x - w - 24, y - h // 2
    require(w + 24 < region["w"] * sx / 2 and h < region["h"] * sy * .75,
            "Sample rectangle outside viewport")
    require(left >= 0 and top >= 0 and x + 90 < api.GetSystemMetrics(0)
            and top + h < api.GetSystemMetrics(1), "Off-screen viewport")
    check = [(x, y), (x + 90, y + 24), (left + w // 2, top + h // 2)]
    check.extend((u, v) for u in (left, left + w - 1) for v in (top, top + h - 1))
    original = intended = api.GetCursorPos()

    def verify(*, pressed=False):
        require(owns(target) and gui.GetForegroundWindow() == target, "Lost focus")
        require(api.GetCursorPos() == intended, "External pointer movement")
        require(all(window_at(point) == target for point in check), "Occluded viewport")
        require(not any(api.GetAsyncKeyState(key) & 0x8000 for key in (2, 4, 16, 17, 18, 91, 92)),
                "External button or modifier in use")
        require(bool(api.GetAsyncKeyState(1) & 0x8000) == pressed, "Left button changed")

    verify()
    screen = gui.GetDC(0)
    dc = ui.CreateDCFromHandle(screen)
    copy = dc.CreateCompatibleDC()
    bmp = ui.CreateBitmap()
    bmp.CreateCompatibleBitmap(dc, w, h)
    old = copy.SelectObject(bmp)

    def pixels():
        copy.BitBlt((0, 0), (w, h), dc, (left, top), con.SRCCOPY)
        data = np.frombuffer(bmp.GetBitmapBits(True), dtype=np.uint8).reshape((h, w, 4))
        return data[::2, ::2, :3].astype(np.int16)

    def change(a, b):
        return round(float((np.max(np.abs(a - b), axis=2) > 4).mean()), 6)

    def digest(array):
        return hashlib.sha256(array.tobytes()).hexdigest()

    clock = time.perf_counter
    down = False
    try:
        # Wait for nonblank terrain and require it to stay still before pressing.
        end = clock() + 45
        while clock() < end:
            verify()
            frame = pixels()
            if np.max(frame.std(axis=(0, 1))) > 4 and len(np.unique(frame[::4, ::4, 1])) > 10:
                time.sleep(.5)
                verify()
                if change(frame, pixels()) < .005:
                    break
            time.sleep(.04)
        else:
            raise TimeoutError("Terrain did not settle")
        require(last_input()["stamp"] == expected, "Desktop became active")
        intended = (x, y)
        api.SetCursorPos(intended)
        time.sleep(.2)
        verify()
        base = pixels()
        require(change(base, frame) < .02, "Scene changed before native press")
        started = clock()
        api.mouse_event(con.MOUSEEVENTF_LEFTDOWN, 0, 0)
        down = True
        first = None
        step, samples = 0, []
        while clock() - started < 30:
            verify(pressed=down)
            elapsed = clock() - started
            if down and step == 12 and elapsed > .3:
                api.mouse_event(con.MOUSEEVENTF_LEFTUP, 0, 0)
                down = False
            if down and step < 12 and elapsed >= step * .015:
                step += 1
                intended = (x + step * 7, y + step * 2)
                api.SetCursorPos(intended)
            begin = clock()
            after = pixels()
            finish = clock()
            fraction = change(after, base)
            samples.append([round(1000 * (begin - started), 3), round(1000 * (finish - started), 3), fraction])
            if fraction > .02 and first is None:
                first = finish
            if first and not down and finish - first > .38:
                break
            time.sleep(.002)
        result = dict(activation=activation, moves=step, samples=samples,
                      firstMs=(first - started) * 1000 if first else None,
                      finalChange=fraction, initialSha256=digest(base), finalSha256=digest(after),
                      region=[left, top, w, h], pid=pid, durationMs=(finish - started) * 1000)
    finally:
        if down:
            api.mouse_event(con.MOUSEEVENTF_LEFTUP, 0, 0)
        if api.GetCursorPos() == intended and gui.GetForegroundWindow() == target:
            api.SetCursorPos(original)
        copy.SelectObject(old)
        gui.DeleteObject(bmp.GetHandle())
        copy.DeleteDC()
        dc.DeleteDC()
        gui.ReleaseDC(0, screen)
    return {**result, "lastInput": last_input()}


if __name__ == "__main__":
    if sys.argv[1:] == ["--idle"]:
        print(json.dumps(last_input()))
    else:
        pid, path, stamp = sys.argv[1:]
        record = drag(int(pid), json.load(sys.stdin), int(stamp))
        Path(path).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({k: v for k, v in record.items() if k != "samples"}))

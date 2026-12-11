import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyStarterUninstall } from "./package-windows-nsis.mjs";

const root = new URL("../", import.meta.url);
const hooks = readFileSync(new URL("src-tauri/windows/hooks.nsh", root), "utf8");
const resources = Object.values(JSON.parse(readFileSync(new URL("src-tauri/tauri.offline.conf.json", root), "utf8")).bundle.resources);
const script = '!include "StrFunc.nsh"\n!include "D:\\studio\\src-tauri\\windows\\hooks.nsh"\n';

test("the uninstall hook lists exactly the Offline starter files", () => {
  assert.equal(resources.length, 8);
  verifyStarterUninstall(script, hooks, resources);
});

test("both Windows configs register the hook", () => {
  for (const name of ["tauri.windows.conf.json", "tauri.offline.conf.json"]) {
    const config = JSON.parse(readFileSync(new URL("src-tauri/" + name, root), "utf8"));
    assert.equal(config.bundle.windows.nsis.installerHooks, "windows/hooks.nsh", name);
  }
});

test("a drifted or unsafe hook is refused", () => {
  const first = resources[0].replaceAll("/", "\\");
  const cases = [
    ['!include "StrFunc.nsh"\n', hooks, resources, /include the starter uninstall hook/],
    [script, hooks, [...resources, "assets/tif/extra.tif"], /exactly the Offline starter files/],
    [script, hooks.replace(`    Delete "$INSTDIR\\${first}"\n`, ""), resources, /exactly the Offline starter files/],
    [script, hooks.replace("${If} $UpdateMode <> 1", "${If} 1 = 1"), resources, /skip updates/],
    [script, hooks.replace('RMDir "$INSTDIR\\assets"\n', 'RMDir /r "$INSTDIR\\assets"\n'), resources, /only empty folders/],
    [script, hooks.replace('    RMDir "$INSTDIR\\assets"\n', ""), resources, /every starter folder/],
    [script, hooks.replace('    RMDir "$INSTDIR"\n', ""), resources, /installation folder/],
  ];
  for (const [text, hook, list, message] of cases) {
    assert.throws(() => verifyStarterUninstall(text, hook, list), message);
  }
});

import assert from "node:assert/strict";

export function guardWebView2Install(script) {
  const normal = script.replaceAll("\r\n", "\n");
  const sections = [...normal.matchAll(/^Section WebView2\n([\s\S]*?)^SectionEnd$/gm)];
  assert.equal(sections.length, 1, "Expected one generated WebView2 section");
  const [section, body] = sections[0];
  const missingVersion = '  ${If} $4 == ""\n';
  assert.equal(body.split(missingVersion).length, 3, "Expected the machine and user WebView2 checks");

  const onFailure = 'Abort "$(webview2AbortError)"';
  assert.equal(body.split(onFailure).length, 3, "Expected the WebView2 download and installation failure handlers");
  const failures = [
    'MessageBox MB_ICONSTOP|MB_OK "$(webview2AbortError)" /SD IDOK',
    "SetErrorLevel 1",
    "Quit",
  ];
  const guarded = body.replaceAll(missingVersion, () => `${missingVersion}  \${OrIf} $4 == "0.0.0.0"\n`)
    .replaceAll(/^( +)Abort "\$\(webview2AbortError\)"$/gm,
      (_line, indent) => failures.map(command => indent + command).join("\n"));
  assert.ok(!guarded.includes(onFailure), "Could not make the WebView2 failure terminate setup");

  // The maintenance page still needs the generated NSIS registers after the prerequisite check.
  const registers = ["$0", "$1", "$4", "$6", "$R0", "$R1", "$UpdateMode"];
  const ensure = ["Function EnsureWebView2", ...registers.map(register => `  Push ${register}`),
    "  StrCpy $UpdateMode 0", guarded.trimEnd(),
    ...registers.toReversed().map(register => `  Pop ${register}`), "FunctionEnd"].join("\n");
  const earlyUninstall = "  reinst_uninstall:\n    HideWindow";
  assert.equal(normal.split(earlyUninstall).length, 2, "Expected one prior-install removal branch");
  return normal.replace(section, () => `${ensure}\n\nSection WebView2\n  Call EnsureWebView2\nSectionEnd`)
    .replace(earlyUninstall, () => "  reinst_uninstall:\n    Call EnsureWebView2\n    HideWindow");
}

// Each edition's uninstaller removes only its own resources. The shared post-uninstall hook
// removes the Offline starter files by name, so it must list exactly the Offline resources
// and be included by every generated installer script.
export function verifyStarterUninstall(script, hooks, resources) {
  const includes = [...script.matchAll(/^!include "(.*)"$/gm)].map(match => match[1])
    .filter(path => /[\\/]windows[\\/]hooks\.nsh$/.test(path));
  assert.equal(includes.length, 1, "The installer script must include the starter uninstall hook once");
  const normal = hooks.replaceAll("\r\n", "\n");
  const macros = [...normal.matchAll(/^!macro NSIS_HOOK_POSTUNINSTALL\n([\s\S]*?)^!macroend$/gm)];
  assert.equal(macros.length, 1, "Expected one post-uninstall hook");
  const body = macros[0][1];
  assert.match(body, /^ {2}\$\{If\} \$UpdateMode <> 1\n[\s\S]*^ {2}\$\{EndIf\}\n$/m,
    "The starter uninstall hook must skip updates");
  const quoted = command => [...body.matchAll(new RegExp(`^ +${command} "\\$INSTDIR\\\\(.*)"$`, "gm"))]
    .map(match => match[1]);
  assert.ok(!/\bRMDir \/r\b/i.test(body) && !/\bRMDir \/REBOOTOK\b/i.test(body),
    "The starter uninstall hook may remove only empty folders");
  const expected = [...resources].map(path => path.replaceAll("/", "\\")).sort();
  assert.deepEqual(quoted("Delete").sort(), expected, "The uninstall hook must list exactly the Offline starter files");
  const folders = new Set();
  for (const path of expected) {
    const parts = path.split("\\");
    for (let depth = parts.length - 1; depth > 0; depth--) folders.add(parts.slice(0, depth).join("\\"));
  }
  const removed = quoted("RMDir");
  const ordered = [...folders].sort((a, b) => b.split("\\").length - a.split("\\").length || a.localeCompare(b));
  assert.deepEqual(removed.filter(path => folders.has(path)), ordered,
    "The uninstall hook must remove every starter folder, deepest first");
  assert.deepEqual(removed.filter(path => !folders.has(path)), [], "The uninstall hook removes only starter folders");
  assert.match(body, /^ +RMDir "\$INSTDIR"$/m, "The uninstall hook must remove the then-empty installation folder");
}

import assert from "node:assert/strict";

// Tauri retains an obsolete translation key for older custom language files.
// The English-only bundle supplies the new key and never reads the fallback.
export function useEnglishSetupChoice(script, english) {
  const languages = [...script.matchAll(/^\s*!insertmacro MUI_LANGUAGE "([^"]+)"\s*$/gm)];
  if (languages.length !== 1 || languages[0][1] !== "English" ||
      !/^LangString chooseHowToInstall \$\{LANG_ENGLISH\} "[^"\s][^"]*"/m.test(english)) return script;
  const fallback = '  ${IfThen} $R5 == "" ${|} StrCpy $R5 "$(choowHowToInstall)" ${|}';
  const declaration = 'LangString choowHowToInstall 0 ""';
  const lines = script.split("\n");
  if (!lines.some(line=>line.trim() === 'StrCpy $R5 "$(chooseHowToInstall)"') ||
      ![fallback, declaration].every(s => lines.some(line=>line.trimEnd()===s))) return script;
  return lines.filter(line=>![fallback,declaration].includes(line.trimEnd())).join("\n");
}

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

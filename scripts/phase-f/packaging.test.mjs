import test from "node:test";
import assert from "node:assert/strict";
import * as nsis from "../package-windows-nsis.mjs";

test("the maintenance page uses its verified English string without a missing LangString warning", () => {
  const language='LangString chooseHowToInstall ${LANG_ENGLISH} "Choose your setup."';
  const lines=[
    '!insertmacro MUI_LANGUAGE "English"',
    '  StrCpy $R5 "$(chooseHowToInstall)"',
    '  ${IfThen} $R5 == "" ${|} StrCpy $R5 "$(choowHowToInstall)" ${|}',
    'LangString choowHowToInstall 0 ""',
    '  StrCpy $R7 "$(webview2AbortError)"',
  ];
  const script=lines.join("\n");
  assert.equal(nsis.useEnglishSetupChoice(script,language),[lines[0],lines[1],lines[4]].join("\n"));
  for (const other of ["",language.replace("Choose your setup.",""),language.replace("LANG_ENGLISH","LANG_OTHER")])
    assert.equal(nsis.useEnglishSetupChoice(script,other),script);
  const bilingual=script+'\n!insertmacro MUI_LANGUAGE "Dutch"';
  assert.equal(nsis.useEnglishSetupChoice(bilingual,language),bilingual);
});

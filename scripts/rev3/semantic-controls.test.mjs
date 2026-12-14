// Static coverage checks complement the packaged keyboard and accessibility audit.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const widgets = new Set(["NumberField","TextField","RangeField","ChoiceField","Toggle"]);
const files = readdirSync("src", {recursive:true}).filter(path=>path.endsWith(".tsx"));
const missing = [], unsafe = [], keyboard = [];
function hasDynamicLabel(node) {
  if (!node) return false;
  if (ts.isIdentifier(node) && ["i","index","label","title","useId"].includes(node.text)) return true;
  return !!ts.forEachChild(node,hasDynamicLabel);
}
for (const path of files) {
  const file = ts.createSourceFile(path,readFileSync("src/"+path,"utf8"),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName.getText(file);
      const attr = name => node.attributes.properties.find(p=>ts.isJsxAttribute(p) && p.name.text === name)?.initializer?.getText(file);
      const role = attr("role")?.replaceAll('"',"");
      if (["button","input","textarea","select","dialog","summary","a"].includes(tag) ||
          ["button","slider","listbox","treeitem","tab","dialog","option","switch","tabpanel"].includes(role) ||
          widgets.has(tag) || tag === "Section" || attr("onClick")) {
        const name = widgets.has(tag) ? "agentId" : tag === "Section" ? (attr("agentId") ? "agentId" : "id") : "data-agent-id";
        const id = attr(name);
        const ref = path + ":" + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) + " " + tag;
        if (!id) missing.push(ref);
        else if (hasDynamicLabel(node.attributes.properties.find(p=>p.name?.text === name)?.initializer)) unsafe.push([ref,id]);
        if (role === "treeitem" && (!attr("tabIndex") || !attr("onKeyDown"))) keyboard.push(ref);
        if (role === "dialog" && tag !== "dialog" && !attr("ref")) keyboard.push(ref);
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(file);
}
test("every mounted control, field and dialog declares stable semantic identity", () => {
  assert.ok(files.length > 10);
  assert.deepEqual(missing,[]);
  assert.deepEqual(unsafe,[]);
});
test("the scene tree and custom modal dialogs own keyboard focus", () => {
  assert.deepEqual(keyboard,[]);
});
test("inspector help has an independent keyboard control and an accessible description", () => {
  const sidebar = readFileSync("src/components/Sidebar.tsx","utf8");
  assert.ok(sidebar.includes("aria-describedby=") && sidebar.includes("aria-expanded=") && sidebar.includes("help."));
  assert.equal(hasDynamicLabel(ts.createSourceFile("probe.ts",'const id = "layer." + layer.id + ".properties.title";',99)),false);
  for (const expression of ["id + label","item.title","rows[index]","controls[i]","useId()"]) {
    assert.ok(hasDynamicLabel(ts.createSourceFile("probe.ts",expression,99)),expression);
  }
});

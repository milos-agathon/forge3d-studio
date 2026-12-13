import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("interactive elements, dialogs and field components declare durable semantic IDs", () => {
  const missing = [];
  const controls = [];
  for (const file of readdirSync("src", { recursive: true }).filter(f => f.endsWith(".tsx"))) {
    const source = ts.createSourceFile(file, readFileSync(join("src", file), "utf8"),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function inspect(node) {
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const tag = node.tagName.getText();
        const props = new Map(node.attributes.properties.filter(a => a.name).map(a => [a.name.getText(), a.initializer]));
        const field = /^(NumberField|Toggle|RangeField|TextField|ChoiceField|Section|ModalBackdrop)$/.test(tag);
        if (field || /^(a|button|input|summary|select|textarea|dialog)$/.test(tag) ||
            /"(dialog|button|menuitem|tab|treeitem|option|combobox|listbox)"/.test(props.get("role")?.getText() ?? "") ||
            props.has("tabIndex")) {
          const attr = props.get(field ? "agentId" : "data-agent-id")?.getText();
          const site = file + ":" + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
          if (!attr || attr === '""' || /\b(index|Math\.random|useId|textContent)\b/.test(attr)) missing.push(site);
          controls.push(site);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  assert.ok(controls.length >= 200, "incomplete control inventory");
  console.log(controls.length + " control sites, " + missing.length + " missing a stable identifier");
  assert.deepEqual(missing, []);
});

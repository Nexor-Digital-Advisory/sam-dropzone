// R-UI-01 regression: the theme toggle must keep an accessible name at every width.
//
// The toggle's only text is the `.theme-toggle-label` span; the icon is decorative
// (aria-hidden). A `display: none` on the label inside the <=720px media query removed
// the button's accessible name on small screens. These checks fail if that returns.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const css = readFileSync(join(root, "styles.css"), "utf8");

function themeToggleMarkup() {
  const match = html.match(/<button[^>]*id="theme-toggle"[\s\S]*?<\/button>/);
  assert.ok(match, "index.html must contain the #theme-toggle button");
  return match[0];
}

test("R-UI-01: the theme toggle carries a readable label and a decorative icon", () => {
  const markup = themeToggleMarkup();

  const icon = markup.match(/<span class="theme-toggle-icon"[^>]*>/);
  assert.ok(icon, "the toggle must keep its decorative icon span");
  assert.match(icon[0], /aria-hidden="true"/, "the icon must stay aria-hidden");

  const label = markup.match(/<span class="theme-toggle-label"([^>]*)>([^<]+)<\/span>/);
  assert.ok(label, "the toggle must carry a .theme-toggle-label with text");
  assert.ok(
    label[2].trim().length > 0,
    "the .theme-toggle-label must not be empty — it is the button's accessible name"
  );
  assert.doesNotMatch(
    label[1],
    /aria-hidden="true"/,
    "the label must not be hidden from assistive technology"
  );
});

test("R-UI-01: no rule takes the label out of the accessibility tree", () => {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes(".theme-toggle-label"))
    .map(([, , body]) => body);

  assert.ok(rules.length > 0, "styles.css must style .theme-toggle-label");

  for (const body of rules) {
    assert.doesNotMatch(
      body,
      /display\s*:\s*none/,
      "a .theme-toggle-label rule uses display:none, which erases the toggle's accessible name"
    );
    assert.doesNotMatch(
      body,
      /visibility\s*:\s*hidden/,
      "a .theme-toggle-label rule uses visibility:hidden, which removes the toggle's accessible name"
    );
    assert.doesNotMatch(
      body,
      /font-size\s*:\s*0(?![.\d])/,
      "a .theme-toggle-label rule collapses the text with font-size:0"
    );
  }
});

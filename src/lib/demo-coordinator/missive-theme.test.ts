import assert from "node:assert/strict";
import test from "node:test";
import { normalizeMissiveTheme, themeFromPrefersColorScheme } from "./missive-theme";

test("normalizeMissiveTheme treats dark and dark-* variants as dark", () => {
  assert.equal(normalizeMissiveTheme("dark"), "dark");
  assert.equal(normalizeMissiveTheme("DARK"), "dark");
  assert.equal(normalizeMissiveTheme("dark-emails"), "dark");
});

test("normalizeMissiveTheme treats light and mixed sidebar themes as light", () => {
  assert.equal(normalizeMissiveTheme("light"), "light");
  assert.equal(normalizeMissiveTheme("light-dark-sidebar"), "light");
  assert.equal(normalizeMissiveTheme(""), "light");
  assert.equal(normalizeMissiveTheme(null), "light");
});

test("themeFromPrefersColorScheme follows the OS/browser preference", () => {
  assert.equal(themeFromPrefersColorScheme(true), "dark");
  assert.equal(themeFromPrefersColorScheme(false), "light");
});

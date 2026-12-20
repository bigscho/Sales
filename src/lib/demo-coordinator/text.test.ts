import assert from "node:assert/strict";
import test from "node:test";
import {
  coerceContent,
  contentHash,
  escapeHtml,
  fallbackHandle,
  htmlToPlainText,
  normalizeForHash,
  textToMissiveHtml,
  OUTBOUND_CONTENT_CAP,
} from "./text";

test("escapeHtml escapes all five specials", () => {
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

test("textToMissiveHtml converts newlines and appends only https media links", () => {
  assert.equal(textToMissiveHtml("hi\nthere"), "hi<br>there");
  assert.equal(
    textToMissiveHtml("hi", "https://cdn.example.com/v.mov"),
    'hi<br><a href="https://cdn.example.com/v.mov">Media attachment</a>'
  );
  assert.equal(textToMissiveHtml("hi", "http://insecure.example.com/v.mov"), "hi");
  assert.equal(textToMissiveHtml("hi", "javascript:alert(1)"), "hi");
  assert.equal(
    textToMissiveHtml("", "https://cdn.example.com/v.mov"),
    '<a href="https://cdn.example.com/v.mov">Media attachment</a>'
  );
});

test("htmlToPlainText: tags strip, br/p become newlines, entities decode", () => {
  assert.equal(
    htmlToPlainText("<p>Hi <b>there</b></p><p>Line&nbsp;2 &amp; more &lt;ok&gt; &quot;q&quot; &#39;a&#39;</p>"),
    `Hi there\nLine 2 & more <ok> "q" 'a'`
  );
  assert.equal(htmlToPlainText("a<br>b<br/>c<BR >d"), "a\nb\nc\nd");
});

test("htmlToPlainText: double-encoded entities do not become live tags", () => {
  assert.equal(htmlToPlainText("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
});

test("htmlToPlainText collapses whitespace and caps at 2000 chars", () => {
  assert.equal(htmlToPlainText("  a   b \n\n\n\n c  "), "a b\n\nc");
  const long = "x".repeat(5000);
  assert.equal(htmlToPlainText(long).length, OUTBOUND_CONTENT_CAP);
});

test("coerceContent returns '' for non-strings and truncates", () => {
  assert.equal(coerceContent(null), "");
  assert.equal(coerceContent(42), "");
  assert.equal(coerceContent({ x: 1 }), "");
  assert.equal(coerceContent("abc", 2), "ab");
});

test("normalizeForHash + contentHash: whitespace/case variants collide, content differences do not", () => {
  assert.equal(normalizeForHash("  Hello   World \n"), "hello world");
  assert.equal(contentHash("Hello  World"), contentHash("hello world"));
  assert.notEqual(contentHash("hello world"), contentHash("hello worlds"));
});

test("fallbackHandle is deterministic and input-sensitive", () => {
  const base = {
    groupId: "g1",
    dateSent: "2026-12-21T14:00:00Z",
    content: "hi",
    mediaUrl: null,
    fromNumber: "+13135550100",
  };
  assert.equal(fallbackHandle(base), fallbackHandle({ ...base }));
  assert.notEqual(fallbackHandle(base), fallbackHandle({ ...base, content: "hi!" }));
  assert.match(fallbackHandle(base), /^fb_[0-9a-f]{64}$/);
});

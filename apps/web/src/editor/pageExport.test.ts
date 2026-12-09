import test from "node:test";
import assert from "node:assert/strict";
import { buildStandaloneHtmlDocument, sanitizeExportBodyHtml } from "./pageExport.ts";

test("sanitizeExportBodyHtml 剥离脚本标签、事件处理器与 javascript: 伪协议", () => {
  const dirty =
    '<p onclick="alert(1)">安全正文</p><script>evil()</script><a href="javascript:alert(2)">链接</a>';
  const clean = sanitizeExportBodyHtml(dirty);
  assert.ok(clean.includes("安全正文"));
  assert.equal(clean.includes("<script"), false);
  assert.equal(clean.includes("onclick"), false);
  assert.equal(clean.includes("javascript:"), false);
});

test("buildStandaloneHtmlDocument 输出自包含纸墨排版 HTML 与打印样式", () => {
  const html = buildStandaloneHtmlDocument({
    title: "架构评审 <2026>",
    bodyHtml: "<h2>结论</h2><table><tr><th>项</th><td>通过</td></tr></table>",
    font: "serif",
    forPrint: true,
    exportedAt: new Date(2026, 11, 9, 14, 30),
  });

  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<title>架构评审 &lt;2026&gt;</title>"));
  assert.ok(html.includes("Source Serif 4"));
  assert.ok(html.includes("@media print"));
  assert.ok(html.includes("syno-print-bar"));
  assert.ok(html.includes("<table>"));
});

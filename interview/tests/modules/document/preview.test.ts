import test from "node:test";
import assert from "node:assert/strict";
import { rememberPreview, previewBytes } from "../../../server/modules/document/pdf.ts";

test("导出复用预览原始字节，拒绝其他文件、编辑后的内容和过期版本", () => {
  const bytes = Buffer.from("preview");
  const id = rememberPreview("a.html", "one", bytes);
  assert.equal(previewBytes(id, "a.html", "one"), bytes);
  assert.equal(previewBytes(id, "b.html", "one"), undefined);
  assert.equal(previewBytes(id, "a.html", "two"), undefined);
  assert.equal(previewBytes("expired", "a.html", "one"), undefined);
});

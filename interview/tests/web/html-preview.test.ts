import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../../web/components/HtmlPreview.vue", import.meta.url), "utf8");

/** 把组件里的 measure 原样拿出来，喂一份假的 iframe 文档，验证算出来的高度 */
function runMeasure(doc: unknown, pageHeight = { value: 0 }) {
  const measureSource = source.match(/function measure\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(measureSource, "应当能截出 measure");
  const code = ts.transpileModule(measureSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const measure = new Function("frame", "pageHeight", `${code}; return measure;`)({ value: { contentDocument: doc } }, pageHeight);
  measure();
  return pageHeight.value;
}

function fakeDoc(options: { bodyHeight: number; bodyScrollHeight: number; documentScrollHeight?: number; marginTop?: string; marginBottom?: string }) {
  return {
    documentElement: { scrollHeight: options.documentScrollHeight ?? options.bodyScrollHeight },
    body: {
      scrollHeight: options.bodyScrollHeight,
      getBoundingClientRect: () => ({ height: options.bodyHeight }),
    },
    defaultView: {
      getComputedStyle: () => ({ marginTop: options.marginTop ?? "0px", marginBottom: options.marginBottom ?? "0px" }),
    },
  };
}

test("iframe 高度按布局高度向上取整，不因小数差再长出内部滚动条", () => {
  const height = runMeasure(fakeDoc({ bodyHeight: 1250.2, bodyScrollHeight: 1250 }));
  assert.equal(height, 1251);
});

test("内容变矮时高度能缩回来，不被上一次的 documentElement 高度兜住", () => {
  const height = runMeasure(fakeDoc({ bodyHeight: 1122.515625, bodyScrollHeight: 1123, documentScrollHeight: 2200 }));
  assert.equal(height, 1123);
});

test("溢出 body 高度的子内容仍计入高度，底部不会被裁掉", () => {
  const height = runMeasure(fakeDoc({ bodyHeight: 1000, bodyScrollHeight: 1400 }));
  assert.equal(height, 1400);
});

test("body 的上下外边距也算进高度", () => {
  const height = runMeasure(fakeDoc({ bodyHeight: 1000.4, bodyScrollHeight: 1000, marginTop: "8px", marginBottom: "12px" }));
  assert.equal(height, 1021);
});

test("滚动只留给外层容器：iframe 内禁滚动，内容变化后跟着 body 重新量", () => {
  const builder = source.match(/function withAssetSources\([\s\S]*?\n\}/)?.[0];
  assert.ok(builder, "应当能截出 withAssetSources");
  assert.match(builder, /overflow:\s*hidden\s*!important/, "srcdoc 应当隐藏 iframe 自己的滚动条");
  assert.match(source, /contentObserver\.observe\(doc\.body\)/, "内容排版变化后应当重新测量高度");
  assert.match(source, /\.html-preview-frame\s*\{[^}]*pointer-events:\s*none/, "滚轮/触摸应当直接落在最外层滚动容器上");
});
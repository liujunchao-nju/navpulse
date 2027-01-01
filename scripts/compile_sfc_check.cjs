#!/usr/bin/env node
/* 离线检查所有 src/views 与 src/components 下的 .vue 单文件组件语法与模板编译（无需 src/core 等兄弟模块存在） */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = process.cwd();
// 解析依赖：优先本地 node_modules，工作树场景回退主仓库 node_modules
let sfc = null, esbuild = null;
const searchPaths = [path.join(ROOT, 'node_modules'), 'D:/workbuddy/2027-01-01-11-16-05/node_modules'];
for (const sp of searchPaths) {
  try {
    const req = Module.createRequire(path.join(sp, 'noop.js'));
    if (!sfc) sfc = req('@vue/compiler-sfc');
    if (!esbuild) esbuild = req('esbuild');
    if (sfc && esbuild) break;
  } catch (e) {}
}
if (!sfc) { console.error('未找到 @vue/compiler-sfc'); process.exit(2); }

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (ent.name.endsWith('.vue')) out.push(p);
  }
  return out;
}

const files = [...walk(path.join(ROOT, 'src', 'views')), ...walk(path.join(ROOT, 'src', 'components'))];
let errors = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const { descriptor, errors: parseErrs } = sfc.parse(src, { filename: f });
  if (parseErrs.length) {
    errors += parseErrs.length;
    console.error('[PARSE ERR]', path.relative(ROOT, f), parseErrs.map((e) => e.message).join('; '));
    continue;
  }
  if (descriptor.template) {
    const c = sfc.compileTemplate({ source: descriptor.template.content, filename: f, id: 'chk' });
    if (c.errors && c.errors.length) {
      errors += c.errors.length;
      console.error('[TPL ERR]', path.relative(ROOT, f), c.errors.map((e) => (e.message || String(e))).join('; '));
    }
  }
  const scriptSrc = [descriptor.script && descriptor.script.content, descriptor.scriptSetup && descriptor.scriptSetup.content].filter(Boolean).join('\n');
  if (scriptSrc.trim()) {
    if (esbuild) {
      try { esbuild.transformSync(scriptSrc, { loader: 'js', target: 'es2020' }); }
      catch (e) { errors++; console.error('[SCRIPT ERR]', path.relative(ROOT, f), e.message); }
    } else {
      try { new Function(scriptSrc.replace(/\bimport\b[^;]+;/g, '').replace(/\bexport\b/g, '')); }
      catch (e) { errors++; console.error('[SCRIPT ERR]', path.relative(ROOT, f), e.message); }
    }
  }
}
console.log(`Checked ${files.length} SFC files, errors=${errors}`);
process.exit(errors ? 1 : 0);

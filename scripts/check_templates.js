// 离线预编译 Vue 模板：不启动浏览器即可发现所有 Vue 模板语法错误
const fs = require('fs');
const path = require('path');
const vm = require('vm');
function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|nbsp);/g, (m, ent) => {
    if (ent[0] === '#') return String.fromCodePoint(parseInt(ent[1] === 'x' ? ent.slice(2) : ent.slice(1), ent[1] === 'x' ? 16 : 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }[ent] || m;
  });
}
function fakeEl() {
  let _html = '';
  return {
    style: {}, innerText: '', _text: '',
    set innerHTML(v) { _html = String(v); this._text = decodeEntities(_html.replace(/<[^>]*>/g, '')); },
    get innerHTML() { return _html; },
    get textContent() { return this._text; }, set textContent(v) { this._text = String(v); },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, appendChild() {}, removeChild() {},
  };
}
const sandbox = {
  console, setTimeout, clearTimeout, performance: { now: () => Date.now() },
  document: { createElement: fakeEl, createElementNS: () => fakeEl(), querySelector: () => null, createTextNode: (t) => ({ textContent: t }) },
  navigator: { userAgent: 'node' },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'vendor', 'vue.global.prod.js'), 'utf-8'), sandbox);
const Vue = sandbox.Vue;
const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'app.js'), 'utf-8');

const m = src.match(/template:\s*`([\s\S]*?)`\s*,\s*\n\s*}\s*;/);
if (!m) {
  console.error('未能定位主模板字符串');
  process.exit(2);
}
const tpl = m[1];
try {
  Vue.compile(tpl, {
    decodeEntities: (s) => s,
    onError(err) {
      console.error('TEMPLATE COMPILE ERROR:', err.message, 'at line', err.loc && err.loc.start ? err.loc.start.line : '?', 'col', err.loc && err.loc.start ? err.loc.start.column : '?');
      if (err.loc && err.loc.start) {
        const lines = tpl.split('\n');
        const ln = err.loc.start.line;
        console.error('CODE:', (lines[ln - 1] || '').trim());
      }
      process.exitCode = 1;
    },
  });
  if (!process.exitCode) console.log('Main Vue template compiled OK (' + tpl.split('\n').length + ' lines)');
} catch (e) {
  console.error('Vue.compile threw:', e.stack || e.message);
  process.exit(1);
}

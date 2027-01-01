// 银行 App 持仓文字 / 系统识屏复制文本 -> 结构化候选预览（只做保守结构化，歧义交用户确认）
// 典型输入行：
//   招银招睿添金日开4号 120034GH 持有金额 4,011.85 份额 3,951.39 持有收益 +11.85
//   最新净值(12.30) 1.0153 或换行散落的纯数字
const SHARE_RE = /(?<![A-Za-z0-9])([A-Z]{1,6}\d[A-Z0-9]{2,15}|[0-9]{2}[A-Z]{1,2}[0-9]{3,5}[A-Z]{0,2})(?![A-Za-z0-9])/g;

export function splitPasteEntries(rawText) {
  const text = String(rawText || '').replace(/\r/g, '');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  // 按出现代码或“持仓/产品”锚点分块：收集整块直到下一个含份额代码/登记编码的行
  const blocks = [];
  let cur = [];
  const hasCodeLine = (l) => {
    SHARE_RE.lastIndex = 0;
    const codes = l.match(SHARE_RE) || [];
    const filtered = codes.filter((c) => !/^R[1-5]$/i.test(c) && !/^(T\d|T\+\d|QDII|ETF)$/i.test(c));
    const six = l.match(/(?<!\d)(\d{6})(?!\d)/);
    const zcode = l.match(/Z\d{12,}/);
    return filtered.length > 0 || !!six || !!zcode;
  };
  for (const l of lines) {
    if (hasCodeLine(l) && cur.some((x) => hasCodeLine(x))) {
      blocks.push(cur.join(' '));
      cur = [l];
    } else {
      cur.push(l);
    }
  }
  if (cur.length) blocks.push(cur.join(' '));
  return blocks.map((b) => b.replace(/\s+/g, ' ').trim()).filter((b) => b.length >= 4);
}

function parseNumAfter(labelRe, text) {
  const m = text.match(labelRe);
  if (!m) return null;
  const sub = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
  const n = sub.replace(/,/g, '').match(/[-+]?\d+(?:\.\d+)?/);
  return n ? Number(n[0]) : null;
}

export function parseOneBlock(block) {
  const out = {
    raw: block, codes: [], fund_codes: [], reg_code: '', name_hint: '',
    amount: null, shares: null, nav: null, gain: null, ambiguous: false,
  };
  const z = block.match(/Z\d{12,}/);
  if (z) out.reg_code = z[0];
  SHARE_RE.lastIndex = 0;
  const shareCands = (block.match(SHARE_RE) || [])
    .map((s) => s.toUpperCase())
    .filter((c) => !/^R[1-5]$/i.test(c) && !/^(QDII|LOF|ETF|FOF|A|C|E|B)$/i.test(c) && !/^T\+?\d$/.test(c));
  out.codes = Array.from(new Set(shareCands)).slice(0, 5);

  // 6 位纯数字基金代码（不在更长数字串内）
  const sixes = block.match(/(?<![0-9])([0-9]{6})(?![0-9])/g) || [];
  out.fund_codes = Array.from(new Set(sixes.map((s) => s.replace(/\D/g, '')).filter((s) => s.length === 6)));

  out.amount = parseNumAfter(/(?:持有金额|当前市值|持仓市值|参考市值|金额|本金)\s*[:：]?\s*/, block);
  out.shares = parseNumAfter(/(?:持有份额|份额|持仓份额)\s*[:：]?\s*/, block);
  out.nav = parseNumAfter(/(?:单位净值|最新净值(?:\(\d{2}\.\d{2}\))?|净值)\s*[:：]?\s*/, block);
  out.gain = parseNumAfter(/(?:持有收益|累计收益|持仓收益|收益)\s*[:：]?\s*/, block);

  // 名称提示：取首个代码前的中文字符段
  const firstCodeIdx = out.codes.length ? block.indexOf(out.codes[0]) : (out.fund_codes.length ? block.indexOf(out.fund_codes[0]) : -1);
  if (firstCodeIdx > 0) {
    const head = block.slice(0, firstCodeIdx).replace(/持有|金额|市值|份额|最新|产品名称/g, '').trim();
    if (head.length >= 2) out.name_hint = head.slice(0, 40);
  }
  if (out.codes.length > 1) out.ambiguous = true;
  return out;
}

export function parseSmartPaste(rawText) {
  const blocks = splitPasteEntries(rawText);
  return blocks.map(parseOneBlock);
}

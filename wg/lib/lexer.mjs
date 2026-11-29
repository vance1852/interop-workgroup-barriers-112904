// 词法分析：标识符、整数、标点与多字符运算符；支持 # 与 // 行注释。
const MULTI_OPS = ['<=', '>=', '==', '!=', '&&', '||'];
const SINGLE_OPS = new Set(['+', '-', '*', '/', '%', '<', '>', '!', '(', ')', '[', ']', '{', '}', ':', ',', ';']);
const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

export function tokenize(source) {
  const text = source.text;
  const tokens = [];
  let i = 0;
  const push = (type, value, start) => tokens.push({ type, value, loc: { start, end: i } });

  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
    if (ch === '#' || (ch === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    const start = i;
    if (ch >= '0' && ch <= '9') {
      let n = '';
      while (i < text.length && text[i] >= '0' && text[i] <= '9') n += text[i++];
      push('num', Number(n), start);
      continue;
    }
    if (IDENT_START.test(ch)) {
      let name = '';
      while (i < text.length && IDENT_PART.test(text[i])) name += text[i++];
      push('ident', name, start);
      continue;
    }
    const two = text.slice(i, i + 2);
    if (MULTI_OPS.includes(two)) {
      i += 2;
      push('punct', two, start);
      continue;
    }
    if (SINGLE_OPS.has(ch)) {
      i++;
      push('punct', ch, start);
      continue;
    }
    const loc = { start, end: i + 1 };
    const err = new Error(`词法错误：无法识别字符 ${JSON.stringify(ch)}`);
    err.loc = loc;
    throw err;
  }
  tokens.push({ type: 'eof', value: null, loc: { start: i, end: i } });
  return tokens;
}

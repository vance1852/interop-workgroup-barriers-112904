// 递归下降解析器。
// 程序：
//   program     := decl*
//   decl        := group | view | uniform | let | stage | if | store | barrier | emit | exit
//   group       := 'group' 'width' INT
//   view        := 'view' name '[' INT ':' INT ']' 'shared'
//   uniform     := 'uniform' name '=' expr
//   let         := 'let' name '=' expr
//   stage       := 'stage' name '{' stmt* '}'
//   if          := 'if' expr block ('else' (if | block))?
//   store       := 'store' index '=' expr
//   barrier     := 'barrier' IDENT?
//   emit        := 'emit' expr
//   exit        := 'exit'
//   expr        := 普通表达式；index 形式 view[expr]；sum view[lo:hi]
import { tokenize } from './lexer.mjs';
import { DIAG } from './diag.mjs';

const TYPES = new Set(['int', 'num']);

export function parse(source) {
  const tokens = tokenize(source);
  const p = new Parser(tokens, source);
  return p.program();
}

class Parser {
  constructor(tokens, source) {
    this.tokens = tokens;
    this.pos = 0;
    this.source = source;
  }

  peek(k = 0) { return this.tokens[this.pos + k]; }
  cur() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }

  isKw(name) { const t = this.cur(); return t.type === 'ident' && t.value === name; }
  isPunct(v) { const t = this.cur(); return t.type === 'punct' && t.value === v; }
  isIdent() { return this.cur().type === 'ident'; }

  eatPunct(v) {
    if (!this.isPunct(v)) this.fail(`期望 ${v}`);
    return this.next();
  }
  eatKw(v) {
    if (!this.isKw(v)) this.fail(`期望关键字 ${v}`);
    return this.next();
  }
  eatIdent() {
    if (!this.isIdent()) this.fail('期望标识符');
    return this.next();
  }
  fail(msg, token = this.cur()) {
    const err = new Error(`语法错误：${msg}`);
    err.code = DIAG.E_PARSE;
    err.loc = token.loc;
    throw err;
  }

  node(kind, start, extra) {
    const endTok = this.tokens[this.pos - 1] ?? this.cur();
    return { kind, loc: { start, end: endTok.loc.end }, ...extra };
  }

  program() {
    const start = this.cur().loc.start;
    const body = [];
    let groupWidth = null;
    while (this.cur().type !== 'eof') body.push(this.decl());
    return { kind: 'program', groupWidth, body, loc: { start, end: this.cur().loc.start } };
  }

  decl() {
    if (this.isKw('group')) return this.groupDecl();
    if (this.isKw('view')) return this.viewDecl();
    if (this.isKw('uniform')) return this.uniformDecl();
    if (this.isKw('let')) return this.letDecl();
    if (this.isKw('stage')) return this.stageDecl();
    if (this.isKw('if')) return this.ifStmt();
    if (this.isKw('store')) return this.storeStmt();
    if (this.isKw('barrier')) return this.barrierStmt();
    if (this.isKw('emit')) return this.emitStmt();
    if (this.isKw('exit')) return this.exitStmt();
    this.fail('期望声明或语句');
  }

  groupDecl() {
    const start = this.next().loc.start;
    this.eatKw('width');
    const w = this.next();
    if (w.type !== 'num' || !Number.isInteger(w.value) || w.value <= 0) this.fail('组宽必须为正整数', w);
    return this.node('group', start, { width: w.value });
  }

  viewDecl() {
    const start = this.next().loc.start;
    const name = this.eatIdent().value;
    this.eatPunct('[');
    const lo = this.next();
    if (lo.type !== 'num') this.fail('视图下界必须是字面量', lo);
    this.eatPunct(':');
    const hi = this.next();
    if (hi.type !== 'num') this.fail('视图上界必须是字面量', hi);
    this.eatPunct(']');
    this.eatKw('shared');
    if (hi.value <= lo.value) this.fail('视图区间必须为非空左闭右开区间');
    return this.node('view', start, { name, lo: lo.value, hi: hi.value });
  }

  uniformDecl() {
    const start = this.next().loc.start;
    const name = this.eatIdent().value;
    let type = 'num';
    if (this.cur().type === 'ident' && TYPES.has(this.cur().value)) { type = this.next().value; }
    this.eatPunct('=');
    const value = this.expression();
    return this.node('uniform', start, { name, type, value });
  }

  letDecl() {
    const start = this.next().loc.start;
    const name = this.eatIdent().value;
    let type = 'num';
    if (this.cur().type === 'ident' && TYPES.has(this.cur().value)) { type = this.next().value; }
    this.eatPunct('=');
    const value = this.expression();
    return this.node('let', start, { name, type, value });
  }

  stageDecl() {
    const start = this.next().loc.start;
    const name = this.eatIdent().value;
    const block = this.block(true);
    return this.node('stage', start, { name, block });
  }

  ifStmt() {
    const start = this.next().loc.start; // if
    const cond = this.expression();
    const thenBlock = this.block(true);
    let elseBlock = null;
    if (this.isKw('else')) {
      this.next();
      elseBlock = this.isKw('if') ? [this.ifStmt()] : this.block(true);
    }
    return this.node('if', start, { cond, then: thenBlock, else: elseBlock });
  }

  storeStmt() {
    const start = this.next().loc.start;
    const target = this.indexExpr(start, true);
    if (this.isPunct('=')) this.next(); // 兼容 store v[i] = ... 写法
    const value = this.expression();
    return this.node('store', start, { target, value });
  }

  barrierStmt() {
    const start = this.next().loc.start;
    let barrierKind = 'all';
    if (this.isIdent()) barrierKind = this.next().value;
    return this.node('barrier', start, { barrierKind });
  }

  emitStmt() {
    const start = this.next().loc.start;
    const value = this.expression();
    return this.node('emit', start, { value });
  }

  exitStmt() {
    const tok = this.next(); // 消费 exit
    return this.node('exit', tok.loc.start, {});
  }

  block(required = true) {
    if (!this.isPunct('{')) {
      if (required) this.fail('期望 { 开始的块');
      return [];
    }
    const out = [];
    this.next();
    while (!this.isPunct('}')) {
      if (this.cur().type === 'eof') this.fail('块缺少 }');
      out.push(this.decl());
    }
    this.eatPunct('}');
    return out;
  }

  // 表达式：优先级 || < && < 比较 < 加减 < 乘除模 < 一元 < 基本量
  expression() { return this.parseBinary(1); }

  parseBinary(minPrec) {
    let left = this.parseUnary();
    for (;;) {
      const t = this.cur();
      if (t.type !== 'punct') break;
      const prec = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 }[t.value];
      if (!prec || prec < minPrec) break;
      this.next();
      const right = this.parseBinary(prec + 1);
      left = { kind: 'bin', op: t.value, left, right, loc: { start: left.loc.start, end: right.loc.end } };
    }
    return left;
  }

  parseUnary() {
    const t = this.cur();
    if (t.type === 'punct' && (t.value === '-' || t.value === '!')) {
      const start = this.next().loc.start;
      const arg = this.parseUnary();
      return { kind: 'un', op: t.value, arg, loc: { start, end: arg.loc.end } };
    }
    return this.primary();
  }

  primary() {
    const t = this.cur();
    if (t.type === 'num') {
      this.next();
      return { kind: 'num', value: t.value, loc: t.loc };
    }
    if (t.type === 'punct' && t.value === '(') {
      const start = this.next().loc.start;
      const e = this.expression();
      this.eatPunct(')');
      return { ...e, loc: { start, end: this.tokens[this.pos - 1].loc.end } };
    }
    if (t.type !== 'ident') this.fail('期望表达式');
    return this.identExpr();
  }

  identExpr() {
    const start = this.cur().loc.start;
    const nameTok = this.next();
    const name = nameTok.value;
    // 归约：sum view[lo:hi]（裸形式，sum 是关键字式内建）
    if (name === 'sum' && this.isIdent()) {
      const viewTok = this.next();
      this.eatPunct('[');
      const lo = this.expression();
      this.eatPunct(':');
      const hi = this.expression();
      this.eatPunct(']');
      return { kind: 'sum', view: viewTok.value, lo, hi, loc: { start, end: this.tokens[this.pos - 1].loc.end } };
    }
    // 外部取数：input[expr]
    if (name === 'input' && this.isPunct('[')) {
      this.next();
      const index = this.expression();
      this.eatPunct(']');
      return { kind: 'load', channel: 'input', index, loc: { start, end: this.tokens[this.pos - 1].loc.end } };
    }
    // 共享/外部视图索引：view[expr]
    if (this.isPunct('[')) {
      this.next();
      const index = this.expression();
      this.eatPunct(']');
      return { kind: 'index', view: name, index, loc: { start, end: this.tokens[this.pos - 1].loc.end } };
    }
    return { kind: 'var', name, loc: nameTok.loc };
  }

  indexExpr(start, _storeContext) {
    const nameTok = this.eatIdent();
    this.eatPunct('[');
    const index = this.expression();
    this.eatPunct(']');
    return { kind: 'index', view: nameTok.value, index, loc: { start, end: this.tokens[this.pos - 1].loc.end } };
  }
}

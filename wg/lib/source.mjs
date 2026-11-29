// 源码与定位辅助：所有 AST 节点、诊断、事件都携带 loc，可回溯到 file:line:col。
export class Source {
  constructor(text, file = '<string>') {
    this.text = text;
    this.file = file;
    this.lines = text.split('\n');
  }

  // offset -> { line, col }，均为 1 基。
  locate(offset) {
    let line = 1;
    let cut = 0;
    for (const l of this.lines) {
      const end = cut + l.length + 1;
      if (offset < end) return { line, col: offset - cut + 1, offset };
      cut = end;
      line += 1;
    }
    return { line: this.lines.length, col: this.lines.at(-1).length + 1, offset };
  }

  snippet(loc) {
    const start = this.locate(loc.start);
    const end = this.locate(loc.end ?? loc.start);
    const lineText = this.lines[start.line - 1] ?? '';
    const caret = ' '.repeat(start.col - 1) + '^'.repeat(Math.max(1, end.line === start.line ? end.col - start.col : lineText.length - start.col + 1));
    return `  ${lineText}\n  ${caret}`;
  }

  point(loc) {
    const p = this.locate(loc.start);
    return `${this.file}:${p.line}:${p.col}`;
  }
}

export function spanNode(source, startOffset, endOffset) {
  return { start: startOffset, end: endOffset };
}

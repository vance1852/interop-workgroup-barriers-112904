// 诊断码集中定义。level: error 阻断编译；warning 可随产物保留；note 为变换说明。
export const DIAG = {
  E_PARSE: 'E_PARSE',
  E_GROUP_WIDTH: 'E_GROUP_WIDTH',
  E_SHARED_CAPACITY: 'E_SHARED_CAPACITY',
  E_BARRIER_DIVERGED: 'E_BARRIER_DIVERGED',
  E_BARRIER_STRUCTURE: 'E_BARRIER_STRUCTURE',
  E_SYNC_UNSUPPORTED: 'E_SYNC_UNSUPPORTED',
  E_PREDICATION_UNSUPPORTED: 'E_PREDICATION_UNSUPPORTED',
  E_WAW_RACE: 'E_WAW_RACE',
  E_RACE_RW: 'E_RACE_RW',
  E_INDEX_OUT_OF_BOUNDS: 'E_INDEX_OUT_OF_BOUNDS',
  E_INACTIVE_ACCESS: 'E_INACTIVE_ACCESS',
  E_NULL_INPUT: 'E_NULL_INPUT',
  E_DEADLOCK: 'E_DEADLOCK',
  E_UNDECLARED: 'E_UNDECLARED',
  R_CROSS_LANE_PENDING: 'R_CROSS_LANE_PENDING',
  R_UNINITIALIZED_READ: 'R_UNINITIALIZED_READ',
  T_PURE_SYNC: 'T_PURE_SYNC',
  T_BARRIER_HOIST: 'T_BARRIER_HOIST',
  T_PREDICATE: 'T_PREDICATE'
};

export class Diagnostic {
  constructor(code, level, message, loc, related = []) {
    this.code = code;
    this.level = level; // error | warning | note
    this.message = message;
    this.loc = loc; // {start,end} 或 null
    this.related = related; // [{message, loc}]
  }

  render(source) {
    const head = `[${this.code}] ${this.level === 'error' ? '错误' : this.level === 'warning' ? '警告' : '说明'}: ${this.message}`;
    if (!this.loc || !source) return head;
    const lines = [head, `位于 ${source.point(this.loc)}`, source.snippet(this.loc)];
    for (const r of this.related) {
      lines.push(`相关：${r.message}`);
      if (r.loc && source) {
        lines.push(`位于 ${source.point(r.loc)}`);
        lines.push(source.snippet(r.loc));
      }
    }
    return lines.join('\n');
  }
}

export class CompileFailure extends Error {
  constructor(diagnostics) {
    super(`编译失败：${diagnostics.filter(d => d.level === 'error').length} 个错误`);
    this.name = 'CompileFailure';
    this.diagnostics = diagnostics;
  }
}

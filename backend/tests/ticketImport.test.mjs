// Ticket import numbering (services/ticketImport.js): kept old numbers,
// fresh numbers from one start, per-project starts, collisions.

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ti = require('../services/ticketImport');

describe('numberFromOldId', () => {
  it('takes the last run of digits', () => {
    expect(ti.numberFromOldId('INC-004521')).toBe(4521);
    expect(ti.numberFromOldId('4521')).toBe(4521);
    expect(ti.numberFromOldId('2024-REQ-77')).toBe(77);
  });
  it('is null without a usable number', () => {
    expect(ti.numberFromOldId('ABC')).toBeNull();
    expect(ti.numberFromOldId('X-0')).toBeNull();
    expect(ti.numberFromOldId('99999999999')).toBeNull();
  });
});

describe('formatRef / parsePriority / parseDate', () => {
  it('pads refs like the rest of the app', () => {
    expect(ti.formatRef('HELP', 42)).toBe('HELP-0042');
    expect(ti.formatRef('HELP', 4521)).toBe('HELP-4521');
    expect(ti.formatRef('HELP', 123456)).toBe('HELP-123456');
  });
  it('reads 1–5 and P1–P5', () => {
    expect(ti.parsePriority('2')).toBe(2);
    expect(ti.parsePriority('P4')).toBe(4);
    expect(ti.parsePriority('')).toBeNull();
    expect(ti.parsePriority('9')).toBeUndefined();
    expect(ti.parsePriority('high')).toBeUndefined();
  });
  it('reads common date shapes and rejects junk', () => {
    expect(ti.parseDate('2025-03-14 09:12')).toMatch(/^2025-03-14T/);
    expect(ti.parseDate('2025-03-14')).toMatch(/^2025-03-14T/);
    expect(ti.parseDate('')).toBeNull();
    expect(ti.parseDate('soon')).toBeUndefined();
    expect(ti.parseDate('2999-01-01')).toBeUndefined();
  });
});

describe('assignNumbers', () => {
  const taken = new Map([[1, new Set([1001, 1002, 4521])], [2, new Set()]]);

  it('keep: old numbers stay, blanks flow from the start around used ones', () => {
    const rows = [
      { projectId: 1, oldNumber: 900 },
      { projectId: 1, oldNumber: null },
      { projectId: 1, oldNumber: 1003 },
      { projectId: 1, oldNumber: null },
      { projectId: 2, oldNumber: null },
    ];
    const r = ti.assignNumbers(rows, { numbering: 'keep', start: 1001, taken });
    // 1001/1002 exist, 1003 is kept by row 3 → blanks get 1004, 1005.
    expect(r.numbers).toEqual([900, 1004, 1003, 1005, 1001]);
    expect(r.clashes).toEqual([null, null, null, null, null]);
  });

  it('keep: an old number already in use is a clash, not reassigned', () => {
    const r = ti.assignNumbers(
      [{ projectId: 1, oldNumber: 4521 }, { projectId: 2, oldNumber: 7 }, { projectId: 2, oldNumber: 7 }],
      { numbering: 'keep', start: 1001, taken }
    );
    expect(r.numbers).toEqual([null, 7, null]);
    expect(r.clashes).toEqual([4521, null, 7]);
  });

  it('renumber: ignores old numbers and uses per-project starts', () => {
    const r = ti.assignNumbers(
      [{ projectId: 1, oldNumber: 4521 }, { projectId: 2, oldNumber: 3 }, { projectId: 2, oldNumber: null }],
      { numbering: 'renumber', start: 1001, startByProject: { 2: 50 }, taken }
    );
    expect(r.numbers).toEqual([1003, 50, 51]);
  });

  it('does not mutate the taken sets', () => {
    ti.assignNumbers([{ projectId: 2, oldNumber: null }], { numbering: 'keep', start: 1, taken });
    expect(taken.get(2).size).toBe(0);
  });
});

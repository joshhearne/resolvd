// Priority matrix (5-step impact / urgency) and business-time scheduling
// for project-management projects.

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const matrix = require('../services/priorityMatrix');
const s = require('../services/schedule');

// Mon–Fri 09:00–17:00 UTC.
const BH = s.defaultCalendar('UTC');
const at = (iso) => new Date(iso);
const D = (iso) => new Date(iso).toISOString();

describe('priorityFromLevels', () => {
  it('maps the corners and the middle', () => {
    expect(matrix.priorityFromLevels(5, 5)).toBe(1);
    expect(matrix.priorityFromLevels(1, 1)).toBe(5);
    expect(matrix.priorityFromLevels(3, 3)).toBe(3);
    expect(matrix.priorityFromLevels(5, 1)).toBe(3);
  });
  it('never leaves 1–5 and rises with either input', () => {
    for (let i = 1; i <= 5; i++) {
      for (let u = 1; u <= 5; u++) {
        const p = matrix.priorityFromLevels(i, u);
        expect(p).toBeGreaterThanOrEqual(1);
        expect(p).toBeLessThanOrEqual(5);
        if (i < 5) expect(matrix.priorityFromLevels(i + 1, u)).toBeLessThanOrEqual(p);
      }
    }
  });
  it('keeps the legacy 3-step pair in step', () => {
    expect([1, 2, 3, 4, 5].map(matrix.levelToLegacy)).toEqual([3, 3, 2, 1, 1]);
    expect([1, 2, 3].map(matrix.legacyToLevel)).toEqual([4, 3, 2]);
  });
});

describe('business time', () => {
  it('converts time needed to business minutes', () => {
    expect(s.estimateMinutes(90, 'minutes', BH)).toBe(90);
    expect(s.estimateMinutes(2, 'hours', BH)).toBe(120);
    expect(s.estimateMinutes(1.5, 'days', BH)).toBe(720);
    expect(s.estimateMinutes(0, 'days', BH)).toBe(null);
  });
  it('finds the next working moment', () => {
    expect(D(s.nextWorkStart(at('2026-12-18T12:00:00Z'), BH))).toBe('2026-12-18T12:00:00.000Z'); // Fri midday
    expect(D(s.nextWorkStart(at('2026-12-18T17:00:00Z'), BH))).toBe('2026-12-21T09:00:00.000Z'); // Fri close → Mon
    expect(D(s.nextWorkStart(at('2026-12-19T10:00:00Z'), BH))).toBe('2026-12-21T09:00:00.000Z'); // Sat → Mon
  });
  it('10 days from a Monday morning finish the Friday after next', () => {
    const start = at('2026-12-07T09:00:00Z');
    expect(D(s.add(start, s.estimateMinutes(10, 'days', BH), BH))).toBe('2026-12-18T17:00:00.000Z');
  });
  it('measures business minutes between two times', () => {
    expect(s.businessMinutesBetween(at('2026-12-18T16:00:00Z'), at('2026-12-21T10:00:00Z'), BH)).toBe(120);
    expect(s.businessMinutesBetween(at('2026-12-21T10:00:00Z'), at('2026-12-18T16:00:00Z'), BH)).toBe(0);
  });
  it('finds the close of business before a start', () => {
    expect(D(s.lastWorkEndBefore(at('2026-12-21T09:00:00Z'), BH))).toBe('2026-12-18T17:00:00.000Z');
    expect(D(s.lastWorkEndBefore(at('2026-12-21T11:00:00Z'), BH))).toBe('2026-12-21T11:00:00.000Z');
  });
  it('works back to a start from a finish', () => {
    expect(D(s.startForFinish(at('2026-12-18T17:00:00Z'), 2 * 480, BH))).toBe('2026-12-17T09:00:00.000Z');
  });
});

describe('pushTo (slippage)', () => {
  it('moves start to the earliest moment and keeps the duration', () => {
    const t = { start_at: '2026-12-14T09:00:00Z', due_at: '2026-12-15T17:00:00Z' }; // 2 days
    const next = s.pushTo(t, at('2026-12-17T09:00:00Z'), BH); // slips 3 days
    expect(D(next.start_at)).toBe('2026-12-17T09:00:00.000Z');
    expect(D(next.due_at)).toBe('2026-12-18T17:00:00.000Z');
  });
  it('uses time needed over the old span', () => {
    const t = { start_at: '2026-12-14T09:00:00Z', due_at: '2026-12-14T17:00:00Z', estimate_value: 3, estimate_unit: 'days' };
    const next = s.pushTo(t, at('2026-12-16T09:00:00Z'), BH);
    expect(D(next.due_at)).toBe('2026-12-18T17:00:00.000Z');
  });
  it('leaves work that already starts late enough', () => {
    expect(s.pushTo({ start_at: '2026-12-21T09:00:00Z', due_at: '2026-12-22T17:00:00Z' }, at('2026-12-18T17:00:00Z'), BH)).toBe(null);
  });
});

// Workstream numbering (PLAN-A001 / PLAN-AA01) and the ref patterns that
// must recognise it.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ws = require('../services/workstreams');
let detectSystemNotice;
beforeAll(() => {
  ({ detectSystemNotice } = require('../services/autoResolve'));
});

describe('workstream numbering', () => {
  it('keeps four characters after the dash', () => {
    expect(ws.formatRef('PLAN', 'A', 1)).toBe('PLAN-A001');
    expect(ws.formatRef('PLAN', 'G', 11)).toBe('PLAN-G011');
    expect(ws.formatRef('PLAN', 'Z', 999)).toBe('PLAN-Z999');
    expect(ws.formatRef('PLAN', 'AA', 1)).toBe('PLAN-AA01');
    expect(ws.formatRef('PLAN', 'AB', 99)).toBe('PLAN-AB99');
  });
  it('one letter holds 999 tickets, two letters 99', () => {
    expect(ws.capacity('A')).toBe(999);
    expect(ws.capacity('AA')).toBe(99);
  });
  it('codes are 1–2 letters', () => {
    expect(ws.CODE_RE.test('A')).toBe(true);
    expect(ws.CODE_RE.test('AB')).toBe(true);
    for (const bad of ['', 'ABC', 'A1', '1', 'a']) expect(ws.CODE_RE.test(bad)).toBe(false);
    expect(ws.normCode(' ab ')).toBe('AB');
  });
});

describe('ref patterns accept workstream refs', () => {
  const RE = /\b([A-Z][A-Z0-9]+-[A-Z]{0,2}\d+)\b/; // routes/inboundEmail.js
  it('matches plain and workstream refs in a subject', () => {
    expect('Re: [PLAN-0012] Lease'.match(RE)[1]).toBe('PLAN-0012');
    expect('Re: [PLAN-A001] Lease'.match(RE)[1]).toBe('PLAN-A001');
    expect('Re: [PLAN-AB07] Cabling'.match(RE)[1]).toBe('PLAN-AB07');
  });
  it('still spots our SLA notices for workstream tickets', () => {
    expect(detectSystemNotice({ subject: '[PLAN-A001] SLA breach: resolve window missed', body: '' })).toBe('sla');
  });
});

import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ps = require('../services/projectStatuses');

const STATUSES = [
  { id: 1, kind: 'internal', name: 'Open', is_initial: true, is_terminal: false },
  { id: 2, kind: 'internal', name: 'In Progress', is_initial: false, is_terminal: false },
  { id: 5, kind: 'internal', name: 'Closed', is_initial: false, is_terminal: true },
  { id: 7, kind: 'external', name: 'Unacknowledged', is_initial: true, is_terminal: false },
  { id: 10, kind: 'external', name: 'Resolved', is_initial: false, is_terminal: true },
  { id: 11, kind: 'external', name: 'Rejected', is_initial: false, is_terminal: true },
];
const db = (off = []) => ({
  query: async (sql) => (sql.includes('FROM projects')
    ? { rows: STATUSES.filter((s) => off.includes(s.id)).map(({ kind, name }) => ({ kind, name })) }
    : { rows: STATUSES }),
});

describe('project status toggles', () => {
  it('cleans and dedupes ids', async () => {
    expect(await ps.cleanDisabledIds(db(), [2, '2', 11])).toEqual([2, 11]);
  });
  it('refuses starting statuses', async () => {
    await expect(ps.cleanDisabledIds(db(), [1])).rejects.toThrow(/starting status/);
    await expect(ps.cleanDisabledIds(db(), [7])).rejects.toThrow(/starting status/);
  });
  it('keeps one closing status per kind', async () => {
    await expect(ps.cleanDisabledIds(db(), [5])).rejects.toThrow(/closing internal/);
    await expect(ps.cleanDisabledIds(db(), [10, 11])).rejects.toThrow(/closing external/);
    expect(await ps.cleanDisabledIds(db(), [10])).toEqual([10]);
  });
  it('refuses unknown or bad ids', async () => {
    await expect(ps.cleanDisabledIds(db(), [99])).rejects.toThrow(/Unknown status/);
    await expect(ps.cleanDisabledIds(db(), 'x')).rejects.toThrow(/array/);
    await expect(ps.cleanDisabledIds(db(), [0])).rejects.toThrow(/array/);
  });
  it('checks a status against the project by kind', async () => {
    const d = db([2, 11]);
    expect(await ps.isAllowed(d, 1, 'internal', 'In Progress')).toBe(false);
    expect(await ps.isAllowed(d, 1, 'external', 'In Progress')).toBe(true);
    expect(await ps.isAllowed(d, 1, 'internal', 'Closed')).toBe(true);
    await expect(ps.assertAllowed(d, 1, 'external', 'Rejected')).rejects.toThrow(/turned off/);
  });
});

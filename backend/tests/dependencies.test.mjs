// Ticket dependencies: what counts as complete / starting work, and the
// loop check that keeps blocker chains acyclic.

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isComplete, startsWork, wouldCreateCycle } = require('../services/dependencies');

describe('isComplete', () => {
  it('treats terminal and resolved-pending-close statuses as complete', () => {
    expect(isComplete({ is_terminal: true })).toBe(true);
    expect(isComplete({ is_terminal: false, semantic_tag: 'resolved_pending_close' })).toBe(true);
    expect(isComplete({ is_terminal: false, semantic_tag: null })).toBe(false);
    expect(isComplete(undefined)).toBe(false);
  });
});

describe('startsWork', () => {
  it('is false for the initial status and for complete statuses', () => {
    expect(startsWork({ is_initial: true })).toBe(false);
    expect(startsWork({ is_terminal: true })).toBe(false);
    expect(startsWork({ semantic_tag: 'resolved_pending_close' })).toBe(false);
  });
  it('is true for any in-between status', () => {
    expect(startsWork({ is_initial: false, is_terminal: false })).toBe(true);
  });
  it('is false for an unknown status', () => {
    expect(startsWork(undefined)).toBe(false);
  });
});

describe('wouldCreateCycle', () => {
  it('rejects a self link', () => {
    expect(wouldCreateCycle([], 1, 1)).toBe(true);
  });
  it('rejects a direct reversal', () => {
    expect(wouldCreateCycle([[1, 2]], 2, 1)).toBe(true);
  });
  it('rejects a longer loop', () => {
    expect(wouldCreateCycle([[1, 2], [2, 3], [3, 4]], 4, 1)).toBe(true);
  });
  it('allows chains and diamonds', () => {
    expect(wouldCreateCycle([[1, 2], [2, 3]], 1, 3)).toBe(false);
    expect(wouldCreateCycle([[1, 2], [1, 3], [2, 4]], 3, 4)).toBe(false);
    expect(wouldCreateCycle([[1, 2]], 3, 2)).toBe(false);
  });
});

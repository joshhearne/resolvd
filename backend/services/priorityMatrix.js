// Priority matrix for project-management projects.
//
// Impact and urgency are 1–5 on a "less → more" scale (5 = most). They
// combine into the usual 1–5 priority, where P1 is the most pressing:
// both at 5 → P1, both at 1 → P5, both in the middle (3) → P3.
//
// The ticket's legacy impact/urgency (1–3, 1 = High) are kept in step so
// lists, exports and other projects still read sensibly.

const clampLevel = (n) => Math.min(5, Math.max(1, Math.round(Number(n))));

function isLevel(n) {
  return Number.isInteger(Number(n)) && Number(n) >= 1 && Number(n) <= 5;
}

function priorityFromLevels(impact, urgency) {
  const sum = clampLevel(impact) + clampLevel(urgency); // 2..10
  return Math.min(5, Math.max(1, 1 + Math.round((10 - sum) / 2)));
}

// 5-step level → legacy 3-step (1 = High).
function levelToLegacy(level) {
  const l = clampLevel(level);
  if (l >= 4) return 1;
  if (l === 3) return 2;
  return 3;
}

// Legacy 3-step → 5-step level (for tickets that predate the sliders).
function legacyToLevel(legacy) {
  return { 1: 4, 2: 3, 3: 2 }[Number(legacy)] || 3;
}

module.exports = { isLevel, priorityFromLevels, levelToLegacy, legacyToLevel };

/**
 * @jest-environment node
 */
// Tie-averaged base points for Actor/Actress (update-entertainment.js).
// Pure function, no network or database.

const { assignRankPoints } = require('../../api/_lib/scoring');
const assignBasePointsWithTiebreaker = (rows, n) => assignRankPoints(rows, n, { metricKey: 'totalScore', pointsKey: 'base' });

describe('assignBasePointsWithTiebreaker (update-entertainment.js)', () => {
  test('no ties: 12 → 1 by rank', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ totalScore: 1000 - i * 10 }));
    const out = assignBasePointsWithTiebreaker(rows, 12);
    expect(out.map((r) => r.base)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(out.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  test('tied totalScore shares the average of its slots and the first slot as rank', () => {
    const out = assignBasePointsWithTiebreaker([
      { name: 'a', totalScore: 900 },
      { name: 'b', totalScore: 500 },
      { name: 'c', totalScore: 500 },
      { name: 'd', totalScore: 500 },
      { name: 'e', totalScore: 100 },
      { name: 'f', totalScore: 0 },
      { name: 'g', totalScore: 0 },
    ], 12);
    expect(out.map((r) => [r.name, r.base, r.rank])).toEqual([
      ['a', 12, 1],
      ['b', 10, 2], ['c', 10, 2], ['d', 10, 2], // (11+10+9)/3
      ['e', 8, 5],
      ['f', 6.5, 6], ['g', 6.5, 6], // (7+6)/2
    ]);
    // Tie averaging never changes the total handed out.
    expect(out.reduce((s, r) => s + r.base, 0)).toBe(12 + 11 + 10 + 9 + 8 + 7 + 6);
  });

  test('empty input returns empty', () => {
    expect(assignBasePointsWithTiebreaker([], 12)).toEqual([]);
  });
});

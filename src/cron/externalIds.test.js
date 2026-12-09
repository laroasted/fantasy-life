/**
 * @jest-environment node
 */
// api/_lib/externalIds.js: the shared "stored external id" helpers the
// scoring crons use (roadmap 6b).

const {
  isMissingExternalColumnError,
  selectPicks,
  storedIdFor,
  normalizeName,
  namesAgree,
  createBackfiller,
} = require('../../api/_lib/externalIds');

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// Records every query; `respond(call)` decides each one's result.
function fakeSupabase(respond) {
  const calls = [];
  return {
    calls,
    from(table) {
      const call = { table, select: null, update: null, filters: [] };
      calls.push(call);
      const q = {
        select(cols) { if (call.select === null) call.select = cols; return q; },
        update(obj) { call.update = obj; return q; },
        eq(col, val) { call.filters.push(['eq', col, val]); return q; },
        is(col, val) { call.filters.push(['is', col, val]); return q; },
        then(resolve, reject) { return Promise.resolve(respond(call)).then(resolve, reject); },
      };
      return q;
    },
  };
}

const MISSING = { code: '42703', message: 'column picks.external_id does not exist' };

describe('isMissingExternalColumnError', () => {
  test('recognizes the PostgREST/Postgres unknown-column errors for these columns only', () => {
    expect(isMissingExternalColumnError(MISSING)).toBe(true);
    expect(isMissingExternalColumnError({ code: 'PGRST204', message: "Could not find the 'external_source' column of 'picks' in the schema cache" })).toBe(true);
    expect(isMissingExternalColumnError({ code: '42703', message: 'column picks.metric does not exist' })).toBe(false);
    expect(isMissingExternalColumnError({ message: 'permission denied' })).toBe(false);
    expect(isMissingExternalColumnError(null)).toBe(false);
  });
});

describe('selectPicks', () => {
  const filters = (q) => q.eq('season_year', 2026).eq('category', 'MLS');

  test('reads the new columns when they exist', async () => {
    const db = fakeSupabase(() => ({ data: [{ id: 1, external_id: '9' }], error: null }));
    const out = await selectPicks(db, 'id, pick', filters);
    expect(out).toEqual({ data: [{ id: 1, external_id: '9' }], error: null, hasExternalColumns: true });
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].select).toBe('id, pick, external_id, external_source');
    expect(db.calls[0].filters).toEqual([['eq', 'season_year', 2026], ['eq', 'category', 'MLS']]);
  });

  test('retries with the old columns when phase26 is missing', async () => {
    const db = fakeSupabase((call) => (/external_id/.test(call.select) ? { data: null, error: MISSING } : { data: [{ id: 1 }], error: null }));
    const out = await selectPicks(db, 'id, pick', filters);
    expect(out).toEqual({ data: [{ id: 1 }], error: null, hasExternalColumns: false });
    expect(db.calls.map((c) => c.select)).toEqual(['id, pick, external_id, external_source', 'id, pick']);
    expect(db.calls[1].filters).toEqual(db.calls[0].filters);
  });

  test('any other error is passed through without a retry', async () => {
    const db = fakeSupabase(() => ({ data: null, error: { message: 'timeout' } }));
    const out = await selectPicks(db, 'id', filters);
    expect(out.error).toEqual({ message: 'timeout' });
    expect(out.hasExternalColumns).toBe(false);
    expect(db.calls).toHaveLength(1);
  });
});

describe('storedIdFor / namesAgree', () => {
  test('only returns an id from the expected source', () => {
    expect(storedIdFor({ external_id: ' 42 ', external_source: 'espn_team' }, 'espn_team')).toBe('42');
    expect(storedIdFor({ external_id: '42', external_source: 'ticker' }, 'espn_team')).toBeNull();
    expect(storedIdFor({ external_id: '', external_source: 'espn_team' }, 'espn_team')).toBeNull();
    expect(storedIdFor({ pick: 'x' }, 'espn_team')).toBeNull();
  });

  test('normalizes case, accents, punctuation and "&"', () => {
    expect(normalizeName('  CF Montréal ')).toBe('cf montreal');
    expect(normalizeName('Texas A&M')).toBe('texas a and m');
    expect(normalizeName("D'Angelo  Russell")).toBe('d angelo russell');
  });

  test('agreement is equality after normalizing, never a substring', () => {
    expect(namesAgree('Beyonce', ['Beyoncé'])).toBe(true);
    expect(namesAgree('Elliot Page', ['Ellen Page', 'Elliot Page'])).toBe(true);
    expect(namesAgree('Texas', ['Texas Tech Red Raiders'])).toBe(false);
    expect(namesAgree('Zendaya', ['Zendaya Coleman'])).toBe(false);
    expect(namesAgree('', [''])).toBe(false);
  });
});

describe('createBackfiller', () => {
  test('conditional on a null id, never overwrites, counts writes', async () => {
    const db = fakeSupabase(() => ({ data: [{ id: 7 }], error: null }));
    const b = createBackfiller(db, { job: 't' });
    expect(await b.backfill({ id: 7, pick: 'LAFC', external_id: null }, 18966, 'espn_team')).toBe(true);
    expect(db.calls[0].update).toEqual({ external_id: '18966', external_source: 'espn_team' });
    expect(db.calls[0].filters).toEqual([['eq', 'id', 7], ['is', 'external_id', null]]);
    expect(await b.backfill({ id: 8, pick: 'X', external_id: '5' }, 6, 'espn_team')).toBe(false);
    expect(db.calls).toHaveLength(1);
    expect(b.count()).toBe(1);
  });

  test('zero rows updated (someone set it first) is not an error', async () => {
    const db = fakeSupabase(() => ({ data: [], error: null }));
    const b = createBackfiller(db);
    expect(await b.backfill({ id: 7, pick: 'LAFC' }, 1, 'espn_team')).toBe(false);
    expect(b.count()).toBe(0);
  });

  test('stops after a missing-column error; disabled when the columns were not read', async () => {
    const db = fakeSupabase(() => ({ data: null, error: MISSING }));
    const b = createBackfiller(db);
    expect(await b.backfill({ id: 1, pick: 'A' }, 1, 'espn_team')).toBe(false);
    expect(await b.backfill({ id: 2, pick: 'B' }, 2, 'espn_team')).toBe(false);
    expect(db.calls).toHaveLength(1);

    const off = fakeSupabase(() => { throw new Error('should not be called'); });
    expect(await createBackfiller(off, { enabled: false }).backfill({ id: 1, pick: 'A' }, 1, 'espn_team')).toBe(false);
    expect(off.calls).toHaveLength(0);
  });

  test('a thrown query never escapes', async () => {
    const db = { from() { throw new Error('boom'); } };
    await expect(createBackfiller(db).backfill({ id: 1, pick: 'A' }, 1, 'espn_team')).resolves.toBe(false);
  });
});

/**
 * @jest-environment node
 */
// Per-job cooldowns for manual Refresh (roadmap 2d): api/_lib/refreshCooldowns.js
// and how api/refresh-all.js applies them.

const {
  JOB_MIN_INTERVAL_MS,
  decideCooldown,
  isNoDataRun,
  getLastFreshDataRun,
  checkJobCooldowns,
} = require("../../api/_lib/refreshCooldowns");

const NOW = Date.parse("2026-12-09T12:00:00Z");
const MIN = 60 * 1000;
const ago = (ms) => new Date(NOW - ms).toISOString();

describe("decideCooldown", () => {
  test("no previous run means run", () => {
    expect(decideCooldown("update-sports", null, NOW)).toEqual({ run: true });
  });

  test("job without an interval always runs", () => {
    expect(decideCooldown("snapshot-scores", { started_at: ago(1000) }, NOW)).toEqual({ run: true });
  });

  test("unparseable started_at fails open", () => {
    expect(decideCooldown("update-sports", { started_at: "garbage" }, NOW)).toEqual({ run: true });
  });

  test("inside the interval: skipped with reason and next eligible time", () => {
    const d = decideCooldown("update-sports", { started_at: ago(4 * MIN), trigger: "schedule" }, NOW);
    expect(d).toEqual({
      run: false,
      reason: "cooldown",
      last_run_at: ago(4 * MIN),
      last_run_trigger: "schedule",
      min_interval_minutes: 10,
      next_eligible_at: new Date(NOW + 6 * MIN).toISOString(),
    });
  });

  test("exactly at the interval runs", () => {
    expect(decideCooldown("update-sports", { started_at: ago(10 * MIN) }, NOW)).toEqual({ run: true });
  });

  test("intervals match the roadmap", () => {
    expect(JOB_MIN_INTERVAL_MS["update-entertainment"]).toBe(24 * 60 * MIN);
    expect(JOB_MIN_INTERVAL_MS["update-billboard"]).toBe(24 * 60 * MIN);
    expect(JOB_MIN_INTERVAL_MS["update-country"]).toBe(7 * 24 * 60 * MIN);
    ["update-sports", "update-college", "update-stocks", "update-events"].forEach((job) => {
      expect(JOB_MIN_INTERVAL_MS[job]).toBe(10 * MIN);
    });
  });

  test("a scheduled run counts the same as a manual one", () => {
    const sched = decideCooldown("update-billboard", { started_at: ago(60 * MIN), trigger: "schedule" }, NOW);
    const manual = decideCooldown("update-billboard", { started_at: ago(60 * MIN), trigger: "manual_refresh" }, NOW);
    expect(sched.run).toBe(false);
    expect(manual.run).toBe(false);
  });
});

describe("checkJobCooldowns (fail open)", () => {
  const jobs = ["update-sports", "update-country"];

  test("no Supabase client: everything runs", async () => {
    const d = await checkJobCooldowns(null, jobs, { now: NOW });
    expect(d).toEqual({ "update-sports": { run: true }, "update-country": { run: true } });
  });

  test("looks up each job's last run", async () => {
    const lookup = jest.fn(async (db, job) => (job === "update-country" ? { started_at: ago(60 * MIN) } : null));
    const d = await checkJobCooldowns({}, jobs, { now: NOW, getLastRun: lookup });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(d["update-sports"]).toEqual({ run: true });
    expect(d["update-country"].run).toBe(false);
  });

  test("a lookup that throws runs that job, others still apply", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const lookup = async (db, job) => {
      if (job === "update-sports") throw new Error("boom");
      return { started_at: ago(MIN) };
    };
    const d = await checkJobCooldowns({}, jobs, { now: NOW, getLastRun: lookup });
    expect(d["update-sports"]).toEqual({ run: true });
    expect(d["update-country"].run).toBe(false);
    spy.mockRestore();
  });

  test("a slow log means every job runs", async () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const lookup = (db, job) =>
      job === "update-sports" ? new Promise(() => {}) : Promise.resolve({ started_at: ago(MIN) });
    const d = await checkJobCooldowns({}, jobs, { now: NOW, budgetMs: 20, getLastRun: lookup });
    expect(d).toEqual({ "update-sports": { run: true }, "update-country": { run: true } });
    spy.mockRestore();
  });

  test("missing cron_runs table (real lookup) runs everything", async () => {
    // getLastFreshDataRun turns a query error into null.
    const q = {
      select: () => q, eq: () => q, order: () => q, limit: () => q,
      then: (resolve) => resolve({ data: null, error: { code: "42P01", message: 'relation "cron_runs" does not exist' } }),
    };
    const supabase = { from: () => q };
    const d = await checkJobCooldowns(supabase, jobs, { now: NOW });
    expect(d).toEqual({ "update-sports": { run: true }, "update-country": { run: true } });
  });
});

describe("no-data runs don't start a cooldown", () => {
  // Exact messages the crons return with HTTP 200 when they got nothing.
  test("matches the crons' own no-data messages", () => {
    expect(isNoDataRun("update-country", { summary: { message: "IMF live fetch failed and no cached gdp_forecasts found on season 2026" } })).toBe(true);
    expect(isNoDataRun("update-stocks", { summary: { message: "No prices fetched, existing scores preserved" } })).toBe(true);
    expect(isNoDataRun("update-billboard", { summary: { message: "No chart data cached yet" } })).toBe(true);
    expect(isNoDataRun("update-country", { summary: { message: "done" } })).toBe(false);
    expect(isNoDataRun("update-country", { summary: null })).toBe(false);
    expect(isNoDataRun("update-sports", { summary: { message: "No prices fetched" } })).toBe(false);
  });

  test("getLastFreshDataRun skips past a no-data row to the last real one", async () => {
    const rows = [
      { started_at: ago(MIN), summary: { message: "IMF live fetch failed and no cached gdp_forecasts found on season 2026" } },
      { started_at: ago(30 * 24 * 60 * MIN), summary: { message: "Country update complete" } },
    ];
    const q = { select: () => q, eq: () => q, order: () => q, limit: () => q, then: (resolve) => resolve({ data: rows, error: null }) };
    const row = await getLastFreshDataRun({ from: () => q }, "update-country");
    expect(row).toBe(rows[1]);
    expect(decideCooldown("update-country", row, NOW)).toEqual({ run: true });
  });

  test("only no-data rows: runs", async () => {
    const rows = [{ started_at: ago(MIN), summary: { message: "No chart data cached yet" } }];
    const q = { select: () => q, eq: () => q, order: () => q, limit: () => q, then: (resolve) => resolve({ data: rows, error: null }) };
    expect(await getLastFreshDataRun({ from: () => q }, "update-billboard")).toBeNull();
  });
});

describe("api/refresh-all.js with per-job cooldowns", () => {
  const JOB_FILES = {
    "update-sports": "../../api/cron/update-sports",
    "update-college": "../../api/cron/update-college",
    "update-stocks": "../../api/cron/update-stocks",
    "update-entertainment": "../../api/cron/update-entertainment",
    "update-billboard": "../../api/cron/update-billboard",
    "update-events": "../../api/cron/update-events",
    "update-country": "../../api/cron/update-country",
    "snapshot-scores": "../../api/cron/snapshot-scores",
  };

  let handler, ran, lastRuns, lookupError;

  function loadHandler() {
    jest.resetModules();
    process.env.SUPABASE_SERVICE_KEY = "test-key";
    process.env.CRON_SECRET = "secret";
    ran = [];
    Object.keys(JOB_FILES).forEach((job) => {
      jest.doMock(JOB_FILES[job], () => async (req, res) => {
        ran.push(job);
        return res.status(200).json({ message: job + " done" });
      });
    });
    // seasons UPDATE (global slot) always claims; cron_runs reads return lastRuns.
    jest.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from(table) {
          const state = { table, job: null };
          const q = {
            update: () => q, select: () => q, or: () => q, order: () => q, limit: () => q,
            eq(col, val) { if (col === "job") state.job = val; return q; },
            then(resolve) {
              if (table === "seasons") return resolve({ data: [{ year: 2026 }], error: null });
              if (lookupError) return resolve({ data: null, error: lookupError });
              const row = lastRuns[state.job];
              return resolve({ data: row ? [row] : [], error: null });
            },
          };
          return q;
        },
      }),
    }));
    handler = require("../../api/refresh-all");
  }

  async function call() {
    const res = { code: null, body: null, status(c) { res.code = c; return res; }, json(b) { res.body = b; return res; } };
    await handler({ method: "POST", headers: {} }, res);
    return res.body;
  }

  afterEach(() => {
    jest.dontMock("@supabase/supabase-js");
    Object.values(JOB_FILES).forEach((f) => jest.dontMock(f));
    delete process.env.SUPABASE_SERVICE_KEY;
    delete process.env.CRON_SECRET;
    lookupError = null;
  });

  test("empty log: every job runs, then snapshot", async () => {
    lastRuns = {};
    loadHandler();
    const body = await call();
    expect(ran).toHaveLength(8);
    expect(ran[ran.length - 1]).toBe("snapshot-scores");
    expect(body.success).toBe(true);
    expect(body.jobs_skipped).toBe(0);
  });

  test("recent runs are skipped with reason and next eligible time; the rest run", async () => {
    const now = Date.now();
    lastRuns = {
      "update-entertainment": { started_at: new Date(now - 60 * MIN).toISOString(), trigger: "schedule" },
      "update-country": { started_at: new Date(now - 2 * 24 * 60 * MIN).toISOString(), trigger: "manual_refresh" },
      "update-sports": { started_at: new Date(now - 30 * MIN).toISOString(), trigger: "manual_refresh" },
    };
    loadHandler();
    const body = await call();
    expect(ran).not.toContain("update-entertainment");
    expect(ran).not.toContain("update-country");
    expect(ran).toContain("update-sports");
    expect(ran).toContain("snapshot-scores");
    const ent = body.jobs.find((j) => j.name === "entertainment");
    expect(ent).toMatchObject({ ok: true, skipped: true, reason: "cooldown", last_run_trigger: "schedule", min_interval_minutes: 1440 });
    expect(Date.parse(ent.next_eligible_at)).toBeGreaterThan(now);
    expect(body.jobs_skipped).toBe(2);
    expect(body.success).toBe(true);
    expect(body.skipped).toBe(false);
  });

  test("everything recent: no jobs run and snapshot is skipped too", async () => {
    const recent = { started_at: new Date().toISOString(), trigger: "manual_refresh" };
    lastRuns = {};
    Object.keys(JOB_FILES).forEach((job) => { lastRuns[job] = recent; });
    loadHandler();
    const body = await call();
    expect(ran).toEqual([]);
    expect(body.jobs.find((j) => j.name === "snapshot-scores")).toMatchObject({ skipped: true, reason: "no_data_jobs_ran" });
    expect(body.jobs_skipped).toBe(8);
    expect(body.success).toBe(true);
  });

  test("log read error: fails open and runs everything", async () => {
    lastRuns = {};
    lookupError = { code: "PGRST205", message: "Could not find the table 'public.cron_runs' in the schema cache" };
    loadHandler();
    const body = await call();
    expect(ran).toHaveLength(8);
    expect(body.jobs_skipped).toBe(0);
  });
});

// All-time standings, champions and records from finished seasons.
import { useState, useEffect, useCallback } from "react";
import { AlertTriangle, Trophy, Users, Award, ChevronDown, ChevronRight } from "lucide-react";
import { Skeleton } from "./Badges";
import StatusCard from "./StatusCard";
import { fetchLeagueHistory } from "../utils/leagueHistory";
import { MEMBER_COLORS } from "../constants/members";
import { theme, cardStyle, space, type } from "../constants/theme";

const num = (n) => String(Math.round(n * 10) / 10);
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;

function Name({ id, children }) {
  return <span style={{ fontWeight: 700, color: MEMBER_COLORS[id] || theme.txt }}>{children}</span>;
}

function Card({ icon: Icon, title, children }) {
  return (
    <section style={{ ...cardStyle, marginBottom: space.md }}>
      <h3 style={{ margin: `0 0 ${space.sm}px`, fontSize: type.md, display: "flex", alignItems: "center", gap: space.sm }}>
        <Icon size={16} color={theme.acc} /> {title}
      </h3>
      {children}
    </section>
  );
}

function Record({ label, record, value, detail }) {
  if (!record) return null;
  const shown = record.holders.slice(0, 3);
  const more = record.holders.length - shown.length;
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: space.md, padding: `${space.sm}px 0`, borderTop: `1px solid ${theme.bdr}` }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: type.sm, color: theme.dim }}>{label}</div>
        {shown.map((h, i) => (
          <div key={i} style={{ fontSize: type.base }}><Name id={h.id}>{h.name}</Name> <span style={{ color: theme.dim }}>{detail(h)}</span></div>
        ))}
        {more > 0 && <div style={{ fontSize: type.sm, color: theme.dim }}>and {more} more</div>}
      </div>
      <div style={{ fontSize: type.md, fontWeight: 800, whiteSpace: "nowrap" }}>{value(record.value)}</div>
    </div>
  );
}

export default function LeagueHistory() {
  const [state, setState] = useState({ loading: true });
  const [openYear, setOpenYear] = useState(null);
  const load = useCallback(async () => {
    setState({ loading: true });
    try {
      setState({ data: await fetchLeagueHistory() });
    } catch (e) {
      console.warn("League history failed to load:", e.message);
      setState({ error: true });
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (state.loading) return <div aria-label="Loading league history" style={{ display: "grid", gap: space.sm }}><Skeleton height={140} radius={12} /><Skeleton height={320} radius={12} /></div>;
  if (state.error) {
    return <StatusCard icon={AlertTriangle} iconColor={theme.yel} title="Couldn't load league history" action={{ label: "Try again", onClick: load }}>Check your connection.</StatusCard>;
  }
  const { seasons, allTime, records } = state.data;
  if (!seasons.length) return <StatusCard icon={Trophy} title="No finished seasons yet">History starts once a season ends.</StatusCard>;

  const th = { padding: `${space.xs}px`, fontSize: 11, fontWeight: 600, color: theme.dim, textAlign: "right" };
  const td = { padding: `${space.sm}px ${space.xs}px`, textAlign: "right", fontVariantNumeric: "tabular-nums", borderTop: `1px solid ${theme.bdr}` };
  const inYear = (h) => `in ${h.year}`;
  const pts = (v) => plural(v, "pt");
  return (
    <div>
      <Card icon={Trophy} title="Champions">
        {seasons.map((s) => {
          const open = openYear === s.year;
          return (
            <div key={s.year} style={{ borderTop: `1px solid ${theme.bdr}` }}>
              <button onClick={() => setOpenYear(open ? null : s.year)} aria-expanded={open}
                style={{ width: "100%", display: "flex", alignItems: "center", gap: space.sm, padding: `${space.sm}px 0`, background: "none", border: "none", color: theme.txt, fontSize: type.base, textAlign: "left", cursor: "pointer" }}>
                {open ? <ChevronDown size={14} color={theme.dim} /> : <ChevronRight size={14} color={theme.dim} />}
                <span style={{ color: theme.dim }}>{s.year}</span>
                <span>{s.champions.map((c, i) => <span key={c.id}>{i > 0 && " and "}<Name id={c.id}>{c.name}</Name></span>)}</span>
                <span style={{ marginLeft: "auto", fontWeight: 700 }}>{pts(s.champions[0].points)}</span>
              </button>
              {open && (
                <ol style={{ listStyle: "none", margin: `0 0 ${space.sm}px`, padding: `0 0 0 ${space.lg}px` }}>
                  {s.standings.map((m) => (
                    <li key={m.id} style={{ display: "flex", gap: space.sm, padding: "3px 0", fontSize: type.base }}>
                      <span style={{ width: 20, color: theme.dim }}>{m.rank}</span>
                      <Name id={m.id}>{m.name}</Name>
                      <span style={{ marginLeft: "auto" }}>{num(m.points)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          );
        })}
      </Card>

      <Card icon={Users} title="All-time standings">
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: type.base }}>
          <thead>
            <tr>
              <th style={{ ...th, textAlign: "left" }}>Member</th>
              <th style={th}>Titles</th><th style={th}>Seasons</th><th style={th}>Avg finish</th><th style={th}>Best</th><th style={th}>Avg pts</th>
            </tr>
          </thead>
          <tbody>
            {allTime.map((m) => (
              <tr key={m.id}>
                <td style={{ ...td, textAlign: "left" }}><Name id={m.id}>{m.name}</Name></td>
                <td style={{ ...td, fontWeight: 800, color: m.titles.length ? theme.acc : theme.dim }}>{m.titles.length}</td>
                <td style={td}>{m.seasons}</td>
                <td style={td}>{num(m.avgFinish)}</td>
                <td style={td}>{ordinal(m.bestFinish)}</td>
                <td style={td}>{num(m.avgPoints)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card icon={Award} title="Record book">
        <Record label="Highest season score" record={records.highest} value={pts} detail={inYear} />
        <Record label="Lowest season score" record={records.lowest} value={pts} detail={inYear} />
        <Record label="Biggest win" record={records.biggestMargin} value={(v) => "by " + pts(v)} detail={inYear} />
        <Record label="Closest win" record={records.closest} value={(v) => (v ? "by " + pts(v) : "Tie")} detail={inYear} />
        <Record label="Most categories won in a season" record={records.mostWins} value={num} detail={inYear} />
        <Record label="Best pick" record={records.bestPick} value={pts} detail={(h) => `${h.pick}, ${h.category} ${h.year}`} />
      </Card>
      <p style={{ fontSize: type.sm, color: theme.dim, textAlign: "center", margin: 0 }}>
        Finished seasons only. Seasons with more members have more points available.
      </p>
    </div>
  );
}

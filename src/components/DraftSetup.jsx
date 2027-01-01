// The Draft tab before a draft starts. Members see one thing, the box for
// their own guess. The commissioner also gets the roster, who's ready, the
// guessing round and the resulting order.
import { useState, useEffect, useCallback, useRef } from "react";
import { Target, Users, Shuffle, Trophy, Rocket, ChevronUp, ChevronDown, Search } from "lucide-react";
import { MEMBER_COLORS, NEW_MEMBER_COLORS, DRAFT_MEMBERS } from "../constants/members";
import { theme, cardStyle, inputStyle, buttonStyle, space, type } from "../constants/theme";
import { fetchDraftGuessing, openDraftGuessing, updateDraftGuessing, submitDraftGuess } from "../utils/storage";
import { parseCount, orderByGuess, tiedIds, moveInOrder, guessErrorText } from "../utils/draftGuess";
import { track, EVENTS } from "../utils/analytics";
import StatusCard from "./StatusCard";
import SavedDrafts from "./SavedDrafts";
import { LeagueReadiness } from "./DraftReadiness";

const card = { ...cardStyle, marginBottom: space.md };
const quiet = { ...buttonStyle(theme.srf), border: `1px solid ${theme.bdr}` };
const h3 = { margin: `0 0 ${space.sm}px`, fontSize: 16, display: "flex", alignItems: "center", gap: space.sm };
const note = { color: theme.dim, fontSize: type.base, margin: `0 0 ${space.sm}px`, lineHeight: 1.5 };
const fmt = (n) => Number(n).toLocaleString("en-US");

const ErrorLine = ({ children }) => (children ? <div role="alert" style={{ color: theme.red, fontSize: type.base, marginTop: space.sm }}>{children}</div> : null);

function GuessBox({ label, saved, onSave }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    const guess = parseCount(text);
    if (guess === null) { setError("Enter a whole number."); return; }
    setBusy(true); setError("");
    const problem = await onSave(guess);
    setBusy(false);
    if (problem) setError(problem); else setText("");
  };
  return (
    <div>
      <div style={{ display: "flex", gap: space.sm }}>
        <input aria-label={label} value={text} onChange={(e) => setText(e.target.value)} inputMode="numeric"
          placeholder={saved == null ? "e.g. 1,200,000" : "Change your guess"} style={{ ...inputStyle, flex: 1, minWidth: 0 }}
          onKeyDown={(e) => { if (e.key === "Enter") save(); }} />
        <button onClick={save} disabled={busy || !text.trim()} style={{ ...buttonStyle(theme.grn), opacity: busy || !text.trim() ? 0.5 : 1 }}>
          {busy ? "Saving…" : saved == null ? "Submit" : "Update"}
        </button>
      </div>
      <ErrorLine>{error}</ErrorLine>
    </div>
  );
}

// What every member sees, the commissioner included.
function MyGuess({ round, memberId, reload }) {
  const mine = round.my_guess;
  const save = async (guess) => {
    const { error } = await submitDraftGuess(guess);
    if (error) return guessErrorText(error);
    track(EVENTS.DRAFT_GUESS_SUBMITTED, { is_change: mine != null });
    await reload();
    return null;
  };
  return (
    <div style={{ ...card, border: `2px solid ${round.status === "open" && mine == null && memberId ? theme.grn : theme.bdr}` }}>
      <h3 style={h3}><Search size={16} /> Your guess</h3>
      <p style={note}>How many Google results for:</p>
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: space.md, overflowWrap: "anywhere" }}>{round.phrase}</div>
      {mine != null && <p style={{ ...note, color: theme.txt }}>Your guess is in: <b style={{ color: theme.grn }}>{fmt(mine)}</b></p>}
      {round.status === "closed" ? <p style={{ ...note, margin: 0 }}>Guessing is closed. The draft will open here when the commissioner starts it.</p>
        : memberId && <GuessBox label="Your guess" saved={mine} onSave={save} />}
      {round.status === "open" && <p style={{ ...note, margin: `${space.sm}px 0 0` }}>
        {round.submitted.length} {round.submitted.length === 1 ? "guess" : "guesses"} in so far. {memberId ? "You can change yours until guessing closes." : ""}
      </p>}
    </div>
  );
}

function Roster({ members, setMembers }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const add = () => {
    const id = name.trim().toLowerCase().replace(/\s+/g, "_");
    if (!id || members.some((m) => m.id === id)) return;
    const known = DRAFT_MEMBERS.find((m) => m.id === id);
    track(EVENTS.DRAFT_MEMBER_ADDED, { member_count_after: members.length + 1 });
    setMembers([...members, known ? { id, name: known.name, full: known.full } : { id, name: name.trim(), full: name.trim() }]);
    setName("");
  };
  const remove = (id) => {
    track(EVENTS.DRAFT_MEMBER_REMOVED, { member_count_after: members.length - 1 });
    setMembers(members.filter((m) => m.id !== id));
  };
  return (
    <div style={card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h3 style={{ ...h3, margin: 0 }}><Users size={16} /> Members ({members.length})</h3>
        <button onClick={() => setOpen(!open)} style={{ ...quiet, fontSize: 11, padding: `${space.xs}px ${space.sm}px` }}>{open ? "Close" : "Manage"}</button>
      </div>
      {open && (
        <div style={{ marginTop: space.md }}>
          {members.map((m) => (
            <div key={m.id} style={{ display: "flex", justifyContent: "space-between", padding: space.sm, borderRadius: 6, background: theme.srf, marginBottom: space.xs }}>
              <span style={{ fontWeight: 600, color: MEMBER_COLORS[m.id] }}>{m.name}</span>
              <button onClick={() => remove(m.id)} disabled={members.length <= 2}
                style={{ background: "none", border: "none", color: members.length <= 2 ? theme.dim : theme.red, cursor: members.length <= 2 ? "not-allowed" : "pointer", fontSize: 11, fontWeight: 700 }}>
                ✕ Remove
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: space.sm, marginTop: space.sm }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New member's name" style={{ ...inputStyle, flex: 1, minWidth: 0 }}
              onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
            <button onClick={add} disabled={!name.trim()} style={{ ...buttonStyle(theme.grn), opacity: name.trim() ? 1 : 0.4 }}>Add</button>
          </div>
        </div>
      )}
    </div>
  );
}

function OpenGuessing({ onOpen, replacing }) {
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState(false);
  const open = async () => { setBusy(true); await onOpen(phrase.trim()); setBusy(false); };
  return (
    <div>
      <div style={{ display: "flex", gap: space.sm }}>
        <input aria-label="Secret word or phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder="purple monkey dishwasher" style={{ ...inputStyle, flex: 1, minWidth: 0 }} />
        <button onClick={open} disabled={busy || !phrase.trim()} style={{ ...buttonStyle(theme.acc), opacity: busy || !phrase.trim() ? 0.5 : 1 }}>{busy ? "Opening…" : "Open guessing"}</button>
      </div>
      {replacing && <p style={{ ...note, margin: `${space.sm}px 0 0` }}>This clears every guess already in.</p>}
    </div>
  );
}

function CommissionerGuessing({ round, members, actualText, setActualText, onOpen, onStatus, onCalculate, reload }) {
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn) => { setError(""); const problem = await fn(); if (problem) setError(problem); return !problem; };
  const saveFor = (id) => async (guess) => {
    const { error: err } = await submitDraftGuess(guess, id);
    if (err) return guessErrorText(err);
    await reload();
    return null;
  };
  if (!round || changing) {
    return (
      <div style={card}>
        <h3 style={h3}><Search size={16} /> Draft order guessing</h3>
        <p style={note}>Enter the word you all agreed on. Everyone then sees it here and puts in their own guess.</p>
        <OpenGuessing replacing={changing} onOpen={async (p) => { if (await run(() => onOpen(p))) setChanging(false); }} />
        {changing && <button onClick={() => setChanging(false)} style={{ ...quiet, fontSize: 12, marginTop: space.sm }}>Keep the current word</button>}
        <ErrorLine>{error}</ErrorLine>
      </div>
    );
  }
  const closed = round.status === "closed";
  const has = new Set(round.submitted);
  const waiting = members.filter((m) => !has.has(m.id));
  return (
    <div style={card}>
      <h3 style={h3}><Search size={16} /> {closed ? "Guesses" : "Guessing is open"}: {members.length - waiting.length} of {members.length} in</h3>
      <p style={note}>{closed ? <>Word: <b style={{ color: theme.txt }}>{round.phrase}</b></> : "The guesses stay hidden, from you too, until you close guessing."}</p>
      {members.map((m) => (
        <div key={m.id} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm, padding: `${space.xs}px 0`, fontSize: type.base }}>
          <span style={{ fontWeight: 700, minWidth: 72, color: MEMBER_COLORS[m.id] }}>{m.name}</span>
          {has.has(m.id) ? <span style={{ color: closed ? theme.txt : theme.grn }}>{closed ? fmt(round.guesses[m.id]) : "In"}</span>
            : closed ? <div style={{ flex: "1 1 200px" }}><GuessBox label={"Guess for " + m.name} saved={null} onSave={saveFor(m.id)} /></div>
              : <span style={{ color: theme.yel }}>Waiting</span>}
        </div>
      ))}
      {closed && (
        <div style={{ marginTop: space.md }}>
          <label style={{ display: "block", fontSize: type.base, fontWeight: 600, color: theme.mut, marginBottom: space.sm }}>
            Actual Google results
            <input value={actualText} onChange={(e) => setActualText(e.target.value)} inputMode="numeric" placeholder="e.g. 1,234,567" style={{ ...inputStyle, width: "100%", marginTop: space.xs }} />
          </label>
          <button onClick={() => run(onCalculate)} disabled={parseCount(actualText) === null}
            style={{ ...buttonStyle(), width: "100%", opacity: parseCount(actualText) === null ? 0.5 : 1 }}>Calculate draft order</button>
        </div>
      )}
      <div style={{ display: "flex", gap: space.sm, marginTop: space.md, flexWrap: "wrap" }}>
        <button onClick={() => run(() => onStatus(closed ? "open" : "closed"))} style={closed ? { ...quiet, fontSize: 12 } : buttonStyle(theme.acc)}>
          {closed ? "Reopen guessing" : waiting.length > 0 ? `Close guessing (${waiting.length} missing)` : "Close guessing and see them"}
        </button>
        <button onClick={() => setChanging(true)} style={{ ...quiet, fontSize: 12 }}>Change the word</button>
      </div>
      <ErrorLine>{error}</ErrorLine>
    </div>
  );
}

function OrderList({ order, calculated, onMove }) {
  const ties = tiedIds(order);
  const arrow = (i, by, Icon, label, off) => (
    <button onClick={() => onMove(i, by)} disabled={off} aria-label={label}
      style={{ ...quiet, padding: 6, lineHeight: 0, opacity: off ? 0.3 : 1 }}><Icon size={16} /></button>
  );
  return order.map((m, i) => {
    const was = calculated.indexOf(m.id);
    return (
      <div key={m.id} style={{ display: "flex", alignItems: "center", gap: space.sm, padding: space.sm, borderRadius: 8,
        background: i === 0 ? "rgba(234,179,8,0.1)" : theme.srf, marginBottom: space.xs }}>
        <span style={{ fontSize: 18, fontWeight: 800, color: i === 0 ? theme.yel : theme.dim, minWidth: 34 }}>#{i + 1}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, color: MEMBER_COLORS[m.id] }}>{m.name}</div>
          {m.guess !== undefined && <div style={{ fontSize: 11, color: theme.dim }}>
            {m.guess === null ? "No guess" : `Guessed ${fmt(m.guess)}, off by ${fmt(m.diff)}`}
            {ties.has(m.id) && m.guess !== null && <b style={{ color: theme.yel }}> · Tied</b>}
            {was !== -1 && was !== i && <b style={{ color: theme.acc }}> · Was #{was + 1}</b>}
          </div>}
        </div>
        {arrow(i, -1, ChevronUp, `Move ${m.name} up`, i === 0)}
        {arrow(i, 1, ChevronDown, `Move ${m.name} down`, i === order.length - 1)}
      </div>
    );
  });
}

export default function DraftSetup({ isCommissioner, memberId, signedIn, seasonName, currentSeasonYear, startingMembers, onStart, onRestore, myReadiness }) {
  const [round, setRound] = useState(undefined);
  const [loadError, setLoadError] = useState("");
  const [members, setMembersState] = useState(startingMembers);
  const [order, setOrder] = useState([]);
  const [calculated, setCalculated] = useState([]); // ids as worked out, before any moves
  const [actualText, setActualText] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const seededRef = useRef(false);
  const savingRef = useRef(Promise.resolve());
  const [saveError, setSaveError] = useState("");

  members.forEach((m, i) => { if (!MEMBER_COLORS[m.id]) MEMBER_COLORS[m.id] = NEW_MEMBER_COLORS[i % NEW_MEMBER_COLORS.length]; });

  // Last year's round is over once that season is running.
  const load = useCallback(async () => {
    const { data, error } = await fetchDraftGuessing();
    setLoadError(guessErrorText(error));
    if (error) {
      // Not set up in the database yet: only the commissioner can act on that.
      if (error.code === "PGRST202") setRound(null);
      return;
    }
    setRound(data && !(parseInt(data.season_name, 10) <= currentSeasonYear) ? data : null);
  }, [currentSeasonYear]);
  useEffect(() => {
    load();
    const id = setInterval(() => { if (document.visibilityState === "visible") load(); }, 5000);
    return () => clearInterval(id);
  }, [load, signedIn, memberId, isCommissioner]);

  // Picks up where the commissioner left off after a refresh.
  const saved = round && round.data;
  useEffect(() => {
    if (!saved || seededRef.current) return;
    seededRef.current = true;
    if (saved.members) setMembersState(saved.members);
    if (saved.order) { setOrder(saved.order); setCalculated(saved.calculated || []); }
    if (saved.actual != null) setActualText(fmt(saved.actual));
  }, [saved]);

  const keep = (patch) => {
    if (!round) return Promise.resolve({});
    const data = { members, order, calculated, actual: parseCount(actualText), ...patch };
    // One at a time, so quick taps on the arrows can't be saved out of order.
    savingRef.current = savingRef.current.then(() => updateDraftGuessing(null, data), () => updateDraftGuessing(null, data));
    return savingRef.current;
  };
  const applyOrder = async (next, ids) => {
    setOrder(next); setCalculated(ids);
    const { error } = await keep({ order: next, calculated: ids });
    setSaveError(guessErrorText(error));
    return null;
  };
  const setMembers = (next) => {
    setMembersState(next);
    const nextOrder = order.filter((m) => next.some((n) => n.id === m.id));
    // Someone added after the order was set goes last, never missing.
    if (order.length > 0) next.forEach((n) => { if (!nextOrder.some((m) => m.id === n.id)) nextOrder.push({ ...n, guess: null, diff: null }); });
    setOrder(nextOrder);
    keep({ members: next, order: nextOrder });
  };
  const openRound = async (phrase) => {
    const { error } = await openDraftGuessing(seasonName, phrase, { members });
    if (error) return guessErrorText(error);
    track(EVENTS.DRAFT_GUESSING_TOGGLED, { is_open: true, member_count: members.length });
    seededRef.current = true;
    setOrder([]); setCalculated([]); setActualText("");
    await load();
    return null;
  };
  const setStatus = async (status) => {
    const { error } = await updateDraftGuessing(status, null);
    if (error) return guessErrorText(error);
    track(EVENTS.DRAFT_GUESSING_TOGGLED, { is_open: status === "open", member_count: members.length });
    await load();
    return null;
  };
  const calculate = () => {
    const next = orderByGuess(members, round.guesses || {}, parseCount(actualText));
    track(EVENTS.DRAFT_ORDER_GENERATED, { method: "guess", member_count: next.length });
    return applyOrder(next, next.map((m) => m.id));
  };
  const randomize = () => {
    const next = members.map((m) => ({ id: m.id, name: m.name, full: m.full }));
    for (let i = next.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [next[i], next[j]] = [next[j], next[i]]; }
    track(EVENTS.DRAFT_ORDER_GENERATED, { method: "random", member_count: next.length });
    applyOrder(next, []);
  };
  const move = (i, by) => {
    track(EVENTS.DRAFT_ORDER_ADJUSTED, { from_slot: i + 1, to_slot: i + 1 + by });
    applyOrder(moveInOrder(order, i, by), calculated);
  };
  const start = async () => {
    setStarting(true); setStartError("");
    const problem = await onStart(order);
    if (problem) { setStartError(problem); setStarting(false); }
  };

  return (
    <div style={{ maxWidth: 600, margin: "0 auto" }}>
      <div style={{ marginBottom: space.md }}>
        <StatusCard icon={Target} iconSize={40} iconColor={theme.acc} headingLevel={2} title={`${seasonName} Draft`} maxWidth="100%" padding={space.lg}>
          {isCommissioner ? "Collect guesses, set the order, then start." : "Guess the search results to set the draft order. The draft opens here when it starts."}
        </StatusCard>
      </div>
      {myReadiness}
      <SavedDrafts isCommissioner={isCommissioner} currentSeasonYear={currentSeasonYear} onRestore={onRestore} />
      {round && (signedIn || round.status === "open") && <MyGuess round={round} memberId={memberId} reload={load} />}
      {round === null && !isCommissioner && (
        <div style={{ ...card, textAlign: "center", color: theme.dim, fontSize: type.base }}>Guessing hasn't opened yet. The word will show up here.</div>
      )}
      {loadError && (isCommissioner || round === undefined) && <div style={card}><ErrorLine>{loadError}</ErrorLine></div>}
      {isCommissioner && (
        <>
          <Roster members={members} setMembers={setMembers} />
          <LeagueReadiness members={members} />
          {/* Not until we know whether a round exists: opening one clears its guesses. */}
          {round !== undefined && (
            <CommissionerGuessing round={round} members={members} actualText={actualText} setActualText={setActualText}
              onOpen={openRound} onStatus={setStatus} onCalculate={calculate} reload={load} />
          )}
          <button onClick={randomize} style={{ ...quiet, width: "100%", color: theme.dim, marginBottom: space.md,
            display: "flex", alignItems: "center", justifyContent: "center", gap: space.sm }}>
            <Shuffle size={14} /> Or randomize the order
          </button>
          {order.length > 0 && (
            <div style={card}>
              <h3 style={h3}><Trophy size={16} color={theme.yel} /> Draft order (snake)</h3>
              <p style={note}>Use the arrows for any agreed handicaps.</p>
              <OrderList order={order} calculated={calculated} onMove={move} />
              <button onClick={start} disabled={starting || order.length < 2}
                style={{ ...buttonStyle(theme.grn), width: "100%", padding: space.md, fontSize: 16, marginTop: space.sm,
                  display: "flex", alignItems: "center", justifyContent: "center", gap: space.sm, opacity: starting ? 0.7 : 1 }}>
                <Rocket size={16} /> {starting ? "Starting…" : "Start draft"}
              </button>
              <ErrorLine>{startError}</ErrorLine>
              <ErrorLine>{saveError && `This order isn't saved yet: ${saveError}`}</ErrorLine>
            </div>
          )}
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { api, session, setUnauthorizedHandler, type Answer, type Doc, type Excluded, type Rubric, type Score,
  type Stats, type User } from "./api";

type Tab = "documents" | "ask" | "shortlist" | "stats";

const DEFAULT_RUBRIC: Rubric = {
  Python: 25,
  "LLMs, RAG and prompt engineering": 30,
  "REST APIs and backend (Express/FastAPI)": 25,
  "SQL and databases": 20,
};

const pretty = (id: string) => id.replace(/^(resume|jd)_/, "").replace(/_/g, " ");

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(Boolean(session.get()));

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    if (session.get()) {
      api.me().then((r) => setUser(r.user)).catch(() => session.clear()).finally(() => setChecking(false));
    }
  }, []);

  if (checking) return <div className="app"><p className="muted">Loading…</p></div>;
  if (!user) return <AuthScreen onAuth={setUser} />;
  return <Workspace user={user} onLogout={() => { session.clear(); setUser(null); }} />;
}

function AuthScreen({ onAuth }: { onAuth: (u: User) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const r = mode === "login" ? await api.login(email, password) : await api.register(name, email, password);
      session.set(r.token);
      onAuth(r.user);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="app auth">
      <header>
        <h1>HireLens</h1>
        <p className="tagline">Resume screening with cited answers and verified, weighted scores</p>
      </header>
      <form className="card authcard" onSubmit={submit}>
        <h2>{mode === "login" ? "Log in" : "Create an account"}</h2>
        {mode === "register" && (
          <input placeholder="Full name" value={name} onChange={(e) => setName(e.target.value)} required minLength={2} />
        )}
        <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        <input type="password" placeholder="Password (min 8 characters)" value={password}
               onChange={(e) => setPassword(e.target.value)} required minLength={mode === "register" ? 8 : 1}
               autoComplete={mode === "login" ? "current-password" : "new-password"} />
        {error && <p className="error">{error}</p>}
        <button disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Log in" : "Sign up"}</button>
        <button type="button" className="link plain" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}>
          {mode === "login" ? "New here? Create an account" : "Already have an account? Log in"}
        </button>
      </form>
    </div>
  );
}

function Workspace({ user, onLogout }: { user: User; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>("documents");
  const [docs, setDocs] = useState<Doc[]>([]);
  const [llmReady, setLlmReady] = useState<boolean | null>(null);
  const [error, setError] = useState("");

  const refreshDocs = useCallback(() => api.documents().then(setDocs).catch((e) => setError(e.message)), []);

  useEffect(() => {
    refreshDocs();
    api.health().then((h) => setLlmReady(h.llm_configured)).catch(() => setError("Backend not reachable."));
  }, [refreshDocs]);

  return (
    <div className="app">
      <header className="row">
        <div className="grow">
          <h1>HireLens</h1>
          <p className="tagline">Resume screening with cited answers and verified, weighted scores</p>
        </div>
        <div className="userbox">
          <span>{user.name}</span>
          <button className="link plain" onClick={onLogout}>Log out</button>
        </div>
      </header>
      {llmReady === false && <p className="warn">LLM not configured: set LLM_API_KEY and LLM_MODEL in backend/.env</p>}
      <nav>
        {(["documents", "ask", "shortlist", "stats"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => { setTab(t); setError(""); }}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>
      {error && <p className="error">{error}</p>}
      <main>
        {tab === "documents" && <Documents docs={docs} onChange={refreshDocs} onError={setError} />}
        {tab === "ask" && <Ask onError={setError} />}
        {tab === "shortlist" && <Shortlist docs={docs.filter((d) => d.kind === "resume")} onError={setError} />}
        {tab === "stats" && <StatsView onError={setError} />}
      </main>
    </div>
  );
}

function Documents({ docs, onChange, onError }: { docs: Doc[]; onChange: () => void; onError: (m: string) => void }) {
  const [kind, setKind] = useState<"resume" | "jd">("resume");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true); setMsg(""); onError("");
    try {
      const lines: string[] = [];
      for (const f of Array.from(files)) {
        const r = await api.upload(f, kind);
        lines.push(`${f.name}: ${r.chunks} chunks (${r.added} embedded, ${r.unchanged} unchanged, ${r.deleted} removed)`);
      }
      setMsg(lines.join("\n"));
      onChange();
    } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function loadSamples() {
    setBusy(true); setMsg(""); onError("");
    try {
      const r = await api.loadSamples();
      setMsg(`Loaded ${r.loaded} sample documents (8 fictional resumes and 2 JDs).`);
      onChange();
    } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    try { await api.remove(id); onChange(); } catch (e) { onError((e as Error).message); }
  }

  return (
    <section>
      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value as "resume" | "jd")}>
          <option value="resume">Resume</option>
          <option value="jd">Job description</option>
        </select>
        <label className="upload">
          {busy ? "Indexing…" : "Upload PDFs"}
          <input type="file" accept="application/pdf" multiple disabled={busy}
                 onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
        </label>
        <button disabled={busy} onClick={loadSamples}>Load sample data</button>
      </div>
      {msg && <pre className="note">{msg}</pre>}
      <table>
        <thead><tr><th>Document</th><th>Type</th><th>Chunks</th><th /></tr></thead>
        <tbody>
          {docs.map((d) => (
            <tr key={d.doc_id}>
              <td data-label="Document">{pretty(d.doc_id)}<div className="muted">{d.doc_id}</div></td>
              <td><span className={`tag ${d.kind}`}>{d.kind}</span></td>
              <td>{d.chunks}</td>
              <td><button className="link" onClick={() => remove(d.doc_id)}>Delete</button></td>
            </tr>
          ))}
          {!docs.length && <tr><td colSpan={4} className="muted">No documents yet. Upload resumes and a JD, or load the sample data.</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function Ask({ onError }: { onError: (m: string) => void }) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<string>("resume");
  const [res, setRes] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const examples = ["Which candidates have built RAG pipelines?", "Who won a hackathon?", "What is the stipend for the AI Engineer role?"];

  async function ask(question = q) {
    if (question.trim().length < 3) return;
    setQ(question); setBusy(true); onError("");
    try { setRes(await api.ask(question, kind === "all" ? null : kind)); }
    catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section>
      <form className="row" onSubmit={(e) => { e.preventDefault(); ask(); }}>
        <input className="grow" value={q} maxLength={500} onChange={(e) => setQ(e.target.value)}
               placeholder="Ask about your candidates or job descriptions" />
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="resume">Resumes</option>
          <option value="jd">JDs</option>
          <option value="all">Both</option>
        </select>
        <button disabled={busy || q.trim().length < 3}>{busy ? "Thinking…" : "Ask"}</button>
      </form>
      <div className="examples">
        {examples.map((e) => <button key={e} className="chip" onClick={() => { if (e.includes("stipend")) setKind("all"); ask(e); }}>{e}</button>)}
      </div>
      {res && (
        <div className="card">
          <div className={res.answered ? "answer markdown-answer" : "answer notfound"}>
  <ReactMarkdown remarkPlugins={[remarkGfm]}>
    {res.answer}
  </ReactMarkdown>
</div>


          <div className="meta">{res.latency_ms} ms · {res.tokens} tokens · ${res.cost_usd.toFixed(5)}</div>
          {res.sources.length > 0 && <h3>Sources</h3>}
          {res.sources.map((s, i) => (
            <details key={i}>
              <summary>{pretty(s.doc_id)} · page {s.page} · {s.match} match · similarity {s.score}</summary>
              <p className="snippet">{s.snippet}…</p>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}

function Shortlist({ docs, onError }: { docs: Doc[]; onError: (m: string) => void }) {
  const [rubric, setRubric] = useState<Rubric>(DEFAULT_RUBRIC);
  const [newSkill, setNewSkill] = useState("");
  const [results, setResults] = useState<(Score & { keywords_matched?: string[] })[]>([]);
  const [mustHave, setMustHave] = useState("");
  const [excluded, setExcluded] = useState<Excluded[]>([]);
  const [busy, setBusy] = useState(false);
  const keywords = mustHave.split(",").map((k) => k.trim()).filter(Boolean);
  const total = Object.values(rubric).reduce((a, b) => a + b, 0);

  async function runRank() {
    setBusy(true); onError("");
    try {
      const r = await api.rank(rubric, keywords);
      setResults(r.ranking);
      setExcluded(r.excluded);
      if (r.errors.length) onError(`Some candidates failed: ${r.errors.map((e) => e.doc_id).join(", ")}`);
    } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function scoreOne(id: string) {
    setBusy(true); onError("");
    try {
      const s = await api.score(id, rubric);
      setExcluded([]);
      setResults((prev) => [...prev.filter((p) => p.doc_id !== id), s].sort((a, b) => b.weighted_score - a.weighted_score));
    } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section>
      <h3>Rubric (weights are normalised to 100%)</h3>
      {Object.entries(rubric).map(([skill, w]) => (
        <div className="row rubric" key={skill}>
          <span className="grow">{skill}</span>
          <input type="range" min={0} max={50} value={w}
                 onChange={(e) => setRubric({ ...rubric, [skill]: Number(e.target.value) })} />
          <span className="pct">{total ? Math.round((w / total) * 100) : 0}%</span>
          <button className="link" onClick={() => { const r = { ...rubric }; delete r[skill]; setRubric(r); }}>Remove</button>
        </div>
      ))}
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (newSkill.trim()) { setRubric({ ...rubric, [newSkill.trim()]: 20 }); setNewSkill(""); } }}>
        <input className="grow" value={newSkill} onChange={(e) => setNewSkill(e.target.value)} placeholder="Add a skill, e.g. AI agents" />
        <button>Add</button>
      </form>
      <h3>Must-have keywords (optional)</h3>
      <input value={mustHave} onChange={(e) => setMustHave(e.target.value)}
             placeholder="Comma separated, e.g. Python, FastAPI. Candidates missing any are excluded before AI scoring" />
      <div className="row">
        <button className="primary" disabled={busy || !docs.length || !total} onClick={runRank}>
          {busy ? "Scoring…" : `Rank all ${docs.length} candidates`}
        </button>
        <select disabled={busy} value="" onChange={(e) => e.target.value && scoreOne(e.target.value)}>
          <option value="">…or score one candidate</option>
          {docs.map((d) => <option key={d.doc_id} value={d.doc_id}>{pretty(d.doc_id)}</option>)}
        </select>
      </div>
      {excluded.length > 0 && (
        <div className="card">
          <strong>Excluded by keyword filter ({excluded.length})</strong>
          {excluded.map((e) => (
            <div key={e.doc_id} className="muted">{pretty(e.doc_id)}: missing {e.keywords_missing.join(", ")}</div>
          ))}
        </div>
      )}
      {results.map((r, i) => (
        <div className="card" key={r.doc_id}>
          <div className="row">
            <strong className="grow">#{i + 1} {pretty(r.doc_id)}</strong>
            <span className="score">{r.weighted_score}</span>
          </div>
          {r.keywords_matched && r.keywords_matched.length > 0 && (
            <div className="muted">Has all must-have keywords: {r.keywords_matched.join(", ")}</div>
          )}
          <table className="stack">
            <thead><tr><th>Skill</th><th>Weight</th><th>Score</th><th>Evidence</th></tr></thead>
            <tbody>
              {r.skills.map((s) => (
                <tr key={s.skill}>
                  <td data-label="Skill">{s.skill}</td>
                  <td data-label="Weight">{Math.round(s.weight * 100)}%</td>
                  <td data-label="Score">{s.score}/5{!s.verified && s.llm_score > 0 && <div className="muted">LLM said {s.llm_score}</div>}</td>
                  <td data-label="Evidence">
                    {s.evidence ? <q>{s.evidence}</q> : <span className="muted">none</span>}{" "}
                    <span title={s.verified ? "Quote found in the resume" : "Quote not found in the resume: no points"}>
                      {s.verified ? "✅" : "❌"}
                    </span>
                    <div className="muted">{s.reason}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="meta">{r.latency_ms} ms · {r.tokens} tokens · ${r.cost_usd.toFixed(5)}</div>
        </div>
      ))}
      <p className="muted">Scores are decision support. A human makes the final call.</p>
    </section>
  );
}

function StatsView({ onError }: { onError: (m: string) => void }) {
  const [s, setS] = useState<Stats | null>(null);
  useEffect(() => { api.stats().then(setS).catch((e) => onError(e.message)); }, [onError]);
  if (!s) return null;
  const tiles: [string, string][] = [
    ["Questions answered", String(s.questions)],
    ["Answered (not 'not found')", `${Math.round(s.answered_rate * 100)}%`],
    ["Latency p50 / p95", `${s.p50_latency_ms ?? "–"} / ${s.p95_latency_ms ?? "–"} ms`],
    ["Total tokens", s.total_tokens.toLocaleString()],
    ["Total cost", `$${s.total_cost_usd.toFixed(4)}`],
  ];
  return (
    <section className="tiles">
      {tiles.map(([label, value]) => <div className="tile" key={label}><div className="value">{value}</div><div className="muted">{label}</div></div>)}
    </section>
  );
}

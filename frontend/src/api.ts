// Small typed wrapper around the HireLens FastAPI backend.
const API = (import.meta.env.VITE_API_URL ?? "http://localhost:8000")
  .replace(/\/+$/, "");
const TIMEOUT_MS = 60_000; // scoring several resumes can take a while

export type Doc = { doc_id: string; kind: "resume" | "jd"; filename: string; chunks: number; updated_at: string };
export type Source = { doc_id: string; page: number; kind: string; score: number; match: "semantic" | "keyword" | "both"; snippet: string };
export type Answer = {
  answer: string; answered: boolean; sources: Source[];
  tokens: number; cost_usd: number; latency_ms: number;
};
export type SkillResult = {
  skill: string; weight: number; score: number; llm_score: number;
  evidence: string; verified: boolean; reason: string;
};
export type Score = { doc_id: string; weighted_score: number; skills: SkillResult[]; tokens: number; cost_usd: number; latency_ms: number };
export type Stats = {
  questions: number; avg_latency_ms: number; p50_latency_ms: number | null; p95_latency_ms: number | null;
  total_tokens: number; total_cost_usd: number; answered_rate: number;
};
export type Rubric = Record<string, number>;
export type User = { id: string; email: string; name: string };
export type AuthResponse = { token: string; user: User };
export type Excluded = { doc_id: string; keywords_matched: string[]; keywords_missing: string[] };
export type RankResult = { ranking: (Score & { keywords_matched?: string[] })[]; excluded: Excluded[];
  errors: { doc_id: string; error: string }[]; must_have: string[] };

// The JWT lives in localStorage for this demo. In production an httpOnly cookie is safer against XSS.
const TOKEN_KEY = "hirelens_token";
export const session = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS); // client-side timeout
  const token = session.get();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  try {
    const r = await fetch(`${API}${path}`, { ...init, headers, signal: ctrl.signal });
    if (r.status === 401 && !path.startsWith("/auth/")) {
      session.clear();
      onUnauthorized();
      throw new Error("Your session has expired. Please log in again.");
    }
    if (r.status === 429) throw new Error("Rate limit reached. Please wait a minute and try again.");
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      const detail = typeof body.detail === "string" ? body.detail
        : Array.isArray(body.detail) ? body.detail.map((i: { path?: string[]; message: string }) =>
          `${i.path?.join(".") ?? ""} ${i.message}`.trim()).join("; ")
        : `Request failed (${r.status})`;
      throw new Error(detail);
    }
    return (await r.json()) as T;
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("The server took too long to respond.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const json = (body: unknown): RequestInit => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

export const api = {
  health: () => call<{ status: string; db: boolean; llm_configured: boolean }>("/health"),
  register: (name: string, email: string, password: string) =>
    call<AuthResponse>("/auth/register", json({ name, email, password })),
  login: (email: string, password: string) => call<AuthResponse>("/auth/login", json({ email, password })),
  me: () => call<{ user: User }>("/auth/me"),
  loadSamples: () => call<{ loaded: number }>("/samples", { method: "POST" }),
  documents: () => call<Doc[]>("/documents"),
  upload: (file: File, kind: "resume" | "jd") => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("kind", kind);
    return call<{ doc_id: string; chunks: number; added: number; deleted: number; unchanged: number }>(
      "/ingest", { method: "POST", body: fd });
  },
  remove: (docId: string) => call<{ deleted_chunks: number }>(`/documents/${docId}`, { method: "DELETE" }),
  ask: (question: string, kind: string | null) => call<Answer>("/ask", json({ question, kind })),
  score: (docId: string, rubric: Rubric) => call<Score>("/score", json({ doc_id: docId, rubric })),
  rank: (rubric: Rubric, mustHave: string[]) => call<RankResult>("/rank", json({ rubric, must_have: mustHave })),
  stats: () => call<Stats>("/stats"),
};

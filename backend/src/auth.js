// Authentication: bcrypt password hashes + stateless JWT access tokens.
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { config } from "./config.js";
import { getStore } from "./store.js";

export class AuthError extends Error {}

export const hashPassword = (password) => bcrypt.hash(password, config.bcryptRounds);
export const verifyPassword = (password, hash) => bcrypt.compare(password, hash);

export function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email }, config.jwtSecret,
    { algorithm: "HS256", expiresIn: config.jwtExpiresIn });
}

export async function register({ name, email, password }) {
  const user = await getStore().createUser({ name, email: email.toLowerCase(), passwordHash: await hashPassword(password) });
  return { token: signToken(user), user };
}

// [HL-SEC-02] A valid bcrypt hash of a random value, compared when the email is unknown, so a wrong email
// takes as long as a wrong password and response timing does not reveal which accounts exist.
const DUMMY_HASH = bcrypt.hashSync(Math.random().toString(36), config.bcryptRounds);

export async function login({ email, password }) {
  const user = await getStore().findUserByEmail(email.toLowerCase());
  // Same message whether the email or the password is wrong, so attackers can't discover accounts.
  const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH); // [HL-SEC-02]
  if (!user || !ok) throw new AuthError("Invalid email or password");
  const { passwordHash, ...safe } = user;
  return { token: signToken(safe), user: safe };
}

/** Express middleware: requires "Authorization: Bearer <token>" and sets req.user. */
export async function requireAuth(req, _res, next) {
  try {
    const [scheme, token] = (req.headers.authorization ?? "").split(" ");
    if (scheme !== "Bearer" || !token) throw new AuthError("Missing bearer token");
    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }); // pin the algorithm
    } catch {
      throw new AuthError("Invalid or expired token");
    }
    const user = await getStore().findUserById(payload.sub); // deleted users lose access immediately
    if (!user) throw new AuthError("User no longer exists");
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/** Creates (or reuses) the demo account; used with SEED_ON_START for a ready-to-click demo. */
export async function ensureDemoUser() {
  const store = getStore();
  const existing = await store.findUserByEmail(config.demoEmail);
  if (existing) return { id: existing.id, email: existing.email, name: existing.name };
  return store.createUser({ name: "Demo Recruiter", email: config.demoEmail,
    passwordHash: await hashPassword(config.demoPassword) });
}

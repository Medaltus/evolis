// api/_staff-auth.js
//
// Copied 2026-12-29 from the VB Cosmetics dashboard repo for the NewDerm
// Alternate Sellers page (per Jaclyn). Needs CLERK_SECRET_KEY on this project.
//
// Server-side "is this a @medaltus.com user?" check for dashboard actions
// that only Medaltus staff may perform (close an SCT, enter received qty).
// Per Jaclyn 2026-10-19 — the external dashboard already hides these
// controls from non-staff, but hiding a button doesn't stop someone from
// calling the endpoint directly; this does.
//
// How: the dashboard sends the signed-in user's Clerk session token
// (Authorization: Bearer <token>). We verify the token's signature against
// Clerk's published keys, then look the user up in Clerk and require a
// primary email ending in @medaltus.com.
//
// Env vars (Vercel):
//   CLERK_SECRET_KEY      — Clerk Dashboard → API Keys → Secret key (sk_live_…)
//   STAFF_AUTH_REQUIRED   — "true" on the project serving the external
//                           (client-facing) dashboard. Leave it unset on a
//                           project whose dashboard has no Clerk sign-in
//                           (see the note in the reply for the internal one).
//
// requireStaff(req, res) → resolves to the staff email, or sends a 401/403
// and resolves to null (caller should just `return`).

const { createPublicKey, createVerify } = require('crypto');
const STAFF_DOMAIN = '@medaltus.com';
let _jwks = null, _jwksAt = 0;

async function getJwks() {
  if (_jwks && Date.now() - _jwksAt < 60 * 60 * 1000) return _jwks;
  const r = await fetch('https://api.clerk.com/v1/jwks', { headers: { Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}` } });
  if (!r.ok) throw new Error(`Clerk JWKS fetch failed (${r.status})`);
  _jwks = (await r.json()).keys || []; _jwksAt = Date.now();
  return _jwks;
}

async function verifyClerkToken(token) {
  const [h, p, s] = String(token || '').split('.');
  if (!h || !p || !s) throw new Error('Malformed session token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const jwk = (await getJwks()).find(k => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') throw new Error('Unknown signing key');
  const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('Invalid token signature');
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp && now > claims.exp + 5) throw new Error('Session token expired');
  if (claims.nbf && now + 5 < claims.nbf) throw new Error('Session token not yet valid');
  if (!claims.sub) throw new Error('Token has no user');
  return claims;
}

// opts.always (ADDED 2026-12-21): check even when STAFF_AUTH_REQUIRED isn't
// "true" — for internal-only data such as the Alternate Sellers tracker.
async function requireStaff(req, res, opts = {}) {
  if (process.env.STAFF_AUTH_REQUIRED !== 'true' && !opts.always) return 'unchecked';
  try {
    if (!process.env.CLERK_SECRET_KEY) throw Object.assign(new Error('CLERK_SECRET_KEY not configured'), { status: 500 });
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) throw Object.assign(new Error('Sign in required'), { status: 401 });
    const claims = await verifyClerkToken(auth.slice(7));
    const u = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(claims.sub)}`, {
      headers: { Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}` },
    });
    if (!u.ok) throw new Error(`Clerk user lookup failed (${u.status})`);
    const user = await u.json();
    const primary = (user.email_addresses || []).find(e => e.id === user.primary_email_address_id) || (user.email_addresses || [])[0];
    const email = (primary && primary.email_address || '').toLowerCase();
    if (!email.endsWith(STAFF_DOMAIN)) throw Object.assign(new Error('Only Medaltus staff can do this'), { status: 403 });
    return email;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return null;
  }
}

module.exports = { requireStaff };

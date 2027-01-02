# @rung/web — landing page

The public Rung landing page: a calm, dignified digital-legacy marketing site
for NOID, built for the Parano1d Finance &amp; Payments track.

## What it is

A single dependency-free HTML page (`public/index.html`) with inline CSS.
No build step, no framework, no npm runtime dependencies — first paint is
fast and the page works offline from any static host. The only JS beyond the
inline scripts is vendored under `public/vendor/` (Three.js for the 3D hero
ladder as an ES module, GSAP + ScrollTrigger as classic scripts), loaded
deferred so they never block first paint, with SRI hashes pinned.

## Design

- Palette "Vault Green": deep emerald `#0E3B2E`, mid green `#1F6F54`, warm
  cream surfaces `#F5EDE3` / `#F6FBF7`, thin gold `#C9A86A` only for key
  numbers and the primary button (text gold is the darker `--gold-text`,
  which passes WCAG AA on cream).
- Reference mood: Vesperly — calm, dignified, plain security language. Not a
  generic black AI dashboard, no purple gradients, no mint.
- Motion: GSAP + ScrollTrigger scroll reveal and bar growth, plus a Three.js
  3D hero ladder (WebGL) that tells the money story — an example NOID amount
  climbs rung by rung (0 → 10,000), lighting each rung as it reaches it,
  looping slowly with a pause at the top — with pointer parallax and an
  offscreen render pause. Each piece has a full `prefers-reduced-motion`
  fallback: everything renders static and visible at the final state, and
  the SVG poster stays in place when WebGL is unavailable.
- Mobile first, no horizontal scroll, visible keyboard focus.

## Claims discipline (hard boundary)

The page may ONLY make claims from the approved public selling points. It must
never describe, hint at, or reverse-engineer the internal contract mechanism.
`test/claims.test.ts` is the CI gate that enforces this: it fails the build if
a forbidden internal-mechanism term, a fake signup form, an invented waitlist
count, or an affirmative (non-disclaimed) mainnet/audit/users/payouts claim
appears in the page.

## Run

Serve `public/` from any static host. For local preview:

```sh
node --experimental-strip-types src/preview.ts  # serves public/ on :4317
```

## Test

```sh
npm test   # runs test/claims.test.ts (node:test, zero deps)
```

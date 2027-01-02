# Rung landing page — build brief (ready to launch, 2 Jan 2027)

## Why now
- Backend is finished: PR #16 merged to `getrung/app` main `a3856da`, CI green, suite 890/890, e2e restart persistence passing without skips.
- `https://rung.sieralabs.com` is live with a placeholder page (cream + emerald "Coming soon"). The landing replaces that placeholder content only after the owner approves screenshots.
- The Sonnet trial lane ends 7 Jan 2027 20:37 WIB, so the landing should be built while that lane is still available.
- The ui-ref MCP now has 14 tools (scroll_animation, motion_pattern, three_scene, landing_recipe, design_tokens, a11y_check, layout_pattern, font_pairing, icon_search, search_awesome_ui, get_component, plus the original three). Use them for design decisions instead of guessing.

## Product, public claims only
Rung is digital inheritance for NOID on Parano1d, Finance & Payments track, submission deadline 14 Jan 2027 23:59 UTC.

Tagline: "If you go silent, your family receives your NOID one rung at a time — and one tap from you stops it."

Public selling points (the only claims the page may make):
- Dead-man switches release everything at once; a coma, a long trip or a lost phone can hand over the whole balance while the owner is alive. With no plan, a death or lost key means the family gets nothing.
- Rung releases gradually, one rung at a time, after a silence period the owner chooses.
- A periodic check-in ("I'm alive") stops the release. One tap from the owner resets it.
- The heir is designated by the owner. No seed phrase is ever shared.
- No custody, no subscription.
- Backend proof that exists today: 890/890 automated tests, CI green on main. Do not claim mainnet proof, users, audits, or payouts — none are proven yet.

Hard boundary: this brief and the page contain public selling points only. Do not describe, hint at, or reverse-engineer the internal contract mechanism. If the repo code reveals internals, they stay out of the page copy.

## Design direction (owner-approved)
- Reference mood: Vesperly — calm, dignified digital-legacy feel, security language in plain words. Not a generic black AI dashboard, no purple gradients, no mint.
- Palette "Vault Green": deep emerald `#0E3B2E`, mid green `#1F6F54`, warm cream background `#F5EDE3` / `#F6FBF7` surfaces, thin gold `#C9A86A` only for key numbers and the primary button.
- Narrative timeline: Now → Organized → Transferred.
- Sections: hero (tagline + one-sentence explanation + CTA), the problem (all-at-once vs nothing), how it works in 3 steps (set the ladder, check in, heir claims gradually), why gradual beats all-at-once (one rung at risk, not everything), trust/proof strip (890/890 tests, CI green, no custody, no seed sharing), FAQ (what if I am in a coma, what if I lose my phone, who holds the funds, what does it cost), footer with GitHub `getrung/app` and SIERA Labs.
- Motion: tasteful scroll reveal / parallax via GSAP ScrollTrigger patterns from ui-ref `scroll_animation`; optional subtle Three.js element only if it stays calm and fast. `prefers-reduced-motion` fallback required. Mobile first, no horizontal scroll, tap targets checked with `a11y_check`.
- CTA: "See the code" to GitHub and a secondary "Built for Parano1d Finance & Payments" note. No fake signup form, no invented waitlist counts.

## Build rules (standing, non-negotiable)
1. Landing lives in `getrung/app` (web folder), same repo as the backend so claims stay matched to code. One agent, one PR, PR marked READY (not draft).
2. Build/test/compile/e2e in an E2B sandbox, not on the VPS. Production secrets never enter the sandbox. VPS is for agents, git, and deploy only.
3. Commit author `0xcuy <0xcuy@users.noreply.github.com>`, SSH-signed, strip-agent-lines hook installed before the first commit. No agent names in commits, PR, README, or public docs.
4. All output in English: code comments, PR, docs, runbook.
5. Review loop until clean: tests → MergeVet local → CodeRabbit CLI local → GitHub last. Fix every real bug finding, push, trigger `@coderabbitai review` manually after each fix push, repeat. Remaining ≤2 minor findings is healthy; non-bug findings get a one-line reply with the reason. If a Flash lane loops 2 review rounds on the same major bug, switch to GLM 5.2 immediately.
6. E2E must pass: build, run, hit the real page, Playwright screenshots mobile + desktop. Definition of done: code + commit + push + PR + CI green + review clean + screenshots delivered. Check `git status` clean before exit.
7. Runbook milestones in the project runbook on the droplet plus a one-line summary in `/root/RUNBOOK.md`, format `YYYY-MM-DD HH:MM WIB — [type] — summary — result.`, no secrets. Internal runbook never enters the public repo.
8. Do not deploy to `rung.sieralabs.com` and do not replace the placeholder until the owner has seen the mobile + desktop screenshots and approved. Deploy is a separate step after approval.
9. Report the lane and the literal model name in every status report. No silent stalls: report milestone, stall over 30 minutes, or error with cause and impact.

## Acceptance check before reporting done
- Page renders on mobile and desktop screenshots, cream/emerald/gold palette, no black-dashboard look.
- Every claim on the page is in the public list above; nothing about the internal mechanism.
- Lighthouse-style sanity: fast first paint, reduced-motion respected, keyboard focus visible.
- PR link, CI status, review status, and screenshot paths in the final report.

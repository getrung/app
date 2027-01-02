# Rung landing motion v2 — NOID amount climbs the ladder

Workdir /root/rung-landing, file apps/web/public/index.html (motion v1 already there).
Owner feedback: the Three.js ladder must tell the money story. The NOID amount itself moves up the ladder.

Change only the hero Three.js scene + its overlay:
- A NOID amount counter climbs rung by rung (e.g. 0 -> 2,500 -> 5,000 -> 7,500 -> 10,000 NOID), animated counting, each rung lights gold as the amount reaches it.
- Bottom rung glow = released to family. Loop the climb slowly, pause at top, restart.
- Label it as an example amount, no fake mainnet/user claims. Copy/palette/layout otherwise unchanged.
- Reduced-motion: static final state visible. Mobile safe, DPR cap, pause offscreen.
- Test canvas non-blank, no console errors. Screenshots desktop+mobile in apps/web/screenshots/.
- Do NOT deploy. Owner checks screenshots first.
- Commit+push+one PR ready, review loop clean, signed 0xcuy, English. Build/test in E2B.
- Report /root/rung-motion-v2-REPORT.md. Runbook milestones.

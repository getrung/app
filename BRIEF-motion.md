# Rung landing motion upgrade

Owner order 2 Jan 2027 13:11 WIB. Existing landing: /root/rung-landing/apps/web/public/index.html (live rung.sieralabs.com, Vault Green). QA finding: no Three.js, no motion, hero ladder static, section whitespace too large desktop.

Add, keeping copy/claims/palette unchanged:
1. Three.js hero: the ladder as a real 3D scene (rails + 5 rungs, gold bottom rung glowing), slow idle motion, subtle pointer parallax, pauses offscreen, DPR capped, mobile-safe. CDN or vendored, no build step breakage.
2. GSAP + ScrollTrigger: section reveal, headline lines, rung bars grow on scroll, ladder rungs light sequentially. prefers-reduced-motion: everything static and visible.
3. Tighten desktop section whitespace.
Use ui-ref MCP tools scroll_animation/three_scene/motion_pattern. Test E2B or local headless: page loads, canvas renders non-blank, no console errors, screenshots desktop+mobile to apps/web/screenshots/. Do NOT deploy; owner checks screenshots first. Commit+push+one PR ready, review loop clean, signed 0xcuy, English. Report /root/rung-motion-REPORT.md, runbook entry.

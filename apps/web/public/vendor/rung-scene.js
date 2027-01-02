/**
 * Rung hero — Three.js 3D ladder scene.
 *
 * A real 3D ladder (two rails + five rungs) that tells the money story: an
 * example NOID amount climbs rung by rung (0 -> 2,500 -> 5,000 -> 7,500 ->
 * 10,000), each rung lighting gold as the amount reaches it. The climb loops
 * slowly with a pause at the top, then restarts. The bottom rung's steady
 * glow reads as "released to the family". Slow idle motion, subtle pointer
 * parallax, an offscreen render pause, a capped device pixel ratio and a
 * mobile-safe geometry budget.
 *
 * Honours prefers-reduced-motion by rendering a single static frame of the
 * final state (all rungs lit, counter at the full amount) and looping
 * nothing; missing WebGL leaves the static SVG poster in place. In both
 * fallbacks the amount overlay shows the static final amount.
 *
 * Loaded as an ES module; imports Three from the vendored build so the page
 * stays offline-safe with no CDN dependency.
 */
import * as THREE from "./three.module.js";

// Palette mirrors the page CSS ("Vault Green").
const COL = {
  railTop: 0x1f6f54,
  railBottom: 0x0e3b2e,
  gold: 0xc9a86a,
  goldStrong: 0xb7964f,
};

// Rung colours: "held" is a pale sand (the rung sits quietly on the cream
// card, like the SVG poster's low-opacity gold), "reached" is the brand gold,
// the released bottom rung sits a touch warmer, and RUNG_BRIGHT is the peak
// of its calm heartbeat pulse.
const RUNG_UNLIT = new THREE.Color(0xe3d3b4);
const RUNG_LIT = new THREE.Color(0xc9a86a);
const RUNG_RELEASED = new THREE.Color(0xdfb262);
const RUNG_BRIGHT = new THREE.Color(0xecd39b);

const prefersReducedMotion = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
).matches;

// Keep the load cheap on small / weak devices: the scene is an accent, not a
// benchmark. Fewer segments + a lower DPR cap keep it smooth on mid phones.
const isMobile = window.matchMedia("(max-width: 880px)").matches;
const SEG = isMobile ? 6 : 12;

function hasWebGL() {
  try {
    const c = document.createElement("canvas");
    return !!(
      window.WebGLRenderingContext &&
      (c.getContext("webgl") || c.getContext("experimental-webgl"))
    );
  } catch {
    return false;
  }
}

/**
 * Build a vertical rail as a box whose colour fades from green-700 (top) to
 * green-900 (bottom), matching the SVG rail gradient.
 */
function makeRail(x) {
  const w = 0.14;
  const h = 4.2;
  const d = 0.14;
  const geo = new THREE.BoxGeometry(w, h, d, 1, SEG, 1);

  // Vertex colours: top vertices green-700, bottom green-900.
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const top = new THREE.Color(COL.railTop);
  const bot = new THREE.Color(COL.railBottom);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i); // -h/2 .. +h/2
    const t = (y + h / 2) / h; // 0 (bottom) .. 1 (top)
    const c = bot.clone().lerp(top, t);
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.55,
    metalness: 0.15,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.x = x;
  return mesh;
}

/**
 * One rung. Uses a lighting-independent material whose colour is lerped every
 * frame between "held" (pale sand) and "reached" (brand gold) so the palette
 * always matches the page exactly — no dependence on Three r155+ physical
 * light units, which made dim emissive gold read as near-black.
 */
function makeRung(y) {
  const geo = new THREE.BoxGeometry(2.5, 0.2, 0.2, SEG, 1, 1);
  const mat = new THREE.MeshBasicMaterial({ color: RUNG_UNLIT });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = y;
  return mesh;
}

export function initHeroScene(canvas) {
  if (!canvas) return null;

  // The example amount counter the climb drives. Markup ships showing the
  // final amount (the reduced-motion / no-JS static state); the animated
  // path resets it to 0 and climbs from there.
  const amountEl = document.getElementById("hero-amount-value");
  const fmt = new Intl.NumberFormat("en-US");

  // The money story: an example amount climbs rung by rung. Each rung lights
  // gold as the amount reaches it; the bottom rung's steady glow reads as
  // "released to the family". The climb loops slowly, pauses at the top,
  // then restarts.
  const STAGE = 2500; // NOID per rung
  const FULL_AMOUNT = 10000;
  const STAGES = [2500, 5000, 7500, 10000]; // amount when each rung is reached
  const STAGE_DUR = 4.2; // seconds of climbing between rungs
  const TOP_PAUSE = 2.8; // seconds resting at the full amount
  const RESET_DUR = 0.9; // seconds dimming before the next climb
  const CLIMB_DUR = STAGE_DUR * STAGES.length;
  const CYCLE = CLIMB_DUR + TOP_PAUSE + RESET_DUR;

  if (!hasWebGL()) {
    // No WebGL: leave the static SVG poster visible; the overlay already
    // shows the static final amount.
    return null;
  }

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: !isMobile,
    alpha: true,
    powerPreference: "high-performance",
  });
  // Never above 2; cheaper on retina mobiles.
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));

  const scene = new THREE.Scene();

  // Camera framed so the whole ladder (≈4.2 tall) sits comfortably in view.
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  camera.position.set(0, 0, 8.3);
  camera.lookAt(0, 0, 0);

  // Lights: soft ambient + a key from upper-left + a warm point light on the
  // glowing bottom rung so it reads as the focal point.
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  const key = new THREE.DirectionalLight(0xffffff, 0.9);
  key.position.set(-2.5, 3, 4);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xbfe3cc, 0.35);
  rim.position.set(3, -1, 2);
  scene.add(rim);
  // Soft frontal fill: from the camera's direction, so any face the viewer
  // can see (e.g. the underside of the top rung) still catches light and
  // never collapses to black.
  const fill = new THREE.DirectionalLight(0xfff8ec, 0.55);
  fill.position.set(0, 0.4, 6);
  scene.add(fill);
  const goldLight = new THREE.PointLight(COL.gold, 1.4, 9, 1.6);
  goldLight.position.set(0, -1.7, 1.1);

  // Ladder group — everything that moves together. The light rides inside
  // the group so it stays pinned to the bottom rung as the ladder bobs.
  const ladder = new THREE.Group();
  scene.add(ladder);

  ladder.add(goldLight);
  ladder.add(makeRail(-1.15));
  ladder.add(makeRail(1.15));

  // Five rungs, bottom (rung 1) reached first by the climbing amount. The
  // colour lerp in the render loop does all the "lighting": held = pale
  // sand, reached = brand gold, bottom (released) = warm pulse.
  const rungYs = [-1.7, -0.85, 0, 0.85, 1.7];
  const rungs = rungYs.map((y) => {
    const r = makeRung(y);
    ladder.add(r);
    return r;
  });

  // A subtle touch: tilt the ladder a hair so it has real depth at rest.
  // The whole ladder sits high inside the card so the amount counter keeps
  // its own clear band below the bottom rung; the camera is pulled back so
  // neither the top rung nor the bob ever clips the card edge.
  ladder.rotation.y = -0.32;
  ladder.rotation.x = 0.06;
  ladder.position.y = 0.5;

  const pillEl = document.querySelector(".hero-amount");
  const projectedV = new THREE.Vector3();
  const railHalfSpan = 2.1; // rails span y -2.1..2.1 in ladder space
  let canvasRect = null; // kept fresh by resize()
  let visRect = null; // .hero-visual box; pill offsets are relative to it
  let pillH = 0;
  let pillW = 0;

  // --- Reduced motion: one static frame of the final state ---------------
  // All rungs lit at their steady colour, counter at the full amount, no
  // loop, no pointer tracking — nothing moves.
  if (prefersReducedMotion) {
    rungs.forEach((r, i) => {
      r.material.color.copy(RUNG_LIT);
      if (i === 0) r.material.color.copy(RUNG_RELEASED);
    });
    goldLight.intensity = 1.2;
    if (amountEl) amountEl.textContent = fmt.format(FULL_AMOUNT);
    resize();
    // Static final label position: beside the top rung (anchor = 4).
    if (pillEl && canvasRect && visRect) {
      projectedV.set(railHalfSpan * 1.35, 1.7 + ladder.position.y, 0);
      projectedV.project(camera);
      const yInCanvas = ((projectedV.y + 1) / 2) * canvasRect.height;
      const clamped = Math.max(8, Math.min(
        canvasRect.height - pillH - 8,
        yInCanvas,
      ));
      const lift = (visRect.bottom - canvasRect.bottom) + clamped -
        0.04 * visRect.height;
      pillEl.style.transform =
        "translate(-50%, " + (-lift).toFixed(1) + "px)";
    }
    renderer.render(scene, camera);
    // The 3D frame is the ladder now: drop the SVG poster immediately (no
    // transition — reduced motion means no animation at all), or both would
    // render as a double exposure through the transparent canvas.
    const poster = canvas.parentElement?.querySelector("svg");
    if (poster) {
      poster.style.transition = "none";
      poster.style.opacity = "0";
      poster.style.pointerEvents = "none";
    }
    renderer.dispose();
    return null;
  }

  // --- Pointer parallax -------------------------------------------------
  // Target euler the group eases toward; idle motion adds a slow sway on top.
  let targetRotX = 0;
  let targetRotY = -0.32;
  let curRotX = ladder.rotation.x;
  let curRotY = ladder.rotation.y;

  function onPointer(e) {
    const rect = canvas.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const px = e.clientX != null ? e.clientX : 0;
    const py = e.clientY != null ? e.clientY : 0;
    // Normalized offset in [-1, 1] while the pointer is over the card; clamped
    // so a pointer far outside the hero can never over-rotate the ladder.
    const dx = Math.max(-1, Math.min(1, (px - cx) / (rect.width / 2 || 1)));
    const dy = Math.max(-1, Math.min(1, (py - cy) / (rect.height / 2 || 1)));
    targetRotY = -0.32 + dx * 0.22;
    targetRotX = 0.06 + dy * 0.12;
  }
  window.addEventListener("pointermove", onPointer, { passive: true });

  // --- Sizing -----------------------------------------------------------
  function resize() {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    canvasRect = rect; // the label climb maps world height to CSS pixels
    visRect = canvas.parentElement?.getBoundingClientRect() ?? null;
    if (pillEl) {
      pillH = pillEl.offsetHeight;
      pillW = pillEl.offsetWidth;
    }
  }
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  // --- Offscreen pause --------------------------------------------------
  // Stop rendering when the hero is scrolled out of view to save the battery.
  let visible = true;
  const io = new IntersectionObserver(
    (entries) => {
      visible = entries[0]?.isIntersecting ?? true;
      if (visible && !raf) {
        raf = requestAnimationFrame(tick);
      }
    },
    { threshold: 0.05 },
  );
  io.observe(canvas);

  // --- Amount label that climbs the ladder ------------------------------
  // The pill element wraps the counter; the scene lifts it to the height of
  // the rung the amount has just reached. Markup ships without an inline
  // transform, i.e. at the static final position used by no-JS.
  // --- Render loop ------------------------------------------------------
  let raf = null;
  let posterHidden = false;
  let lastShownAmount = -1;
  const clock = new THREE.Clock();

  function easeInOut(p) {
    return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
  }

  /**
   * Amount + per-rung light factor for a moment t inside the loop cycle.
   * Kept pure so the math stays readable and testable.
   */
  function climbState(cycleT) {
    // The bottom rung (index 0) is always lit: its glow means "released to
    // the family", present from the moment the plan exists. The four stage
    // thresholds light rungs 2-5 one at a time as the amount reaches them.
    const lit = [1];
    if (cycleT < CLIMB_DUR) {
      const stage = Math.floor(cycleT / STAGE_DUR); // 0..3
      const p = easeInOut((cycleT - stage * STAGE_DUR) / STAGE_DUR);
      const amount = Math.round((stage + p) * STAGE);
      let anchor = 0;
      for (let i = 0; i < STAGES.length; i++) {
        // Rung i+1 lights across stage i, fully lit once the stage completes.
        if (cycleT >= (i + 1) * STAGE_DUR) {
          lit.push(1);
          anchor = i + 1;
        } else if (cycleT <= i * STAGE_DUR) {
          lit.push(0);
        } else {
          const k = easeInOut((cycleT - i * STAGE_DUR) / STAGE_DUR);
          lit.push(k);
          anchor = i + k; // mid-ramp: label rides between the rungs
        }
      }
      return { amount, lit, anchor };
    }
    if (cycleT < CLIMB_DUR + TOP_PAUSE) {
      return { amount: FULL_AMOUNT, lit: [1, 1, 1, 1, 1], anchor: 4 };
    }
    // Reset: rungs 2-5 dim together before the next climb; the released
    // bottom rung stays lit.
    const q = (cycleT - CLIMB_DUR - TOP_PAUSE) / RESET_DUR;
    return {
      amount: FULL_AMOUNT,
      lit: [1, 1 - q, 1 - q, 1 - q, 1 - q],
      anchor: 4 - q * 4,
    };
  }

  function tick() {
    if (!visible) {
      raf = null;
      return;
    }
    const t = clock.getElapsedTime();

    // Idle sway: slow sinusoidal drift around the base tilt.
    const idleY = Math.sin(t * 0.28) * 0.06;
    const idleX = Math.sin(t * 0.21) * 0.03;

    // Ease current rotation toward (pointer target + idle).
    curRotY += (targetRotY + idleY - curRotY) * 0.06;
    curRotX += (targetRotX + idleX - curRotX) * 0.06;
    ladder.rotation.y = curRotY;
    ladder.rotation.x = curRotX;

    // Gentle whole-ladder bob around its raised rest position.
    ladder.position.y = 0.5 + Math.sin(t * 0.5) * 0.05;

    // The climb: amount counter (number + position) + rung colour lerp.
    const { amount, lit, anchor } = climbState(t % CYCLE);
    if (amountEl && amount !== lastShownAmount) {
      lastShownAmount = amount;
      amountEl.textContent = fmt.format(amount);
      // The pill's width follows its text; keep the clamp honest.
      pillW = pillEl ? pillEl.offsetWidth : pillW;
    }
    // The label physically climbs: project the rung height the amount is
    // currently at into CSS pixels and lift the pill there, so it sits
    // beside the rung it has just reached (rungs span y -1.7..1.7 in ladder
    // space; anchor 0 = bottom rung, 4 = top rung).
    if (amountEl && pillEl && canvasRect && visRect) {
      // Ride just right of the right rail, at the active rung's height.
      const rungY = -1.7 + anchor * 0.85;
      projectedV.set(1.75, rungY + ladder.position.y, 0);
      projectedV.project(camera);
      const xInCanvas = ((projectedV.x + 1) / 2) * canvasRect.width;
      const yInCanvas = ((projectedV.y + 1) / 2) * canvasRect.height;
      // Keep the pill fully inside the canvas box (extra margin absorbs the
      // ladder's idle sway, which moves the rail end a few px per frame).
      const cx = Math.max(pillW / 2 + 10, Math.min(
        canvasRect.width - pillW / 2 - 14,
        xInCanvas,
      ));
      const cy = Math.max(10, Math.min(
        canvasRect.height - pillH - 10,
        yInCanvas,
      ));
      // Distance from the pill's static base (bottom: 4% of the visual) up
      // to the target height: canvas-bottom offset + height inside canvas.
      const visH = visRect.height;
      const lift = (visRect.bottom - canvasRect.bottom) + cy - 0.04 * visH;
      const left = canvasRect.left - visRect.left + cx;
      // Keep the -50% X self-centring from the CSS while adding the offset.
      pillEl.style.transform =
        "translate(calc(-50% + " + (left - visRect.width / 2).toFixed(1) +
        "px), " + (-lift).toFixed(1) + "px)";
    }
    // The bottom rung is "released to the family" — a calm heartbeat blend
    // toward a brighter gold, not a strobe.
    rungs.forEach((rung, i) => {
      rung.material.color
        .copy(RUNG_UNLIT)
        .lerp(i === 0 ? RUNG_RELEASED : RUNG_LIT, lit[i]);
    });
    const breath = 0.5 + Math.sin(t * 1.8) * 0.5; // 0..1
    rungs[0].material.color.lerp(RUNG_BRIGHT, breath * 0.35 * lit[0]);
    goldLight.intensity = (1.2 + Math.sin(t * 1.8) * 0.25) *
      Math.max(0.25, lit[0]);

    // Fade the static SVG poster out from underneath the canvas once the 3D
    // ladder is really drawing (it would otherwise sit duplicated behind it).
    if (!posterHidden && t > 0.6) hidePoster();

    renderer.render(scene, camera);
    raf = requestAnimationFrame(tick);
  }

  // Fade the static SVG poster out from underneath the canvas once the 3D
  // scene is really drawing (it would otherwise sit duplicated behind it).
  function hidePoster() {
    posterHidden = true;
    const poster = canvas.parentElement?.querySelector("svg");
    if (poster) {
      poster.style.transition = "opacity 0.6s ease";
      poster.style.opacity = "0";
      // It is aria-hidden already, so a plain fade + pointer-events none
      // is enough; it stays in the DOM as the no-WebGL fallback.
      poster.style.pointerEvents = "none";
    }
  }
  if (amountEl) amountEl.textContent = fmt.format(0);
  raf = requestAnimationFrame(tick);

  // --- Cleanup (used by tests / HMR; harmless if never called) ----------
  return function dispose() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    window.removeEventListener("pointermove", onPointer);
    ro.disconnect();
    io.disconnect();
    scene.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    renderer.dispose();
  };
}

// Audio-reactive organic blobs. Every visual property comes from the sound
// coming out of the speaker, analysed each frame:
//
//   WHAT YOU SEE                  WHAT IN THE SOUND CAUSES IT
//   a new blob appears        <-  a new attack (sudden rise in loudness), a new note,
//                                 or a sound that keeps sustaining
//   colour                    <-  pitch, relative to what's been playing: the lowest
//                                 sounds heard recently are warm (salmon, peach), the
//                                 highest are cool (blue, lilac)
//   colour gradation          <-  every blob blends smoothly from its soft tone into a
//                                 stronger tone, concentrated toward the screen edge (like
//                                 the Figma frames); louder sounds blend further
//   blend into another colour <-  harmony: when a second note sounds at the same time,
//                                 the blob blends into that note's colour instead
//   height on screen          <-  pitch (relative): higher sounds sit higher
//   left / right              <-  timbre brightness (relative): darker sounds left,
//                                 brighter right, nudged by stereo panning
//   size                      <-  loudness when the blob is born
//   swelling                  <-  loudness right now
//   outline shape             <-  the note name: each note has its own blob shape
//   how wobbly the outline is <-  noisiness: pure tones are smooth, noisy sounds ripple
//   how fast it wobbles       <-  loudness right now
//   movement                  <-  blobs float on a slow, smoothly curving current (like
//                                 water), so nearby blobs drift together; louder music
//                                 makes the current flow faster. Rising melodies lean the
//                                 drift upward, falling ones downward; panning leans it sideways
//   slow turning              <-  rising melodies turn one way, falling the other
//   how long it lingers       <-  low sounds linger, high sounds fade sooner; it also
//                                 dissipates faster once the sound gets quieter
//
// Blobs avoid piling up: if the spot the sound asks for is taken, a blob moves
// to the nearest free space, and neighbours may only overlap slightly.

const THRESHOLD_DB = -50;   // below this = "silent"
const MAX_BLOBS = 3;        // on screen at once, like the Figma frames
const MIN_SIZE = 0.12;      // final radius range, as a fraction of the screen's long side
const MAX_SIZE = 0.3;
const OVERLAP = 0.2;        // how much neighbours may overlap (0 = never touch, 1 = stack freely)
const ONSET_JUMP = 3.5;     // dB above the running average that counts as an attack
const ONSET_COOLDOWN = 30;  // min frames between attack-triggered blobs
const NOTE_STABLE = 6;      // frames a new note must hold before it gets its own blob
const SUSTAIN_EVERY = 120;  // a sustained sound adds a blob this often (frames) with no other trigger
const RESOLUTION = 0.5;     // canvas drawn at half resolution (the blur hides it; lighter for phones)
const BLUR = 0.05;          // soft-edge blur, as a fraction of the screen's short side (like Figma's layer blur)

// Pastels from the Figma frames, ordered warm -> cool: low sounds use the
// start of the list, high sounds the end. [soft tone, stronger tone]
const COLORS = [
  ["#f2a7a7", "#ee8f8f"], // salmon
  ["#f5cf96", "#f29b3a"], // peach / orange
  ["#f2f59a", "#eef27a"], // butter yellow
  ["#dcff8a", "#ccff4d"], // lime
  ["#d9ffb5", "#c2ff8e"], // light green
  ["#b3f7c0", "#8ef0a5"], // mint
  ["#d5fbea", "#74f5bb"], // pale mint / green
  ["#b5f5ea", "#9ef0d9"], // aqua
  ["#b5f1fb", "#72dff9"], // cyan
  ["#9cc9f7", "#7ab8f5"], // sky blue
  ["#d6b8f7", "#b48cf2"], // lilac
  ["#ecb0f6", "#e83be6"], // magenta
];

const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const toMidi = (hz) => 69 + 12 * Math.log2(hz / 440);

// Maps a value to 0..1 relative to the range heard recently, so a piece that
// only uses a narrow range still spreads across all colours and positions.
// The range widens immediately and narrows slowly (over ~20 s).
function relativeRange(minSpan) {
  let lo = null, hi = null;
  return {
    update(v) {
      if (lo === null) { lo = v - minSpan / 2; hi = v + minSpan / 2; }
      lo = Math.min(v, lo + (v - lo) * 0.002);
      hi = Math.max(v, hi - (hi - v) * 0.002);
      if (hi - lo < minSpan) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
    },
    get(v) { return lo === null ? 0.5 : clamp01((v - lo) / (hi - lo)); },
  };
}

// --- Sound analysis ---------------------------------------------------------

function createAnalysis() {
  const meter = new Tone.Meter({ smoothing: 0.8 });
  const fft = new Tone.FFT(4096);
  const split = new Tone.Split();
  const left = new Tone.Meter({ smoothing: 0.8 });
  const right = new Tone.Meter({ smoothing: 0.8 });
  const out = Tone.getDestination();
  out.connect(meter);
  out.connect(fft);
  out.connect(split);
  split.connect(left, 0);
  split.connect(right, 1);

  const binHz = Tone.getContext().sampleRate / (fft.size * 2);
  const dbToMag = (v) => 10 ** ((Number.isFinite(v) ? v : -100) / 20);

  // Called once per frame; returns everything the visuals react to.
  function read() {
    const raw = meter.getValue();
    const db = Number.isFinite(raw) ? raw : -100;
    const level = clamp01((db - THRESHOLD_DB) / (-THRESHOLD_DB - 6)); // 0 at -50 dB, 1 at -6 dB

    const spectrum = fft.getValue(); // dB per frequency bin
    const chroma = new Array(12).fill(0);
    let peakMag = 0, peakHz = 0;
    let centroidNum = 0, centroidDen = 0;
    let logSum = 0, linSum = 0, flatCount = 0;

    for (let i = 1; i < spectrum.length; i++) {
      const hz = i * binHz;
      if (hz > 8000) break;
      if (!Number.isFinite(spectrum[i])) continue;
      const mag = 10 ** (spectrum[i] / 20);

      if (hz >= 60) { centroidNum += hz * mag; centroidDen += mag; }
      if (hz >= 100 && hz <= 6000) { logSum += Math.log(mag + 1e-12); linSum += mag; flatCount++; }
      if (hz >= 55 && hz <= 2000) {
        chroma[((Math.round(toMidi(hz)) % 12) + 12) % 12] += mag * mag;
        if (mag > peakMag) { peakMag = mag; peakHz = hz; }
      }
    }

    // Strongest note, and a second one if it's clearly present (not just
    // spill-over from a neighbouring semitone).
    let note = 0;
    for (let i = 1; i < 12; i++) if (chroma[i] > chroma[note]) note = i;
    let second = -1;
    for (let i = 0; i < 12; i++) {
      const gap = Math.abs(i - note) % 12;
      if (i === note || gap === 1 || gap === 11) continue;
      if (chroma[i] > chroma[note] * 0.5 && (second < 0 || chroma[i] > chroma[second])) second = i;
    }

    const centroid = centroidDen > 0 ? centroidNum / centroidDen : 1000;
    const flatness = flatCount && linSum > 0 ? Math.exp(logSum / flatCount) / (linSum / flatCount) : 0;
    const l = dbToMag(left.getValue()), r = dbToMag(right.getValue());

    return {
      db, level, active: db > THRESHOLD_DB,
      note, second,
      pitchHz: peakHz,
      // musical (log) pitch, ~80 Hz -> 0 .. ~1600 Hz -> 1
      pitch: peakHz > 0 ? clamp01(Math.log2(peakHz / 80) / Math.log2(1600 / 80)) : 0.5,
      // ~300 Hz centroid (dark) -> 0 .. ~4 kHz (bright) -> 1
      brightness: clamp01(Math.log2(centroid / 300) / Math.log2(4000 / 300)),
      noisiness: clamp01((flatness - 0.05) / 0.35), // pure tone 0 .. noise 1
      pan: l + r > 1e-6 ? (r - l) / (r + l) : 0,
    };
  }

  return {
    read,
    dispose() {
      for (const node of [meter, fft, split, left, right]) node.dispose();
    },
  };
}

// --- Visuals ----------------------------------------------------------------

function createVisuals(container) {
  const analysis = createAnalysis();
  const pitchRange = relativeRange(0.2);
  const brightRange = relativeRange(0.25);

  const sketch = (p) => {
    const W = () => p.windowWidth;
    const H = () => p.windowHeight;
    const blurPx = () => Math.round(Math.min(W(), H()) * BLUR);
    const margin = () => blurPx() * 2;
    let blobs = [];
    let avgDb = THRESHOLD_DB;
    let lastOnset = -Infinity;
    let lastSpawn = -Infinity;
    let wasActive = false;
    let candidateNote = -1, candidateFrames = 0, lastNote = -1;
    let lastPitch = null; // previous blob's pitch, for melody direction
    let energy = 0;       // loudness smoothed over ~1 s, so motion never twitches
    let flowTime = 0;     // how far the current has evolved

    const spawn = (s, attack) => {
      const relPitch = pitchRange.get(s.pitch);
      const relBright = brightRange.get(s.brightness);
      const direction = lastPitch === null ? 0 : Math.max(-1, Math.min(1, (s.pitch - lastPitch) * 4));
      lastPitch = s.pitch;
      lastNote = s.note;

      const maxR = (MIN_SIZE + (MAX_SIZE - MIN_SIZE) * s.level) * Math.max(W(), H());
      const [x, y] = findSpace(
        (-0.1 + 1.2 * relBright + s.pan * 0.3) * W(),
        (1.05 - 1.1 * relPitch) * H(),
        maxR * 0.8,
      );

      // Keep at most MAX_BLOBS: the oldest one dissipates early to make room.
      const staying = blobs.filter((b) => !b.leaving);
      if (staying.length >= MAX_BLOBS) staying[0].leaving = true;

      const colorIndex = Math.round(relPitch * (COLORS.length - 1));
      blobs.push({
        x, y, maxR, r: 0,
        vx: 0, vy: 0,
        // Gentle lean added to the current: panning sideways, melody up/down.
        leanX: s.pan * 0.15,
        leanY: -direction * 0.15,
        spin: 0,
        turn: direction >= 0 ? 1 : -1,
        birthLevel: s.level,
        life: 540 - 300 * relPitch,             // low sounds linger (~9 s), high ~4 s
        t: 0,
        colors: COLORS[colorIndex],
        // Gradation from the soft tone into a stronger one: the note's own
        // stronger shade, or with harmony the second note's colour.
        blend: s.second >= 0
          ? COLORS[(colorIndex + ((s.second - s.note + 12) % 12)) % COLORS.length][1]
          : COLORS[colorIndex][1],
        // Outline: the note decides the shape; noisiness how much it ripples.
        // A few gentle bumps: between a circle and an organic blob.
        shape: [[1, 0.3], [2, 1], [3, 0.7], [4, 0.4]]
          .map(([h, amp]) => ({ h, amp, phase: (s.note + 1) * h * 0.9 })),
        wobble: 0.05 + 0.04 * s.noisiness,      // mostly round, softly irregular
        // Gradation: how far the colour shifts toward the stronger tone (louder = more).
        contrast: 0.7 + 0.3 * s.level,
        time: 0,
      });
      lastSpawn = p.frameCount;
    };

    // Closest spot to (px, py) where a blob of this reach overlaps its
    // neighbours no more than OVERLAP allows.
    function findSpace(px, py, myReach) {
      const excess = (x, y) => {
        let sum = 0;
        for (const b of blobs) {
          if (b.leaving) continue;
          const allowed = (myReach + b.maxR * 0.8) * (1 - OVERLAP);
          sum += Math.max(0, allowed - Math.hypot(x - b.x, y - b.y));
        }
        return sum;
      };
      let best = [px, py], bestScore = excess(px, py) * 4;
      for (let i = 0; i <= 8; i++) {
        for (let j = 0; j <= 4; j++) {
          const x = (-0.05 + 1.1 * (i / 8)) * W();
          const y = (-0.05 + 1.1 * (j / 4)) * H();
          const score = excess(x, y) * 4 + Math.hypot(x - px, y - py);
          if (score < bestScore) { best = [x, y]; bestScore = score; }
        }
      }
      return best;
    }

    // Blobs that get too close nudge each other's velocity apart, so they
    // glide away from each other instead of being shoved.
    function keepApart() {
      for (let i = 0; i < blobs.length; i++) {
        for (let j = i + 1; j < blobs.length; j++) {
          const a = blobs[i], b = blobs[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy) || 1;
          const allowed = (a.r + b.r) * 0.8 * (1 - OVERLAP);
          if (d >= allowed) continue;
          const push = Math.min(0.05, (allowed - d) * 0.0006);
          a.vx -= (dx / d) * push; a.vy -= (dy / d) * push;
          b.vx += (dx / d) * push; b.vy += (dy / d) * push;
        }
      }
    }

    // Slow current: a smooth flow direction that varies across the screen and
    // over time (Perlin noise), like water. Returns an angle in radians.
    const current = (x, y) => p.noise(x * 0.0018, y * 0.0018, flowTime) * Math.PI * 4;

    // The canvas extends `margin` past every screen edge so the blur doesn't
    // fade out at the borders; blobs can touch the edge in full colour.
    const fitCanvas = (el) => {
      Object.assign(el.style, {
        position: "absolute",
        left: `${-margin()}px`,
        top: `${-margin()}px`,
        filter: `blur(${blurPx()}px)`,
      });
    };

    p.setup = () => {
      p.pixelDensity(RESOLUTION);
      const c = p.createCanvas(W() + 2 * margin(), H() + 2 * margin());
      container.style.position = "relative";
      container.style.overflow = "hidden";
      fitCanvas(c.elt);
    };

    p.windowResized = () => {
      p.resizeCanvas(W() + 2 * margin(), H() + 2 * margin());
      fitCanvas(p.canvas);
    };

    p.draw = () => {
      p.clear(); // transparent: the page background shows through
      const s = analysis.read();
      const f = p.frameCount;
      if (s.active) { pitchRange.update(s.pitch); brightRange.update(s.brightness); }

      // --- When to make a new blob ---
      const jump = s.db - avgDb;
      avgDb += (s.db - avgDb) * 0.05;
      if (s.note === candidateNote) candidateFrames++;
      else { candidateNote = s.note; candidateFrames = 0; }

      if (s.active) {
        const isOnset = (!wasActive || jump > ONSET_JUMP) && f - lastOnset > ONSET_COOLDOWN;
        const isNewNote = candidateFrames === NOTE_STABLE && s.note !== lastNote;
        const isSustain = f - lastSpawn > SUSTAIN_EVERY;
        if (isOnset) {
          lastOnset = f;
          spawn(s, clamp01(jump / 12)); // bigger jump = sharper attack
        } else if (isNewNote || isSustain) {
          spawn(s, 0.2);                // no attack: a soft swell
        }
      }
      wasActive = s.active;

      // --- Update ---
      energy += (s.level - energy) * 0.03;
      flowTime += 0.0015 + 0.003 * energy;      // the current shifts faster when louder
      const speed = 0.12 + 0.4 * energy;        // px per frame

      for (const b of blobs) {
        const fading = Math.max(0, b.birthLevel - s.level);
        b.t += (1 / b.life) * (1 + fading * 3 + (s.active ? 0 : 1)) + (b.leaving ? 1 / 45 : 0);

        // Ease the velocity toward the current (plus its lean): blobs have a
        // little weight, so they curve and glide rather than change direction at once.
        const a = current(b.x, b.y);
        const tx = Math.cos(a) * speed + b.leanX;
        const ty = Math.sin(a) * speed + b.leanY;
        b.vx += (tx - b.vx) * 0.015;
        b.vy += (ty - b.vy) * 0.015;
        // Soft walls: blobs may sit partly off-screen but drift back if they wander too far.
        const w = W(), h = H();
        if (b.x < -0.05 * w) b.vx += 0.004; else if (b.x > 1.05 * w) b.vx -= 0.004;
        if (b.y < -0.05 * h) b.vy += 0.004; else if (b.y > 1.05 * h) b.vy -= 0.004;
        b.x += b.vx; b.y += b.vy;

        b.time += 0.005 + 0.01 * energy;        // outline ripples a bit faster when louder
        b.spin += 0.0015 * (0.4 + energy) * b.turn;
        b.spread = 1 - (1 - Math.min(1, b.t)) ** 2.5; // spreads fast, then slows
        // Size follows the smoothed loudness, with a slow breath so it feels alive.
        const breath = 1 + 0.025 * Math.sin(b.time * 2.2);
        b.r = b.maxR * (0.15 + 0.85 * b.spread) * (0.94 + 0.12 * energy) * breath;
      }
      keepApart();

      // --- Draw ---
      const ctx = p.drawingContext;
      ctx.save();
      ctx.translate(margin(), margin()); // draw in screen coordinates
      for (const b of blobs) {
        // Stays strong while spreading, then dissipates quickly at the very end
        // (a long fade makes pastels look muddy on black).
        const alpha = Math.min(1, b.t / 0.04) * (1 - Math.min(1, b.t) ** 8);
        // Gradation direction: stronger tone toward the nearest screen edge.
        const toward = Math.atan2(b.y - H() / 2, b.x - W() / 2);
        softBlob(ctx, b, b.x, b.y, b.r, [b.colors[0], b.blend], b.contrast, toward, alpha);
      }
      ctx.restore();
      blobs = blobs.filter((b) => b.t < 1);
    };

    // Organic outline: a circle whose radius varies smoothly with angle and
    // slowly wobbles over time.
    function outline(ctx, b, x, y, r) {
      const points = 64;
      ctx.beginPath();
      for (let i = 0; i <= points; i++) {
        const a = (i / points) * Math.PI * 2;
        let k = 1;
        for (const { h, amp, phase } of b.shape) {
          k += b.wobble * amp * Math.sin(h * (a + b.spin) + phase + b.time * (1 + h * 0.3));
        }
        const px = x + Math.cos(a) * r * k, py = y + Math.sin(a) * r * k;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
    }

    // Mixes two "#rrggbb" colours: amount 0 = a, 1 = b.
    function mix(a, b, amount) {
      const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
      const ch = (shift) => Math.round(((pa >> shift) & 255) * (1 - amount) + ((pb >> shift) & 255) * amount);
      return "#" + [16, 8, 0].map((sh) => ch(sh).toString(16).padStart(2, "0")).join("");
    }

    // Natural gradation: the stronger tone glows from a point near the blob's
    // edge (toward `angle`) and melts smoothly into the soft tone across the
    // rest of the blob, like the two-tone blobs in the Figma frames.
    function gradation(ctx, x, y, r, [soft, strong], contrast, angle, alpha) {
      const fx = x + Math.cos(angle) * r * 0.55;
      const fy = y + Math.sin(angle) * r * 0.55;
      const g = ctx.createRadialGradient(fx, fy, 0, fx, fy, r * 1.4);
      const deep = mix(soft, strong, contrast);
      // Eased stops so the blend has no visible band.
      for (let i = 0; i <= 6; i++) {
        const k = i / 6;
        const eased = (1 - Math.cos(k * Math.PI)) / 2; // smooth 0 -> 1
        g.addColorStop(k, rgba(mix(deep, soft, eased), alpha));
      }
      return g;
    }

    // The organic shape, solid, filled with its gradation; the canvas-wide blur
    // softens its edge (like Figma's layer blur).
    function softBlob(ctx, b, x, y, r, colors, contrast, angle, alpha) {
      ctx.fillStyle = gradation(ctx, x, y, r, colors, contrast, angle, alpha);
      outline(ctx, b, x, y, r);
      ctx.fill();
    }
  };

  const instance = new p5(sketch, container);
  return {
    destroy() {
      instance.remove();
      analysis.dispose();
    },
  };
}

// Start/stop automatically when the canvas screen is shown/hidden,
// so we don't need to modify player.js.
const screen = document.getElementById('canvas-screen');
const container = document.getElementById('canvas-container');
let visuals = null;

new MutationObserver(() => {
  if (!screen.hidden && !visuals) visuals = createVisuals(container);
  else if (screen.hidden && visuals) { visuals.destroy(); visuals = null; }
}).observe(screen, { attributes: true, attributeFilter: ['hidden'] });

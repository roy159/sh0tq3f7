// Soulora sound engine. Everything is synthesized live with Web Audio:
// no audio files, no copyright, tiny download, identical sound on every phone.
const Sound = (() => {
  let ctx = null, bus, out, wetIn, vol, droneNodes = null, binNodes = null, ambientTimer = null;
  const state = { drone: false, ambient: false, binaural: false };

  function init() {
    if (ctx) { if (ctx.state === "suspended") ctx.resume(); return ctx; }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    out = ctx.createGain();                 // final output (speakers + recording)
    vol = ctx.createGain(); vol.gain.value = 0.8;
    bus = ctx.createGain();                 // dry input
    wetIn = ctx.createGain(); wetIn.gain.value = 0.55;
    const rev = ctx.createConvolver(); rev.buffer = impulse(7, 2.6);
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -14; comp.ratio.value = 3;
    bus.connect(comp); bus.connect(wetIn); wetIn.connect(rev); rev.connect(comp);
    comp.connect(vol); vol.connect(out); out.connect(ctx.destination);
    return ctx;
  }

  // Temple hall reverb: decaying stereo noise
  function impulse(sec, decay) {
    const len = ctx.sampleRate * sec, b = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return b;
  }

  // One decaying partial made of two slightly detuned sines → natural "wah wah" beating
  function partial(f, amp, decay, t, beat = 0.7, attack = 0.004) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(amp, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    g.connect(bus);
    [f - beat / 2, f + beat / 2].forEach(fr => {
      const o = ctx.createOscillator(); o.type = "sine"; o.frequency.value = fr;
      o.connect(g); o.start(t); o.stop(t + decay + 0.1);
    });
  }
  function strikeNoise(t, centre, amp = 0.25, len = 0.06) {
    const n = ctx.createBufferSource(), b = ctx.createBuffer(1, ctx.sampleRate * len, ctx.sampleRate);
    const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
    n.buffer = b;
    const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = centre; bp.Q.value = 2;
    const g = ctx.createGain(); g.gain.value = amp;
    n.connect(bp).connect(g).connect(bus); n.start(t);
  }

  // Tibetan singing bowl. Inharmonic partials measured on real bowls ≈ 1, 2.76, 5.4, 8.9
  function bowl(f = 196, level = 0.5, delay = 0) {
    init();
    const t = ctx.currentTime + 0.02 + delay;
    strikeNoise(t, f * 5, 0.12);
    partial(f,        level,        22, t, 0.8);
    partial(f * 2.76, level * 0.45, 13, t, 1.6);
    partial(f * 5.40, level * 0.20, 7,  t, 2.4);
    partial(f * 8.93, level * 0.08, 4,  t, 3.1);
  }
  const deepBowl = () => bowl(110, 0.6);

  // Indian temple bell (ghanta): bright strike, minor third "tierce", long hum
  function bell(times = 1, gap = 2.6) {
    init();
    for (let k = 0; k < times; k++) {
      const t = ctx.currentTime + 0.05 + k * gap, f = 587;
      strikeNoise(t, 4200, 0.35, 0.04);
      [[0.5, .35, 14], [1, .5, 9], [1.183, .3, 7], [1.506, .2, 6], [2, .22, 5], [2.514, .12, 3.5], [2.662, .1, 3], [3.011, .08, 2.5], [4.166, .05, 1.6]]
        .forEach(([r, a, d]) => partial(f * r, a, d, t, 1.2));
    }
  }

  // Om drone at 136.1 Hz ("Earth year" tone used in many meditation traditions)
  function droneStart() {
    init(); if (droneNodes) return;
    const t = ctx.currentTime, g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.16, t + 5);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 420; lp.Q.value = 6;
    const lfo = ctx.createOscillator(), lfoG = ctx.createGain(); lfo.frequency.value = 0.07; lfoG.gain.value = 180;
    lfo.connect(lfoG).connect(lp.frequency); lfo.start();
    const oscs = [[136.1, "sawtooth", .5], [136.4, "sawtooth", .5], [68.05, "sine", 1.2], [204.15, "triangle", .25]].map(([f, type, a]) => {
      const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = f; og.gain.value = a;
      o.connect(og).connect(lp); o.start(); return o;
    });
    lp.connect(g).connect(bus);
    droneNodes = { g, oscs: [...oscs, lfo] }; state.drone = true;
  }
  function stopNodes(n, fade = 4) {
    if (!n) return;
    const t = ctx.currentTime;
    n.g.gain.cancelScheduledValues(t); n.g.gain.setValueAtTime(n.g.gain.value, t);
    n.g.gain.exponentialRampToValueAtTime(0.0001, t + fade);
    n.oscs.forEach(o => o.stop(t + fade + 0.1));
  }
  function droneStop() { stopNodes(droneNodes); droneNodes = null; state.drone = false; }

  // Theta binaural beat: 136.1 Hz left, 142.1 Hz right → 6 Hz difference. Needs headphones.
  function binauralStart() {
    init(); if (binNodes) return;
    const t = ctx.currentTime, g = ctx.createGain(), m = ctx.createChannelMerger(2);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.09, t + 5);
    const L = ctx.createOscillator(), R = ctx.createOscillator();
    L.frequency.value = 136.1; R.frequency.value = 142.1;
    L.connect(m, 0, 0); R.connect(m, 0, 1); L.start(); R.start();
    m.connect(g); g.connect(vol);              // dry: reverb would smear the stereo split
    binNodes = { g, oscs: [L, R] }; state.binaural = true;
  }
  function binauralStop() { stopNodes(binNodes); binNodes = null; state.binaural = false; }

  // Healing ambience: Om drone + random bowls in a pentatonic set, every 14 to 26 s
  const NOTES = [110, 130.8, 146.8, 164.8, 196, 220];
  function ambientStart() {
    init(); if (state.ambient) return;
    state.ambient = true; droneStart(); bowl(146.8, 0.45);
    const next = () => {
      ambientTimer = setTimeout(() => {
        if (!state.ambient) return;
        bowl(NOTES[Math.floor(Math.random() * NOTES.length)], 0.3 + Math.random() * 0.2);
        next();
      }, 14000 + Math.random() * 12000);
    };
    next();
  }
  function ambientStop() { state.ambient = false; clearTimeout(ambientTimer); droneStop(); }

  function stopAll() { ambientStop(); droneStop(); binauralStop(); }
  function setVolume(v) { init(); vol.gain.setTargetAtTime(v, ctx.currentTime, 0.1); }
  // Route all meditation sound into a recording destination too
  function connectTo(node) { init(); out.connect(node); }

  // Commands that the coach broadcasts to every participant
  function run(cmd) {
    const map = { bowl: () => bowl(196), deepBowl, bell: () => bell(1), bell3: () => bell(3),
      droneOn: droneStart, droneOff: droneStop, ambientOn: ambientStart, ambientOff: ambientStop,
      binOn: binauralStart, binOff: binauralStop, stopAll };
    map[cmd]?.();
  }

  return { init, bowl, bell, droneStart, droneStop, ambientStart, ambientStop, binauralStart, binauralStop,
           stopAll, setVolume, connectTo, run, state, get ctx() { return init(); } };
})();

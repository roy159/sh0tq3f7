// Soulora sound engine. Everything is synthesized live with Web Audio:
// no audio files, no copyright, tiny download, identical sound on every phone.
const Sound = (() => {
  let ctx = null, bus, out, wetIn, vol, droneNodes = null, binNodes = null, ambientTimer = null;
  const state = { drone: false, ambient: false, binaural: false, chant: false };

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

  // ---------------------------------------------------------------
  // "Om Namah Shivaya" chant, sung by a synthesized voice (formant synthesis):
  // a buzzing vocal source shaped by three moving resonances that form the vowels,
  // a hum for M/N, a soft hiss for "Sh", plus a lower voice an octave below.
  // ---------------------------------------------------------------
  const V = { o: [450, 800, 2830], a: [730, 1090, 2440], i: [300, 2200, 2950], u: [350, 700, 2600], m: [250, 1100, 2300] };
  // [sound, seconds, pitch step above base (semitones), loudness]
  const MANTRA = [["o", .45, 0, 1], ["m", 2.1, 0, .55], ["n", .14, 0, .5], ["a", .4, 0, 1], ["m", .16, 0, .55], ["a", .55, 0, 1],
                  ["sh", .2, 2, 0], ["i", .45, 2, 1], ["v", .1, 2, .6], ["a", .75, 2, 1], ["i", .12, 0, .9], ["a", 1.6, 0, 1]];
  let chantNodes = null, chantTimer = null;
  function chantVoice(t0, base, level, out) {
    const src = [ctx.createOscillator(), ctx.createOscillator()], pre = ctx.createGain(); pre.gain.value = .5;
    src[0].type = "sawtooth"; src[1].type = "sawtooth"; src[1].detune.value = 7;
    const vib = ctx.createOscillator(), vibG = ctx.createGain(); vib.frequency.value = 5.2; vibG.gain.value = base * .012;
    vib.connect(vibG); src.forEach(o => { vibG.connect(o.frequency); o.connect(pre); });
    const amp = ctx.createGain(); amp.gain.value = 0;
    const F = [0, 1, 2].map(k => { const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.Q.value = [8, 10, 12][k]; pre.connect(f);
      const g = ctx.createGain(); g.gain.value = [1, .55, .25][k]; f.connect(g).connect(amp); return { f, g }; });
    const hum = ctx.createBiquadFilter(); hum.type = "lowpass"; hum.frequency.value = 320; const humG = ctx.createGain(); humG.gain.value = 0;
    pre.connect(hum).connect(humG).connect(amp);
    amp.connect(out);
    let t = t0;
    src.forEach(o => o.frequency.setValueAtTime(base, t0));
    MANTRA.forEach(([p, d, step, loud]) => {
      const f0 = base * Math.pow(2, step / 12), nasal = p === "m" || p === "n" || p === "v";
      src.forEach(o => o.frequency.linearRampToValueAtTime(f0, t + Math.min(.12, d)));
      const vw = V[nasal ? "m" : p] || V.a;
      F.forEach((x, k) => { x.f.frequency.linearRampToValueAtTime(vw[k], t + Math.min(.09, d)); x.g.gain.linearRampToValueAtTime(nasal ? [.15, .05, .02][k] : [1, .55, .25][k], t + .06); });
      humG.gain.linearRampToValueAtTime(nasal ? 1.4 : .15, t + .06);
      amp.gain.linearRampToValueAtTime(p === "sh" ? .02 : level * loud, t + Math.min(.08, d));
      if (p === "sh") {   // soft "sh" hiss
        const n = ctx.createBufferSource(), b = ctx.createBuffer(1, ctx.sampleRate * d, ctx.sampleRate), dd = b.getChannelData(0);
        for (let i = 0; i < dd.length; i++) dd[i] = (Math.random() * 2 - 1) * Math.sin(Math.PI * i / dd.length);
        n.buffer = b; const hp = ctx.createBiquadFilter(); hp.type = "bandpass"; hp.frequency.value = 3200; hp.Q.value = .8;
        const ng = ctx.createGain(); ng.gain.value = level * .9; n.connect(hp).connect(ng).connect(out); n.start(t);
      }
      t += d;
    });
    amp.gain.linearRampToValueAtTime(0, t + .5);
    const stopAt = t + .6;
    [...src, vib].forEach(o => { o.start(t0); o.stop(stopAt); });
    return t - t0;
  }
  function chantOnce(t0) {
    const g = chantNodes.g;
    chantVoice(t0, 138.6, .16, g);                 // main voice (C#3)
    chantVoice(t0 + .02, 69.3, .10, g);            // deep voice an octave lower
    return chantVoice(t0 + .01, 207.7, .045, g);   // soft upper fifth for warmth
  }
  function chantStart() {
    init(); if (chantNodes) return;
    const g = ctx.createGain(); g.gain.value = .9; g.connect(bus);
    chantNodes = { g }; state.chant = true;
    if (!droneNodes) droneStart();                  // chant sits on the Om drone
    const loop = t => {
      if (!chantNodes) return;
      const d = chantOnce(t);
      const next = t + d + 1.4;
      chantTimer = setTimeout(() => loop(next), Math.max(0, (next - ctx.currentTime - 1.5) * 1000));
    };
    loop(ctx.currentTime + .3);
  }
  function chantStop() {
    if (!chantNodes) return;
    clearTimeout(chantTimer);
    const g = chantNodes.g, t = ctx.currentTime;
    g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 3);
    setTimeout(() => g.disconnect(), 3500);
    chantNodes = null; state.chant = false;
    if (!state.ambient) droneStop();
  }

  function stopAll() { chantStop(); ambientStop(); droneStop(); binauralStop(); }
  function setVolume(v) { init(); vol.gain.setTargetAtTime(v, ctx.currentTime, 0.1); }
  // Route all meditation sound into a recording destination too
  function connectTo(node) { init(); out.connect(node); }

  // Commands that the coach broadcasts to every participant
  function run(cmd) {
    const map = { bowl: () => bowl(196), deepBowl, bell: () => bell(1), bell3: () => bell(3),
      droneOn: droneStart, droneOff: droneStop, ambientOn: ambientStart, ambientOff: ambientStop,
      binOn: binauralStart, binOff: binauralStop, chantOn: chantStart, chantOff: chantStop, stopAll };
    map[cmd]?.();
  }

  return { init, bowl, bell, chantStart, chantStop, droneStart, droneStop, ambientStart, ambientStop, binauralStart, binauralStop,
           stopAll, setVolume, connectTo, run, state, get ctx() { return init(); } };
})();

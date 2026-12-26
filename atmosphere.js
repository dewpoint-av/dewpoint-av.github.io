/*
 * Smoke behind the site's particles (WebGL2).
 *
 * A small 2D fluid simulation moves the smoke. Every particle, and every line that joins two of them, is drawn into
 * the velocity field as a moving body with some swirl, so the smoke has to curl around them. The picture itself is
 * ray-marched through a 3D noise volume that the flow drags along, and lit from inside by the particles' own colours.
 *
 * ParticleSystem in index.html calls Atmosphere.frame(system) once per animation frame. Without WebGL2, or if the
 * machine can't keep up, the smoke is left out and the particles carry on alone.
 */
(function () {
  if (/ReactSnap/i.test(navigator.userAgent)) return; // not while the pages are being prerendered

  const canvas = document.getElementById('smoke-canvas');
  const gl = canvas && canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
  // iPhones may only offer the half-float version, which is all this needs
  if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) return;

  const MAX_BODIES = 420;
  const STRIDE = 13; // ax ay bx by | vx vy spin alpha | r g b | radius, glow radius
  const bodies = new Float32Array(MAX_BODIES * STRIDE);

  // Picture height in pixels and ray steps, best first. It steps down by itself if frames run long.
  const QUALITY = [[600, 20], [460, 18], [340, 15], [250, 11]];
  let quality = Math.min(window.innerWidth, window.innerHeight) < 600 ? 1 : 0;

  // ---------------------------------------------------------------- shaders
  const HEAD = `#version 300 es
precision highp float; precision highp sampler3D;
in vec2 uv; out vec4 o; uniform vec2 px; uniform float asp, dt, time;\n`;

  const VERT = `#version 300 es
out vec2 uv; void main(){ uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0); }`;

  // One quad per body: a segment with round ends (a particle is a segment of no length)
  const BODY_VERT = `#version 300 es
precision highp float;
layout(location=0) in vec4 seg; layout(location=1) in vec4 move; layout(location=2) in vec3 tint; layout(location=3) in vec2 size;
uniform float asp, glow; out vec2 p; flat out vec4 vSeg, vMove; flat out vec3 vTint; flat out float vR;
void main(){
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  float r = glow > 0.5 ? size.y : size.x;
  vec2 d = seg.zw - seg.xy; float l = length(d); vec2 t = l > 1e-5 ? d / l : vec2(1, 0); vec2 n = vec2(-t.y, t.x);
  p = (seg.xy + seg.zw) * 0.5 + t * c.x * (l * 0.5 + r) + n * c.y * r;
  vSeg = seg; vMove = move; vTint = tint; vR = r;
  gl_Position = vec4(p / vec2(asp, 1.0) * 2.0 - 1.0, 0.0, 1.0);
}`;
  const BODY_FRAG = `#version 300 es
precision highp float;
in vec2 p; flat in vec4 vSeg, vMove; flat in vec3 vTint; flat in float vR; uniform float glow; out vec4 o;
void main(){
  vec2 d = vSeg.zw - vSeg.xy, a = p - vSeg.xy; float ll = dot(d, d);
  vec2 off = a - d * (ll > 1e-9 ? clamp(dot(a, d) / ll, 0.0, 1.0) : 0.0);
  float r = length(off) / vR; if (r > 1.0) discard;
  float f = 1.0 - r * r; f *= f;
  if (glow > 0.5) { o = vec4(vTint * f * f, 1.0); return; }
  // Its own motion, plus a turn around it: smoke on either side of a line is pulled opposite ways and rolls up
  o = vec4(vMove.xy + vec2(-off.y, off.x) / vR * vMove.z, 0.0, f * vMove.w);
}`;

  const NOISE = HEAD + `uniform float layer;
vec3 h3(vec3 p){ p = fract(p * vec3(.1031, .1030, .0973)); p += dot(p, p.yxz + 33.33); return fract((p.xxy + p.yxx) * p.zyx); }
float grad(vec3 p, float n){ vec3 i = floor(p), f = p - i, u = f*f*f*(f*(f*6.-15.)+10.); float r = 0.;
  for (int k = 0; k < 8; k++) { vec3 c = vec3(k & 1, (k >> 1) & 1, k >> 2);
    vec3 g = normalize(h3(mod(i + c, n) + 7.0) * 2.0 - 1.0), w = mix(1.0 - u, u, c); r += dot(g, f - c) * w.x * w.y * w.z; }
  return r; }
float cell(vec3 p, float n){ vec3 i = floor(p), f = p - i; float m = 1.;
  for (int x = -1; x < 2; x++) for (int y = -1; y < 2; y++) for (int z = -1; z < 2; z++) { vec3 c = vec3(x, y, z);
    vec3 d = c + h3(mod(i + c, n) + 3.0) - f; m = min(m, dot(d, d)); }
  return 1. - sqrt(m); }
void main(){ vec3 p = vec3(uv, layer);
  float g = grad(p*4., 4.) + grad(p*8., 8.)*.5 + grad(p*16., 16.)*.25 + grad(p*32., 32.)*.12;
  float w = cell(p*4., 4.)*.6 + cell(p*8., 8.)*.27 + cell(p*16., 16.)*.13;
  float e = cell(p*8., 8.)*.55 + cell(p*16., 16.)*.3 + cell(p*24., 24.)*.15;
  o = vec4(clamp(.5 + g*.75, 0., 1.), w, e, 1.); }`;

  const ADVECT_V = HEAD + `uniform sampler2D V, S; uniform sampler3D N; uniform vec4 mouse, push; uniform float scroll;
void main(){ vec2 p = vec2(uv.x * asp, uv.y), v = texture(V, uv - texture(V, uv).xy * dt / vec2(asp, 1.)).xy * exp(-dt * .55);
  // a slow breeze that never settles: the curl of a drifting noise field
  float e = .02; vec3 q = vec3(p * .28, time * .012);
  float a = textureLod(N, q + vec3(0, e, 0), 1.).r - textureLod(N, q - vec3(0, e, 0), 1.).r, b = textureLod(N, q + vec3(e, 0, 0), 1.).r - textureLod(N, q - vec3(e, 0, 0), 1.).r;
  v += (vec2(a, -b) * .55 - v * .5) * dt; v.y += (texture(S, uv).r - .5) * .02 * dt + scroll;
  vec2 m = p - mouse.xy; v += mouse.zw * exp(-dot(m, m) / .012);
  vec2 c = p - push.xy; float l = length(c); v += c / (l + .02) * push.z * exp(-l * l / .03);
  o = vec4(clamp(v, -3., 3.), 0, 1); }`;
  const CURL = HEAD + `uniform sampler2D V; void main(){
  o = vec4(texture(V, uv + vec2(px.x, 0)).y - texture(V, uv - vec2(px.x, 0)).y - texture(V, uv + vec2(0, px.y)).x + texture(V, uv - vec2(0, px.y)).x, 0, 0, 1); }`;
  const VORTICITY = HEAD + `uniform sampler2D V, C; void main(){
  vec2 g = vec2(abs(texture(C, uv + vec2(px.x, 0)).x) - abs(texture(C, uv - vec2(px.x, 0)).x), abs(texture(C, uv + vec2(0, px.y)).x) - abs(texture(C, uv - vec2(0, px.y)).x));
  g /= length(g) + 1e-4; float c = texture(C, uv).x; o = vec4(texture(V, uv).xy + vec2(g.y, -g.x) * c * 9. * dt, 0, 1); }`;
  const DIVERGE = HEAD + `uniform sampler2D V; void main(){
  o = vec4(.5 * (texture(V, uv + vec2(px.x, 0)).x - texture(V, uv - vec2(px.x, 0)).x + texture(V, uv + vec2(0, px.y)).y - texture(V, uv - vec2(0, px.y)).y), 0, 0, 1); }`;
  const PRESSURE = HEAD + `uniform sampler2D P, D; void main(){
  o = vec4((texture(P, uv + vec2(px.x, 0)).x + texture(P, uv - vec2(px.x, 0)).x + texture(P, uv + vec2(0, px.y)).x + texture(P, uv - vec2(0, px.y)).x - texture(D, uv).x) * .25, 0, 0, 1); }`;
  const PROJECT = HEAD + `uniform sampler2D V, P; void main(){
  o = vec4(texture(V, uv).xy - .5 * vec2(texture(P, uv + vec2(px.x, 0)).x - texture(P, uv - vec2(px.x, 0)).x, texture(P, uv + vec2(0, px.y)).x - texture(P, uv - vec2(0, px.y)).x), 0, 1); }`;

  // r: how much smoke. gb: how far the flow has dragged it, which is what bends the noise into curls.
  const ADVECT_S = HEAD + `uniform sampler2D V, S; uniform sampler3D N; uniform vec4 push; void main(){
  vec2 p = vec2(uv.x * asp, uv.y), v = texture(V, uv).xy; vec3 s = texture(S, uv - v * dt / vec2(asp, 1.)).rgb;
  float base = smoothstep(.3, .68, texture(N, vec3(p * .22 + vec2(time * .004, 0), time * .006 + .3)).r);
  s.r = mix(base, s.r, exp(-dt * .3)); s.gb = (s.gb + v * dt) * exp(-dt * .38);
  vec2 c = p - push.xy; s.r += push.w * exp(-dot(c, c) / .012);
  o = vec4(clamp(s, vec3(0, -2, -2), vec3(1.6, 2, 2)), 1); }`;

  const RENDER = HEAD + `uniform sampler2D S, G; uniform sampler3D N; uniform float gain; uniform int steps;
// Billows from the big noise, then finer wisps eaten out of their edges
float smoke(vec3 q, float amount, float z){
  vec4 n = texture(N, q); float d = n.r * .5 + n.g * .62 + (amount - .5) * .42 - .5 * (z - .45) * (z - .45);
  d -= (1. - texture(N, q * 2.9 + .31).b) * .2 + (1. - texture(N, q * 7.3 - .17).b) * .075;
  return smoothstep(.34, .8, d); }
void main(){
  vec2 p = vec2(uv.x * asp, uv.y), mid = p - vec2(asp * .5, .5); vec3 s = texture(S, uv).rgb;
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  float T = 1., h = 1. / float(steps); vec3 col = vec3(0), toLight = vec3(.035, .06, -.045);
  for (int i = 0; i < steps; i++) {
    float z = (float(i) + jitter) * h;
    vec3 q = vec3((p - s.gb * mix(1.1, .55, z) + mid * z * .4) * .7, z * .5 + time * .011);
    float d = smoke(q, s.r, z);
    if (d > .004) {
      // key light from the upper right, dimmed by the smoke it has to pass through
      float shade = exp(-2.4 * smoke(q + toLight, s.r, z) - 1.7 * smoke(q + toLight * 2.6, s.r, z)) * (.5 + .5 * uv.y);
      vec3 inner = texture(G, uv + mid / vec2(asp, 1.) * (z - .35) * .12).rgb * exp(-3.5 * abs(z - .35));
      vec3 c = vec3(.80, .71, .74) * shade * 1.45 + vec3(.034, .022, .029) + inner * (.8 + 1.4 * (1. - d));
      float a = 1. - exp(-d * h * 6.5); col += c * a * T; T *= 1. - a;
      if (T < .03) break;
    }
  }
  col *= gain; col = 1. - exp(-col * 1.25); col = pow(col, vec3(1.25));
  col += vec3(.016, .013, .016) + (jitter - .5) / 255.;
  o = vec4(col, 1); }`;

  function shader(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function program(frag, vert) {
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, vert || VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  let prog;
  try {
    prog = {
      noise: program(NOISE), advectV: program(ADVECT_V), curl: program(CURL), vorticity: program(VORTICITY), diverge: program(DIVERGE),
      pressure: program(PRESSURE), project: program(PROJECT), advectS: program(ADVECT_S), render: program(RENDER), body: program(BODY_FRAG, BODY_VERT),
    };
  } catch (e) {
    console.warn('Smoke is off:', e.message);
    return;
  }

  // ---------------------------------------------------------------- buffers
  const plain = gl.createVertexArray();
  const bodyArray = gl.createVertexArray();
  const bodyBuffer = gl.createBuffer();
  gl.bindVertexArray(bodyArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, bodyBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, bodies.byteLength, gl.DYNAMIC_DRAW);
  [[4, 0], [4, 4], [3, 8], [2, 11]].forEach(([n, at], i) => {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, gl.FLOAT, false, STRIDE * 4, at * 4);
    gl.vertexAttribDivisor(i, 1);
  });

  function target(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }
  const pair = (w, h) => ({ a: target(w, h), b: target(w, h), swap() { [this.a, this.b] = [this.b, this.a]; } });
  const free = (t) => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); };

  const NOISE_SIZE = 96;
  const noise = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, noise);
  gl.texStorage3D(gl.TEXTURE_3D, 5, gl.RGBA8, NOISE_SIZE, NOISE_SIZE, NOISE_SIZE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  (function bakeNoise() {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, NOISE_SIZE, NOISE_SIZE);
    gl.bindVertexArray(plain);
    gl.useProgram(prog.noise.p);
    for (let z = 0; z < NOISE_SIZE; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, noise, 0, z);
      gl.uniform1f(prog.noise.u.layer, (z + 0.5) / NOISE_SIZE);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.deleteFramebuffer(fb);
    gl.generateMipmap(gl.TEXTURE_3D);
  })();

  let asp = 1, vel, smoke, prs, div, curl, light;
  function resize() {
    const w = window.innerWidth, h = window.innerHeight;
    const pic = Math.min(QUALITY[quality][0], h);
    canvas.width = Math.round((pic * w) / h);
    canvas.height = pic;
    if (vel && Math.abs(asp - w / h) < 0.12) { asp = w / h; return; } // e.g. a phone's address bar sliding away
    asp = w / h;
    if (vel) [vel.a, vel.b, smoke.a, smoke.b, prs.a, prs.b, div, curl, light].forEach(free);
    const area = (n) => { const y = Math.round(Math.sqrt((n * n * 1.78) / asp)); return [Math.round(y * asp), y]; };
    vel = pair(...area(128)); prs = pair(...area(128)); div = target(...area(128)); curl = target(...area(128));
    smoke = pair(...area(256)); light = target(...area(144));
  }
  resize();
  window.addEventListener('resize', resize);

  // ---------------------------------------------------------------- drawing
  let clock = 40 + Math.random() * 200;
  function use(pr, out, step, textures) {
    gl.useProgram(pr.p);
    gl.uniform1f(pr.u.asp, asp);
    gl.uniform1f(pr.u.dt, step);
    gl.uniform1f(pr.u.time, clock);
    if (out) gl.uniform2f(pr.u.px, 1 / out.w, 1 / out.h);
    let unit = 0;
    for (const name in textures) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(name === 'N' ? gl.TEXTURE_3D : gl.TEXTURE_2D, textures[name].tex || textures[name]);
      gl.uniform1i(pr.u[name], unit++);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fb : null);
    gl.viewport(0, 0, out ? out.w : canvas.width, out ? out.h : canvas.height);
  }
  const fill = () => { gl.bindVertexArray(plain); gl.drawArrays(gl.TRIANGLES, 0, 3); };

  function hsl(h, s, l) {
    s /= 100; l /= 100;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
    return [f(0), f(8), f(4)];
  }

  function writeBodies(system) {
    const H = window.innerHeight, list = system.particles;
    let n = 0;
    const put = (...v) => { if (n < MAX_BODIES) bodies.set(v, n++ * STRIDE); };
    for (let i = 0; i < list.length; i++) {
      const q = list[i];
      if (q.tint === undefined) { q.tint = hsl(q.hue, q.sat, q.lit); q.spin = Math.random() < 0.5 ? -1 : 1; }
      const x = q.x / H, y = 1 - q.y / H, k = q.opacity * (0.14 + q.size * 0.11) * (0.6 + q.bloom * 0.4);
      put(x, y, x, y, (q.vx * 60) / H, (-q.vy * 60) / H, q.spin * (0.13 + q.size * 0.05), 0.5,
        q.tint[0] * k, q.tint[1] * k, q.tint[2] * k, 0.026 + q.size * 0.007, 0.1 + q.size * 0.028);
    }
    const links = system.links;
    for (let i = 0; i < links.length; i += 3) {
      const a = list[links[i]], b = list[links[i + 1]], t = links[i + 2], k = t * 0.13;
      put(a.x / H, 1 - a.y / H, b.x / H, 1 - b.y / H, ((a.vx + b.vx) * 30) / H, (-(a.vy + b.vy) * 30) / H, a.spin * 0.2 * t, 0.42 * t,
        (a.tint[0] + b.tint[0]) * k, (a.tint[1] + b.tint[1]) * k, (a.tint[2] + b.tint[2]) * k, 0.03, 0.075);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, bodyBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, bodies.subarray(0, n * STRIDE));
    return n;
  }
  function drawBodies(out, n, glow) {
    use(prog.body, out, 0, {});
    gl.uniform1f(prog.body.u.glow, glow ? 1 : 0);
    gl.enable(gl.BLEND);
    if (glow) { gl.clear(gl.COLOR_BUFFER_BIT); gl.blendFunc(gl.ONE, gl.ONE); } else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(bodyArray);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    gl.disable(gl.BLEND);
  }

  let push = [0, 0, 0, 0], mouse = null, lastScroll = window.scrollY, scrollPush = 0;
  document.addEventListener('pointerdown', (e) => { push = [e.clientX / window.innerHeight, 1 - e.clientY / window.innerHeight, 1.5, 0.7]; }, { passive: true });

  function simulate(system, dt) {
    clock += dt;
    const H = window.innerHeight, N = noise;
    const now = system.mouseX > -100 ? [system.mouseX / H, 1 - system.mouseY / H] : null;
    const drag = now && mouse ? [(now[0] - mouse[0]) * 5, (now[1] - mouse[1]) * 5] : [0, 0];
    mouse = now;
    // Scrolling drags the air with it
    scrollPush += ((window.scrollY - lastScroll) / H) * 0.12;
    lastScroll = window.scrollY;
    const scroll = Math.max(-0.02, Math.min(0.02, scrollPush));
    scrollPush -= scroll;

    let p = prog.advectV;
    use(p, vel.b, dt, { V: vel.a, S: smoke.a, N });
    gl.uniform4f(p.u.mouse, now ? now[0] : -9, now ? now[1] : -9, drag[0], drag[1]);
    gl.uniform4f(p.u.push, ...push);
    gl.uniform1f(p.u.scroll, scroll);
    fill(); vel.swap();
    const n = writeBodies(system);
    drawBodies(vel.a, n, false);
    use(prog.curl, curl, dt, { V: vel.a }); fill();
    use(prog.vorticity, vel.b, dt, { V: vel.a, C: curl }); fill(); vel.swap();
    use(prog.diverge, div, dt, { V: vel.a }); fill();
    for (let i = 0; i < 14; i++) { use(prog.pressure, prs.b, dt, { P: prs.a, D: div }); fill(); prs.swap(); }
    use(prog.project, vel.b, dt, { V: vel.a, P: prs.a }); fill(); vel.swap();
    p = prog.advectS;
    use(p, smoke.b, dt, { V: vel.a, S: smoke.a, N });
    gl.uniform4f(p.u.push, ...push);
    fill(); smoke.swap();
    push = [0, 0, 0, 0];
    drawBodies(light, n, true);
  }

  let gain = 0;
  function draw() {
    use(prog.render, null, 0, { S: smoke.a, G: light, N: noise });
    gl.uniform1f(prog.render.u.gain, gain);
    gl.uniform1i(prog.render.u.steps, QUALITY[quality][1]);
    fill();
  }

  // ---------------------------------------------------------------- one frame, called by the particle system
  const particles = document.getElementById('particle-canvas');
  let last = 0, skip = false, slow = 0, seen = 0, off = false;
  const stop = () => { off = true; canvas.style.display = 'none'; };
  canvas.addEventListener('webglcontextlost', stop);

  window.Atmosphere = {
    frame(system, still) {
      if (off) return;
      // Full strength on the front page's opening screen, quiet behind anything you read
      const open = document.body.classList.contains('at-top');
      const goal = open ? 1 : 0.27;
      if (still) {
        for (let i = 0; i < 150; i++) simulate(system, 1 / 30);
        gain = goal;
        draw();
        return;
      }
      const now = performance.now(), gap = now - last;
      if (!last || gap > 400) { last = now; return; }
      // Behind text it moves slowly enough that every other frame will do
      skip = !open && !skip;
      if (skip) return;
      last = now;
      const dt = Math.min(gap / 1000, 1 / 20);
      if (!gain) { for (let i = 0; i < 40; i++) simulate(system, 1 / 30); gain = 0.001; }
      gain += (goal - gain) * (1 - Math.exp(-dt * 2.2));
      particles.style.opacity = open ? 1 : 0.3;
      simulate(system, dt);
      draw();

      // Too slow for this machine: a smaller picture first, then no smoke
      // (the last step allows for phones that cap every page at 30 fps to save power)
      if (++seen > 30) {
        slow += gap > (quality < QUALITY.length - 1 ? 26 : 45) * (open ? 1 : 2) ? 1 : -0.5;
        if (slow < 0) slow = 0;
        if (slow > 45) {
          slow = 0; seen = 0;
          if (quality < QUALITY.length - 1) { quality++; resize(); } else stop();
        }
      }
    },
    stats: () => ({ quality, width: canvas.width, height: canvas.height, gain, off }),
  };
})();

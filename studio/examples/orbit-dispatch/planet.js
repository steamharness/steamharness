// A small, seeded gas giant. Paint the texture once per destination, then
// composite the two halves of the ring behind and in front of the sphere.
const palette = {
  AZR: [[8, 36, 79], [42, 144, 180], [194, 251, 249]],
  EMB: [[77, 22, 45], [210, 84, 48], [255, 228, 152]],
  HAL: [[31, 29, 89], [111, 99, 195], [214, 225, 255]],
};
function generator(seed) {
  return () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296);
}
const random = generator(42);
const noise = Float32Array.from({ length: 256 * 256 }, random);
const sample = (x, y) => noise[(x & 255) + (y & 255) * 256];
const mix = (a, b, k) => a + (b - a) * k;
function field(x, y) {
  const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j;
  return mix(mix(sample(i,j), sample(i+1,j), u), mix(sample(i,j+1), sample(i+1,j+1), u), v);
}
const surfaces = new Map();
function planet(code) {
  if (surfaces.has(code)) return surfaces.get(code);
  const [low, mid, high] = palette[code];
  const surface = document.createElement('canvas');
  const size = surface.width = surface.height = 576;
  const ctx = surface.getContext('2d');
  const pixels = ctx.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const x = 2 * (i % size) / size - 1, y = 2 * Math.floor(i / size) / size - 1;
    if (x*x + y*y >= 1) continue;
    const z = Math.sqrt(1 - x*x - y*y);
    const longitude = Math.atan2(x,z);
    const latitude = y + .18*z + .085*field(4*longitude, 8*y) + .024*field(21*longitude, 42*y);
    const cloud = .45*field(2*longitude, 17*latitude) + .3*field(9*longitude, 65*latitude)
      + .17*field(46*longitude, 200*latitude) + .08*field(135*longitude, 410*latitude);
    const band = Math.max(0, Math.min(2, (cloud - .28) * 4.2));
    const day = Math.max(0, Math.min(1, .44*z - .78*x - .49*y));
    const edge = Math.pow(1 - z, 3);
    for (let c = 0; c < 3; c++) {
      const pigment = band < 1 ? mix(low[c],mid[c],band) : mix(mid[c],high[c],band - 1);
      const light = mix([5,13,32][c], pigment, .045 + .95 * Math.pow(day, .69));
      pixels.data[4*i+c] = light + high[c] * (edge * (.28 + day) + .17 * day ** 5);
    }
    pixels.data[4*i+3] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  surfaces.set(code, surface);
  return surface;
}

export function drawSky(canvas, code) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const scale = Math.min(devicePixelRatio, 2);
  canvas.width = w * scale;
  canvas.height = h * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  const rand = generator(283);
  const r = Math.min(h * .72, w * .174, 250);
  const cx = w * (w < 650 ? .84 : .756), cy = h * .51;
  const rgb = palette[code][1].join(',');
  const glow = ctx.createRadialGradient(cx-r*.55, cy-r*.48, 0, cx, cy, r*3.8);
  glow.addColorStop(0, `rgb(${rgb})`);
  glow.addColorStop(.45, `rgba(${rgb},.28)`);
  glow.addColorStop(1, '#071327');
  ctx.fillStyle = glow;
  ctx.fillRect(0,0,w,h);
  for (let i = 0; i < w*h/480; i++) {
    const x = rand()*w, y = rand()*h, s = rand()**6 * 1.3 + .45;
    ctx.fillStyle = `rgba(225,245,255,${.25 + rand()*.7})`;
    ctx.fillRect(x,y,s,s);
    if (s > 1.7) {
      ctx.fillRect(x-3,y+.5,8,.55);
      ctx.fillRect(x+.5,y-3,.55,8);
    }
  }
  ctx.translate(cx,cy);
  ctx.rotate(-.31);
  const ring = (radius, front, color, width) => {
    ctx.beginPath();
    ctx.ellipse(0, 0, r*radius, r*radius*.22, 0, front ? 0 : Math.PI, front ? Math.PI : 2*Math.PI);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  for (const front of [false, true]) {
    if (front) ctx.drawImage(planet(code), -r,-r,2*r,2*r);
    for (let i = 0; i < 120; i++) {
      const radius = 1.14 + .0055*i;
      if (i > 73 && i < 80 || i > 98 && i < 102) continue;
      const alpha = (.035 + rand()*.28) * Math.sin(Math.PI * i/120);
      ring(radius, front, `rgba(221,231,232,${alpha})`, Math.max(.5, r*.005));
    }
    ring(1.92, front, '#cef3ff80', .7);
    ring(2.58, front, '#cef3ff50', .7);
  }
  const x = -r*1.92, y = 0;
  ctx.fillStyle = '#d5fdff';
  ctx.beginPath(); ctx.arc(x,y,2.5,0,2*Math.PI); ctx.fill();
  ctx.beginPath(); ctx.arc(x,y,6,0,2*Math.PI); ctx.strokeStyle = '#c8fcffad'; ctx.stroke();
}

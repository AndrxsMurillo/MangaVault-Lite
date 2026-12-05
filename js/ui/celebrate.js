/**
 * Pequeña celebración al terminar un manga: confeti en un <canvas> durante ~1,6 s.
 * Sin librerías. Con «reducir movimiento» activado en el sistema no hay animación.
 */
// v4.6: sólo la paleta de la marca (morado, lavanda, blanco) y un toque dorado; menos piezas, más finas.
const COLORS = ['#8B5CF6', '#C4B5FD', '#F5F3FF', '#8B5CF6', '#C4B5FD', '#FBBF24'];

export function celebrate() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'confetti';
  canvas.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = innerWidth * dpr;
  canvas.height = innerHeight * dpr;
  document.body.append(canvas);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const pieces = Array.from({ length: 70 }, (_, i) => ({
    x: innerWidth / 2 + (Math.random() - 0.5) * 120,
    y: innerHeight * 0.35,
    vx: (Math.random() - 0.5) * 11,
    vy: -6 - Math.random() * 9,
    w: 3 + Math.random() * 4,
    h: 7 + Math.random() * 6,
    rot: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.35,
    color: COLORS[i % COLORS.length],
  }));
  const start = performance.now();
  const DURATION = 1600;
  const frame = (t) => {
    const k = (t - start) / DURATION;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of pieces) {
      p.vy += 0.32; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - Math.max(0, k - 0.6) / 0.4);
      ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (k < 1) requestAnimationFrame(frame); else canvas.remove();
  };
  requestAnimationFrame(frame);
}

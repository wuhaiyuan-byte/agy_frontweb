// Antigravity black-hole top bar — self-contained, no dependencies.
//
// Mounts into the slot the shared top bar reserves just left of the "new
// session" action. The label sits on the left; the animation fills the rest.

const DEFAULTS = {
  height: 32,
  width: 240,
  fontSize: 15,
  label: "Antigravity",
  accent: "#3b82f6", // the leading "A"
  ink: "#f8fafc", // the rest of the word
  // A 32px-tall bar needs a proportionally larger core to stay readable.
  minCore: 7,
  coreRatio: 0.22,
  particles: 90,
}

export function mountBlackHole(opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const host = document.getElementById("ag-blackhole-slot")
  if (!host) return null

  const wrap = document.createElement("div")
  wrap.id = "antigravity-topbar"
  wrap.style.cssText =
    `position:relative;display:flex;align-items:center;flex:none;` +
    `width:${o.width}px;height:${o.height}px;border-radius:999px;overflow:hidden;` +
    `background:#05050a;border:1px solid rgba(255,255,255,0.1);` +
    `box-shadow:0 4px 18px rgba(0,0,0,0.55);user-select:none;`

  const label = document.createElement("span")
  label.className = "ag-label"
  label.style.cssText =
    `flex:none;display:inline-flex;align-items:center;height:100%;` +
    `padding:0 6px 0 ${Math.round(o.fontSize * 1.05)}px;` +
    `font:600 ${o.fontSize}px/20px Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;` +
    `letter-spacing:0.02em;color:${o.ink};white-space:nowrap;z-index:1;`
  if (o.label) {
    const first = document.createElement("b")
    first.textContent = o.label[0]
    first.style.cssText = `color:${o.accent};font-weight:600;`
    label.append(first, o.label.slice(1))
  }

  const cvs = document.createElement("canvas")
  cvs.id = "ag-topbar-canvas"
  cvs.style.cssText = "display:block;flex:1 1 auto;min-width:0;height:100%;"

  wrap.append(label, cvs)
  host.appendChild(wrap)

  const ctx = cvs.getContext("2d")
  if (!ctx) return null

  const CFG = {
    buoyancy: 1.5,
    gravity: 1.6,
    bg: "#05050a",
    primary: "#22d3ee",
    secondary: "#a855f7",
    highlight: "#f8fafc",
    grid: "rgba(56, 189, 248, 0.09)",
    glow: "rgba(139, 92, 246, 0.35)",
  }
  let w = o.width
  let h = o.height
  let t = 0
  const bh = { x: w * 0.68, y: h / 2, tx: w * 0.68, ty: h / 2 }
  const ptr = { x: -999, y: -999, on: false }
  const pts = []

  function mkP(ry) {
    return {
      x: Math.random() * w,
      y: ry ? Math.random() * h : h + 10,
      vx: (Math.random() - 0.5) * 0.35,
      vy: -(0.18 + Math.random() * 0.45),
      s: 0.8 + Math.random() * 1.8,
      a: 0.25 + Math.random() * 0.75,
      ph: Math.random() * 6.28,
      c: Math.random(),
    }
  }

  function resize() {
    const r = cvs.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    w = Math.max(r.width, 60)
    h = r.height || o.height
    cvs.width = w * dpr
    cvs.height = h * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  // The element has to be in the document before it can be measured.
  resize()
  const count = Math.max(24, Math.min(o.particles, Math.round((o.particles * w) / 800)))
  for (let i = 0; i < count; i++) pts.push(mkP(true))
  window.addEventListener("resize", resize)
  new ResizeObserver(resize).observe(cvs)

  const setPtr = (cx, cy) => {
    const r = cvs.getBoundingClientRect()
    ptr.x = cx - r.left
    ptr.y = cy - r.top
    ptr.on = true
  }
  cvs.addEventListener("mousemove", (e) => setPtr(e.clientX, e.clientY))
  cvs.addEventListener("mouseleave", () => (ptr.on = false))
  cvs.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches[0]) setPtr(e.touches[0].clientX, e.touches[0].clientY)
    },
    { passive: true },
  )
  cvs.addEventListener("touchend", () => (ptr.on = false))

  let raf = 0
  function loop() {
    t += 0.016
    bh.tx = ptr.on ? w * 0.62 + (ptr.x - w * 0.62) * 0.22 : w * 0.62 + Math.sin(t * 0.45) * Math.min(26, w * 0.12)
    bh.ty = ptr.on ? h * 0.5 + (ptr.y - h * 0.5) * 0.28 : h * 0.5 + Math.cos(t * 0.7) * (h * 0.08)
    bh.x += (bh.tx - bh.x) * 0.05
    bh.y += (bh.ty - bh.y) * 0.06

    ctx.fillStyle = CFG.bg
    ctx.fillRect(0, 0, w, h)

    // 扭曲空间线
    ctx.strokeStyle = CFG.grid
    ctx.lineWidth = 0.75
    for (let r = 1; r <= 3; r++) {
      ctx.beginPath()
      const by = r * (h / 4)
      for (let i = 0; i <= 36; i++) {
        const px = (i / 36) * w
        let py = by + Math.sin(px * 0.015 + t * 1.2 + r) * 1.2
        const dx = bh.x - px
        const dy = bh.y - py
        const d = Math.hypot(dx, dy) + 12
        if (d < 135) py += dy * ((CFG.gravity * 220) / (d * d + 200)) * 3.2
        i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)
      }
      ctx.stroke()
    }

    // 反重力粒子
    const cr = Math.max(o.minCore, h * o.coreRatio)
    const pr = 150 * (0.7 + CFG.gravity * 0.3)
    for (const p of pts) {
      p.vy = Math.max(p.vy - 0.012 * CFG.buoyancy, -1.1 * CFG.buoyancy)
      p.vx += Math.sin(t * 1.8 + p.ph) * 0.008
      const dx = bh.x - p.x
      const dy = bh.y - p.y
      const d = Math.hypot(dx, dy)
      if (d < pr && d > 1) {
        const nx = dx / d
        const ny = dy / d
        const st = (1 - d / pr) * 0.16 * CFG.gravity
        p.vx += nx * st - ny * st * 1.35
        p.vy += ny * st + nx * st * 1.35
        if (d < cr * 1.35) {
          Object.assign(p, mkP(false))
          continue
        }
      }
      if (ptr.on) {
        const mdx = p.x - ptr.x
        const mdy = p.y - ptr.y
        const md = Math.hypot(mdx, mdy)
        if (md < 75 && md > 1) {
          const pu = (1 - md / 75) * 0.38
          p.vx += (mdx / md) * pu
          p.vy += (mdy / md) * pu - 0.06
        }
      }
      p.vx *= 0.965
      p.x += p.vx
      p.y += p.vy
      if (p.y < -10) {
        p.y = h + 8
        p.x = Math.random() * w
        p.vy = -(0.15 + Math.random() * 0.35) * CFG.buoyancy
      }
      if (p.x < -10) p.x = w + 8
      if (p.x > w + 10) p.x = -8
      ctx.globalAlpha = p.a * (0.65 + 0.35 * Math.sin(t * 2.5 + p.ph))
      ctx.fillStyle = p.c < 0.5 ? CFG.primary : p.c < 0.85 ? CFG.secondary : CFG.highlight
      ctx.beginPath()
      ctx.arc(p.x, p.y, p.s, 0, 6.28)
      ctx.fill()
    }
    ctx.globalAlpha = 1

    // 黑洞奇点与吸积盘
    ctx.save()
    ctx.translate(bh.x, bh.y)
    const ag = ctx.createRadialGradient(0, 0, cr * 0.8, 0, 0, cr * 5.5)
    ag.addColorStop(0, CFG.glow)
    ag.addColorStop(1, "rgba(0,0,0,0)")
    ctx.fillStyle = ag
    ctx.beginPath()
    ctx.arc(0, 0, cr * 5.5, 0, 6.28)
    ctx.fill()
    ctx.save()
    ctx.rotate(-0.18 + Math.sin(t * 0.6) * 0.04)
    const dg = ctx.createLinearGradient(-cr * 4.2, 0, cr * 4.2, 0)
    dg.addColorStop(0, "rgba(0,0,0,0)")
    dg.addColorStop(0.25, CFG.secondary)
    dg.addColorStop(0.5, CFG.highlight)
    dg.addColorStop(0.75, CFG.primary)
    dg.addColorStop(1, "rgba(0,0,0,0)")
    ctx.strokeStyle = dg
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.ellipse(0, 0, cr * 3.8, cr * 0.95, 0, 0, 6.28)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = "#020205"
    ctx.beginPath()
    ctx.arc(0, 0, cr, 0, 6.28)
    ctx.fill()
    ctx.strokeStyle = CFG.highlight
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(0, 0, cr + 0.4, 0, 6.28)
    ctx.stroke()
    ctx.restore()

    raf = requestAnimationFrame(loop)
  }
  loop()

  return {
    el: wrap,
    destroy() {
      cancelAnimationFrame(raf)
      window.removeEventListener("resize", resize)
      wrap.remove()
    },
  }
}

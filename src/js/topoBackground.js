/**
 * Interactive theme-synced background engine for CRZ ImageKit.
 * Modes:
 *   - 'topo'    : Smoothed-Bezier topographic contour lines (0.02 distortion)
 *   - 'lattice' : Critically-damped hexagonal warped lattice (no wobble/bounce)
 *   - 'graph'   : Quiet drifting proximity graph
 *   - 'stars'   : Sparse slow-drifting 4-plane starfield parallax
 *   - 'solid'   : Flat --bg fill (0% idle CPU/GPU)
 *
 * Pauses automatically when the window blurs, tab is hidden, or mode is 'solid'.
 */

import { themeBackground } from './state.js';

export function initTopoBackground() {
  const canvas = document.getElementById('topo-bg');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const pointer = {
    x: -9999,
    y: -9999,
    sx: -9999,
    sy: -9999,
    inside: false,
    strength: 0,
  };

  let mode = themeBackground || 'graph';
  let width = 0;
  let height = 0;
  let rafId = null;
  let active = !document.hidden;
  let lastTime = performance.now();

  // Theme colors resolved from --surface-l / --surface-h / --surface-c / --accent-rgb
  let bgFill = '#1a1b1f';
  let lineTuple = [225, 228, 236];
  let accentTuple = [105, 168, 141];
  let lineRgb = '225, 228, 236';
  let accentRgb = '105, 168, 141';
  let midRgb = '155, 185, 174';
  let liftFactor = 1;

  function oklchToRgb(lPct, c, hDeg) {
    const L = lPct / 100;
    const hr = (hDeg * Math.PI) / 180;
    const a = c * Math.cos(hr);
    const b = c * Math.sin(hr);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const rL = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const gL = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bL = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    const enc = (v) => {
      const x = Math.max(0, Math.min(1, v));
      return Math.round((x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055) * 255);
    };
    return [enc(rL), enc(gL), enc(bL)];
  }

  function mixColor(t, alpha) {
    const r = Math.round(lineTuple[0] + (accentTuple[0] - lineTuple[0]) * t);
    const g = Math.round(lineTuple[1] + (accentTuple[1] - lineTuple[1]) * t);
    const b = Math.round(lineTuple[2] + (accentTuple[2] - lineTuple[2]) * t);
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(4)})`;
  }

  function syncTheme() {
    const rootStyle = getComputedStyle(document.documentElement);
    const surfaceL = parseFloat(rootStyle.getPropertyValue('--surface-l')) || 22.0;
    const surfaceH = parseFloat(rootStyle.getPropertyValue('--surface-h'));
    const surfaceC = parseFloat(rootStyle.getPropertyValue('--surface-c'));
    const h = Number.isFinite(surfaceH) ? surfaceH : 277;
    const c = Number.isFinite(surfaceC) ? surfaceC : 0.011;

    const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor.trim() : '';
    const isTransparent = !bodyBg || bodyBg === 'transparent' || bodyBg === 'rgba(0, 0, 0, 0)';
    if (!isTransparent) {
      bgFill = bodyBg;
    } else {
      const [br, bg, bb] = oklchToRgb(surfaceL, c, h);
      bgFill = `rgb(${br}, ${bg}, ${bb})`;
    }

    const lineL = Math.min(94, surfaceL + 58);
    lineTuple = oklchToRgb(lineL, Math.min(0.06, c * 1.8), h);
    lineRgb = `${lineTuple[0]}, ${lineTuple[1]}, ${lineTuple[2]}`;

    const accentRaw = rootStyle.getPropertyValue('--accent-rgb').trim();
    const parts = accentRaw.split(',').map((n) => parseInt(n.trim(), 10));
    accentTuple = parts.length === 3 && parts.every(Number.isFinite) ? parts : [105, 168, 141];
    accentRgb = `${accentTuple[0]}, ${accentTuple[1]}, ${accentTuple[2]}`;
    midRgb = `${Math.round(accentTuple[0] * 0.52 + lineTuple[0] * 0.48)}, ${Math.round(accentTuple[1] * 0.52 + lineTuple[1] * 0.48)}, ${Math.round(accentTuple[2] * 0.52 + lineTuple[2] * 0.48)}`;

    liftFactor = Math.max(0.78, Math.min(1.15, 1 + (surfaceL - 22.0) * 0.012));
  }

  // ─────────────────────────────────────────────────────────────
  // 1. TOPOGRAPHIC CONTOUR LINES (Smoothed Bezier Isolines)
  // ─────────────────────────────────────────────────────────────
  const topo = (() => {
    const cell = 13;
    const levels = [-0.95, -0.68, -0.41, -0.14, 0.14, 0.41, 0.68, 0.95, 1.22];
    let cols = 0;
    let rows = 0;
    let baseField = null;
    let curField = null;

    function fieldBase(x, y) {
      const nx = x * 0.0046;
      const ny = y * 0.0046;
      return (
        Math.sin(nx * 1.35 + Math.cos(ny * 1.15)) * 0.55 +
        Math.cos(ny * 1.65 - nx * 0.85) * 0.45 +
        Math.sin((nx + ny) * 0.9 + 1.2) * 0.32
      );
    }

    function resize(w, h) {
      cols = Math.ceil(w / cell) + 3;
      rows = Math.ceil(h / cell) + 3;
      baseField = new Float32Array(cols * rows);
      curField = new Float32Array(cols * rows);
      for (let r = 0; r < rows; r += 1) {
        const y = (r - 1) * cell;
        for (let c = 0; c < cols; c += 1) {
          baseField[r * cols + c] = fieldBase((c - 1) * cell, y);
        }
      }
    }

    function interp(v1, v2, level) {
      const d = v2 - v1;
      return Math.abs(d) < 1e-5 ? 0.5 : (level - v1) / d;
    }

    function smoothAndTrace(pts, closed) {
      const n = pts.length;
      if (n < 2) return;
      if (n === 2) {
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        return;
      }

      let cur = pts;
      for (let pass = 0; pass < 2; pass += 1) {
        const next = new Array(n);
        for (let i = 0; i < n; i += 1) {
          if (!closed && (i === 0 || i === n - 1)) {
            next[i] = cur[i];
            continue;
          }
          const p0 = cur[(i - 1 + n) % n];
          const p1 = cur[i];
          const p2 = cur[(i + 1) % n];
          next[i] = {
            x: p0.x * 0.25 + p1.x * 0.5 + p2.x * 0.25,
            y: p0.y * 0.25 + p1.y * 0.5 + p2.y * 0.25,
          };
        }
        cur = next;
      }

      if (closed) {
        ctx.moveTo((cur[n - 1].x + cur[0].x) * 0.5, (cur[n - 1].y + cur[0].y) * 0.5);
        for (let i = 0; i < n; i += 1) {
          const p = cur[i];
          const q = cur[(i + 1) % n];
          ctx.quadraticCurveTo(p.x, p.y, (p.x + q.x) * 0.5, (p.y + q.y) * 0.5);
        }
        ctx.closePath();
      } else {
        ctx.moveTo(cur[0].x, cur[0].y);
        for (let i = 1; i < n - 1; i += 1) {
          const p = cur[i];
          const q = cur[i + 1];
          ctx.quadraticCurveTo(p.x, p.y, (p.x + q.x) * 0.5, (p.y + q.y) * 0.5);
        }
        ctx.lineTo(cur[n - 1].x, cur[n - 1].y);
      }
    }

    function draw(t) {
      if (!baseField || !curField) return;
      const radius = 225;
      const inv2SigmaSq = 1 / (2 * (radius * 0.46) * (radius * 0.46));
      const bump = 0.02 * pointer.strength;
      const drift = Math.sin(t * 0.3) * 0.024;

      for (let r = 0; r < rows; r += 1) {
        const y = (r - 1) * cell;
        const dy = y - pointer.sy;
        const dySq = dy * dy;
        for (let c = 0; c < cols; c += 1) {
          const x = (c - 1) * cell;
          const idx = r * cols + c;
          let val = baseField[idx] + drift;
          if (bump > 0.0005) {
            const dx = x - pointer.sx;
            const dSq = dx * dx + dySq;
            if (dSq < radius * radius * 1.8) {
              val += Math.exp(-dSq * inv2SigmaSq) * bump;
            }
          }
          curField[idx] = val;
        }
      }

      ctx.lineWidth = 1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const majorAlpha = 0.075 * liftFactor;
      const minorAlpha = 0.042 * liftFactor;

      for (let li = 0; li < levels.length; li += 1) {
        const level = levels[li];
        const isMajor = li % 2 === 0;
        const adj = new Map();

        const link = (idA, xA, yA, idB, xB, yB) => {
          if (idA === idB) return;
          let a = adj.get(idA);
          if (!a) adj.set(idA, { x: xA, y: yA, n1: idB, n2: -1 });
          else if (a.n1 === -1) a.n1 = idB;
          else a.n2 = idB;

          let b = adj.get(idB);
          if (!b) adj.set(idB, { x: xB, y: yB, n1: idA, n2: -1 });
          else if (b.n1 === -1) b.n1 = idA;
          else b.n2 = idA;
        };

        for (let r = 0; r < rows - 1; r += 1) {
          const y = (r - 1) * cell;
          const rowOff = r * cols;
          const nextOff = (r + 1) * cols;

          for (let c = 0; c < cols - 1; c += 1) {
            const tl = curField[rowOff + c];
            const tr = curField[rowOff + c + 1];
            const br = curField[nextOff + c + 1];
            const bl = curField[nextOff + c];

            let mask = 0;
            if (tl > level) mask |= 8;
            if (tr > level) mask |= 4;
            if (br > level) mask |= 2;
            if (bl > level) mask |= 1;
            if (mask === 0 || mask === 15) continue;

            const x = (c - 1) * cell;
            const topId = (rowOff + c) * 2;
            const leftId = topId + 1;
            const botId = (nextOff + c) * 2;
            const rightId = (rowOff + c + 1) * 2 + 1;

            const topX = x + interp(tl, tr, level) * cell;
            const rightY = y + interp(tr, br, level) * cell;
            const botX = x + interp(bl, br, level) * cell;
            const leftY = y + interp(tl, bl, level) * cell;

            switch (mask) {
              case 1:
              case 14:
                link(leftId, x, leftY, botId, botX, y + cell);
                break;
              case 2:
              case 13:
                link(botId, botX, y + cell, rightId, x + cell, rightY);
                break;
              case 3:
              case 12:
                link(leftId, x, leftY, rightId, x + cell, rightY);
                break;
              case 4:
              case 11:
                link(topId, topX, y, rightId, x + cell, rightY);
                break;
              case 5:
                link(leftId, x, leftY, topId, topX, y);
                link(botId, botX, y + cell, rightId, x + cell, rightY);
                break;
              case 6:
              case 9:
                link(topId, topX, y, botId, botX, y + cell);
                break;
              case 7:
              case 8:
                link(leftId, x, leftY, topId, topX, y);
                break;
              case 10:
                link(leftId, x, leftY, botId, botX, y + cell);
                link(topId, topX, y, rightId, x + cell, rightY);
                break;
              default:
                break;
            }
          }
        }

        ctx.beginPath();
        const visited = new Set();
        const walk = (startId, closed) => {
          const pts = [];
          let currId = startId;
          while (currId !== -1 && !visited.has(currId)) {
            visited.add(currId);
            const node = adj.get(currId);
            if (!node) break;
            pts.push({ x: node.x, y: node.y });
            if (node.n1 !== -1 && !visited.has(node.n1)) currId = node.n1;
            else if (node.n2 !== -1 && !visited.has(node.n2)) currId = node.n2;
            else currId = -1;
          }
          smoothAndTrace(pts, closed);
        };

        for (const [id, node] of adj) {
          if (node.n2 === -1 && !visited.has(id)) walk(id, false);
        }
        for (const [id] of adj) {
          if (!visited.has(id)) walk(id, true);
        }

        const base = isMajor ? majorAlpha : minorAlpha;
        if (pointer.strength > 0.01) {
          const g = ctx.createRadialGradient(pointer.sx, pointer.sy, 0, pointer.sx, pointer.sy, 275);
          const peak = (isMajor ? 0.16 : 0.095) * pointer.strength;
          g.addColorStop(0, `rgba(${accentRgb}, ${Math.min(0.32, base + peak).toFixed(4)})`);
          g.addColorStop(0.65, `rgba(${midRgb}, ${(base + peak * 0.28).toFixed(4)})`);
          g.addColorStop(1, `rgba(${lineRgb}, ${base.toFixed(4)})`);
          ctx.strokeStyle = g;
        } else {
          ctx.strokeStyle = `rgba(${lineRgb}, ${base.toFixed(4)})`;
        }
        ctx.stroke();
      }
    }

    return { resize, draw };
  })();

  // ─────────────────────────────────────────────────────────────
  // 2. WARPED LATTICE STRUCTURE (Critically-damped Hex Lattice)
  // ─────────────────────────────────────────────────────────────
  const lattice = (() => {
    let nodes = [];
    let edges = [];

    function resize(w, h) {
      nodes = [];
      edges = [];
      const size = 28;
      const hexW = Math.sqrt(3) * size;
      const hexH = 1.5 * size;
      const cols = Math.ceil(w / hexW) + 3;
      const rows = Math.ceil(h / hexH) + 3;
      const map = new Map();
      const edgeSet = new Set();

      const getNode = (x, y) => {
        const key = `${Math.round(x)},${Math.round(y)}`;
        if (map.has(key)) return map.get(key);
        const idx = nodes.length;
        nodes.push({ bx: x, by: y, x, y, prox: 0 });
        map.set(key, idx);
        return idx;
      };

      for (let r = -1; r < rows; r += 1) {
        for (let c = -1; c < cols; c += 1) {
          const cx = c * hexW + (r % 2 ? hexW * 0.5 : 0);
          const cy = r * hexH;
          const ring = [];
          for (let k = 0; k < 6; k += 1) {
            const ang = (Math.PI / 3) * k - Math.PI / 6;
            ring.push(getNode(cx + Math.cos(ang) * size, cy + Math.sin(ang) * size));
          }
          for (let k = 0; k < 6; k += 1) {
            const a = ring[k];
            const b = ring[(k + 1) % 6];
            const ek = a < b ? `${a}-${b}` : `${b}-${a}`;
            if (!edgeSet.has(ek)) {
              edgeSet.add(ek);
              edges.push([a, b]);
            }
          }
        }
      }
    }

    function draw() {
      const radius = 195;
      const radiusSq = radius * radius;

      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        let tx = n.bx;
        let ty = n.by;
        let prox = 0;

        if (pointer.strength > 0.005) {
          const dx = n.bx - pointer.sx;
          const dy = n.by - pointer.sy;
          const distSq = dx * dx + dy * dy;
          if (distSq < radiusSq && distSq > 0.001) {
            const dist = Math.sqrt(distSq);
            const f = 1 - dist / radius;
            prox = f * f * pointer.strength;
            const warp = Math.sin(f * Math.PI) * 9.5 * pointer.strength;
            tx += (dx / dist) * warp;
            ty += (dy / dist) * warp;
          }
        }

        // Smooth critically-damped settling (zero bounce/wobble)
        n.x += (tx - n.x) * 0.11;
        n.y += (ty - n.y) * 0.11;
        n.prox = prox;
      }

      const baseAlpha = 0.05 * liftFactor;
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(${lineRgb}, ${baseAlpha.toFixed(4)})`;
      ctx.beginPath();
      for (let i = 0; i < edges.length; i += 1) {
        const a = nodes[edges[i][0]];
        const b = nodes[edges[i][1]];
        if (a.prox < 0.02 && b.prox < 0.02) {
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
        }
      }
      ctx.stroke();

      for (let i = 0; i < edges.length; i += 1) {
        const a = nodes[edges[i][0]];
        const b = nodes[edges[i][1]];
        const p = (a.prox + b.prox) * 0.5;
        if (p >= 0.02) {
          ctx.strokeStyle = mixColor(p * 0.85, Math.min(0.24, baseAlpha + p * 0.13));
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }

      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        if (n.prox > 0.08) {
          ctx.fillStyle = mixColor(n.prox, Math.min(0.36, n.prox * 0.24));
          ctx.beginPath();
          ctx.arc(n.x, n.y, 1.3 + n.prox * 0.7, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    return { resize, draw };
  })();

  // ─────────────────────────────────────────────────────────────
  // 3. QUIET PROXIMITY GRAPH
  // ─────────────────────────────────────────────────────────────
  const graph = (() => {
    let pts = [];

    function resize(w, h) {
      const count = Math.max(48, Math.min(110, Math.round((w * h) / 14500)));
      pts = [];
      for (let i = 0; i < count; i += 1) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 3 + Math.random() * 5;
        pts.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          r: 1.1 + Math.random() * 0.8,
        });
      }
    }

    function draw(_t, dt, w, h) {
      const cursorLinkR = 185;
      const nodeLinkR = 128;
      const activeHalo = 240;

      for (let i = 0; i < pts.length; i += 1) {
        const p = pts[i];
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.x < -10) p.x = w + 10;
        if (p.x > w + 10) p.x = -10;
        if (p.y < -10) p.y = h + 10;
        if (p.y > h + 10) p.y = -10;
      }

      if (pointer.strength > 0.01) {
        ctx.lineWidth = 1;
        for (let i = 0; i < pts.length; i += 1) {
          const a = pts[i];
          const da = Math.hypot(a.x - pointer.sx, a.y - pointer.sy);
          if (da > activeHalo) continue;
          const fa = 1 - da / activeHalo;

          if (da < cursorLinkR) {
            const fc = (1 - da / cursorLinkR) * pointer.strength;
            ctx.strokeStyle = mixColor(0.95, Math.min(0.42, fc * fc * 0.28));
            ctx.beginPath();
            ctx.moveTo(pointer.sx, pointer.sy);
            ctx.lineTo(a.x, a.y);
            ctx.stroke();
          }

          for (let j = i + 1; j < pts.length; j += 1) {
            const b = pts[j];
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            if (d < nodeLinkR) {
              const db = Math.hypot(b.x - pointer.sx, b.y - pointer.sy);
              if (db > activeHalo) continue;
              const fb = 1 - db / activeHalo;
              const strength = (1 - d / nodeLinkR) * Math.min(fa, fb) * pointer.strength;
              ctx.strokeStyle = mixColor(0.65, Math.min(0.38, strength * 0.34));
              ctx.beginPath();
              ctx.moveTo(a.x, a.y);
              ctx.lineTo(b.x, b.y);
              ctx.stroke();
            }
          }
        }
      }

      for (let i = 0; i < pts.length; i += 1) {
        const p = pts[i];
        let prox = 0;
        if (pointer.strength > 0.01) {
          const d = Math.hypot(p.x - pointer.sx, p.y - pointer.sy);
          if (d < activeHalo) prox = Math.pow(1 - d / activeHalo, 1.5) * pointer.strength;
        }
        ctx.fillStyle = mixColor(prox * 0.9, Math.min(0.82, 0.14 * liftFactor + prox * 0.52));
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r + prox * 0.85, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    return { resize, draw };
  })();

  // ─────────────────────────────────────────────────────────────
  // 4. STARFIELD PARALLAX (Sparse 4-Plane Slow Drift)
  // ─────────────────────────────────────────────────────────────
  const stars = (() => {
    let list = [];
    let nx = 0;
    let ny = 0;
    const pad = 64;
    const layers = [
      { shift: 3, rMin: 0.55, rMax: 0.85, aMin: 0.12, aMax: 0.24, drift: 0.45, ratio: 0.44 },
      { shift: 7, rMin: 0.75, rMax: 1.10, aMin: 0.20, aMax: 0.36, drift: 0.85, ratio: 0.30 },
      { shift: 12, rMin: 1.00, rMax: 1.40, aMin: 0.32, aMax: 0.52, drift: 1.45, ratio: 0.18 },
      { shift: 19, rMin: 1.25, rMax: 1.75, aMin: 0.46, aMax: 0.68, drift: 2.20, ratio: 0.08 },
    ];

    function resize(w, h) {
      list = [];
      const total = Math.max(60, Math.min(155, Math.round((w * h) / 11500)));
      for (let li = 0; li < layers.length; li += 1) {
        const spec = layers[li];
        const count = Math.max(5, Math.round(total * spec.ratio));
        for (let i = 0; i < count; i += 1) {
          list.push({
            x: -pad + Math.random() * (w + pad * 2),
            y: -pad + Math.random() * (h + pad * 2),
            r: spec.rMin + Math.random() * (spec.rMax - spec.rMin),
            baseAlpha: spec.aMin + Math.random() * (spec.aMax - spec.aMin),
            layer: li,
            phase: Math.random() * Math.PI * 2,
            twinkleSpeed: 0.4 + Math.random() * 0.75,
            tinted: li >= 2 && Math.random() < 0.38,
          });
        }
      }
    }

    function draw(t, dt, w, h) {
      const targetNx = pointer.inside ? (pointer.x / w - 0.5) * 2 : 0;
      const targetNy = pointer.inside ? (pointer.y / h - 0.5) * 2 : 0;
      nx += (targetNx - nx) * 0.065;
      ny += (targetNy - ny) * 0.065;

      for (let i = 0; i < list.length; i += 1) {
        const s = list[i];
        const spec = layers[s.layer];

        s.x -= spec.drift * dt;
        s.y -= spec.drift * 0.22 * dt;
        if (s.x < -pad) s.x = w + pad;
        if (s.y < -pad) s.y = h + pad;

        const sx = s.x - nx * spec.shift;
        const sy = s.y - ny * spec.shift;
        if (sx < -8 || sx > w + 8 || sy < -8 || sy > h + 8) continue;

        const twinkle = 0.88 + 0.12 * Math.sin(t * s.twinkleSpeed + s.phase);
        const alpha = Math.min(0.88, s.baseAlpha * twinkle * liftFactor);
        const tintAmt = s.tinted ? 0.85 : 0.18;

        if (s.layer === 3) {
          const glowR = s.r * 3.4;
          const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, glowR);
          halo.addColorStop(0, mixColor(tintAmt, alpha * 0.34));
          halo.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = mixColor(tintAmt, alpha);
        ctx.beginPath();
        ctx.arc(sx, sy, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    return { resize, draw };
  })();

  const engines = { topo, lattice, graph, stars };

  function resizeActiveEngine() {
    const eng = engines[mode];
    if (eng && width > 0 && height > 0) {
      eng.resize(width, height);
    }
  }

  function resize() {
    syncTheme();
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    resizeActiveEngine();
    drawFrame(performance.now(), 0);
  }

  function drawFrame(now, dt = 0.016) {
    const t = now * 0.001;

    if (pointer.inside) {
      pointer.sx += (pointer.x - pointer.sx) * 0.14;
      pointer.sy += (pointer.y - pointer.sy) * 0.14;
      pointer.strength += (1 - pointer.strength) * 0.1;
    } else {
      pointer.strength += (0 - pointer.strength) * 0.06;
      if (pointer.strength < 0.002) pointer.strength = 0;
    }

    ctx.fillStyle = bgFill;
    ctx.fillRect(0, 0, width, height);

    const eng = engines[mode];
    if (eng) {
      eng.draw(t, dt, width, height);
    }
  }

  function loop(now) {
    if (!active || mode === 'solid') {
      rafId = null;
      return;
    }
    const dt = Math.min(0.033, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    drawFrame(now, dt);
    rafId = requestAnimationFrame(loop);
  }

  function start() {
    if (mode === 'solid') return;
    if (!active) active = true;
    if (!rafId) {
      lastTime = performance.now();
      rafId = requestAnimationFrame(loop);
    }
  }

  function stop() {
    active = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function setMode(nextMode) {
    const resolved = nextMode === 'solid' || engines[nextMode] ? nextMode : 'graph';
    const changed = resolved !== mode;
    mode = resolved;
    if (changed) {
      resizeActiveEngine();
    }
    if (mode === 'solid') {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      drawFrame(performance.now(), 0);
    } else {
      drawFrame(performance.now(), 0);
      if (!document.hidden) start();
    }
  }

  function onPointerTrack(e) {
    if (!pointer.inside) {
      pointer.sx = e.clientX;
      pointer.sy = e.clientY;
    }
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.inside = true;
    if (!rafId && !document.hidden && mode !== 'solid') start();
  }

  window.addEventListener('resize', resize);
  window.addEventListener('theme-changed', (ev) => {
    syncTheme();
    const nextBg = ev?.detail?.background || document.documentElement.dataset.themeBg || mode;
    if (nextBg !== mode) {
      setMode(nextBg);
    } else {
      drawFrame(performance.now(), 0);
    }
  });

  // Capture phase ensures the background tracks the cursor cleanly even over
  // UI panels/widgets that call stopPropagation().
  window.addEventListener('pointermove', onPointerTrack, { capture: true, passive: true });
  window.addEventListener('mousemove', onPointerTrack, { capture: true, passive: true });

  document.documentElement.addEventListener('mouseleave', () => {
    pointer.inside = false;
  });

  window.addEventListener('blur', () => {
    pointer.inside = false;
    stop();
  });

  window.addEventListener('focus', () => {
    if (mode !== 'solid') start();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else if (mode !== 'solid') start();
  });

  resize();
  if (!document.hidden && mode !== 'solid') {
    start();
  }
}

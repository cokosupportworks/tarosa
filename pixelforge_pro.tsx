import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Layers, Image as ImageIcon, Type, Wand2, Pipette, Brush, Eraser,
  Sliders, Sparkles, Download, Plus, Trash2, Eye, EyeOff, Lock, Unlock,
  ArrowUp, ArrowDown, ZoomIn, ZoomOut, Maximize, Undo2, Redo2,
  Check, RefreshCw, Sun, Contrast, Droplet, Move, MousePointer,
  Bookmark, Copy, Aperture, ShieldAlert, FileImage
} from 'lucide-react';

// ============================================================================
// 1. 純粋アルゴリズム・ピクセル演算エンジン (AI不使用・高速数学フィルタ群)
// ============================================================================

// RGBからYUV色空間への変換（人間の視覚に近い色差計算用）
const rgbToYuv = (r, g, b) => {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const u = -0.14713 * r - 0.28886 * g + 0.436 * b;
  const v = 0.615 * r - 0.51499 * g - 0.10001 * b;
  return [y, u, v];
};

// YUV空間での色差（輝度変化に強く、影や照明ムラを許容しやすい距離計算）
const colorDistanceYUV = (r1, g1, b1, r2, g2, b2) => {
  const [y1, u1, v1] = rgbToYuv(r1, g1, b1);
  const [y2, u2, v2] = rgbToYuv(r2, g2, b2);
  // 輝度(Y)の重みを少し下げ、色相・彩度(U, V)の差を重視する
  const dy = (y1 - y2) * 0.45;
  const du = (u1 - u2) * 1.2;
  const dv = (v1 - v2) * 1.2;
  return Math.sqrt(dy * dy + du * du + dv * dv);
};

// RGB空間でのユークリッド距離（エッジ検出用）
const colorDistanceRGB = (r1, g1, b1, r2, g2, b2) => {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
};

// hexadecimalカラーをRGBに変換
const hexToRgb = (hex) => {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
};

// ① 四隅サンプリング＋外周シード・フラッドフィル（純粋アルゴリズム自動背景消去）
const applyAutoFloodFillErase = (origData, maskData, width, height, tolerance = 38, softness = 15) => {
  const src = origData.data;
  const msk = maskData.data;
  const visited = new Uint8Array(width * height);

  // 四隅のピクセル色をサンプリング
  const corners = [
    0,
    width - 1,
    (height - 1) * width,
    (height - 1) * width + (width - 1)
  ];
  const bgSamples = corners.map(idx => [src[idx * 4], src[idx * 4 + 1], src[idx * 4 + 2]]);

  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;

  // 外周ピクセルを初期シードとして登録
  for (let x = 0; x < width; x++) {
    const topIdx = x;
    const botIdx = (height - 1) * width + x;
    visited[topIdx] = 1; queue[tail++] = topIdx;
    visited[botIdx] = 1; queue[tail++] = botIdx;
  }
  for (let y = 1; y < height - 1; y++) {
    const leftIdx = y * width;
    const rightIdx = y * width + (width - 1);
    visited[leftIdx] = 1; queue[tail++] = leftIdx;
    visited[rightIdx] = 1; queue[tail++] = rightIdx;
  }

  const maxDist = tolerance + softness;

  while (head < tail) {
    const curr = queue[head++];
    const pIdx = curr * 4;
    const r = src[pIdx], g = src[pIdx + 1], b = src[pIdx + 2];

    // 四隅のいずれかの背景色と近いか判定
    let minDist = 9999;
    for (let i = 0; i < bgSamples.length; i++) {
      const d = colorDistanceYUV(r, g, b, bgSamples[i][0], bgSamples[i][1], bgSamples[i][2]);
      if (d < minDist) minDist = d;
    }

    if (minDist <= maxDist) {
      // 許容値以内なら完全透明、ソフトネス範囲ならグラデーション透明化
      let alphaFactor = 0;
      if (minDist > tolerance && softness > 0) {
        alphaFactor = (minDist - tolerance) / softness;
      }
      const newAlpha = Math.round(msk[pIdx + 3] * alphaFactor);
      msk[pIdx + 3] = newAlpha;

      // 十分に背景と判定されたピクセルのみ隣接ピクセルへ伝播させる
      if (minDist <= tolerance + softness * 0.5) {
        const cx = curr % width;
        const cy = (curr / width) | 0;

        if (cx > 0) {
          const n = curr - 1;
          if (!visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cx < width - 1) {
          const n = curr + 1;
          if (!visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy > 0) {
          const n = curr - width;
          if (!visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy < height - 1) {
          const n = curr + width;
          if (!visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
      }
    }
  }
};

// ② YUV色空間によるソフト・クロマキー（特定色域の滑らかな消去）
const applyChromaKeyErase = (origData, maskData, targetRgb, tolerance = 35, softness = 20) => {
  const src = origData.data;
  const msk = maskData.data;
  const [tr, tg, tb] = targetRgb;
  const len = src.length;
  const maxDist = tolerance + softness;

  for (let i = 0; i < len; i += 4) {
    const r = src[i], g = src[i + 1], b = src[i + 2];
    const dist = colorDistanceYUV(r, g, b, tr, tg, tb);
    if (dist <= tolerance) {
      msk[i + 3] = 0;
    } else if (dist < maxDist && softness > 0) {
      const factor = (dist - tolerance) / softness;
      msk[i + 3] = Math.min(msk[i + 3], Math.round(255 * factor));
    }
  }
};

// ③ モルフォロジー演算（マスクの収縮 Choke / 膨張 Expand）
const applyMaskMorphology = (alphaChannel, width, height, chokeAmount) => {
  if (chokeAmount === 0) return new Uint8ClampedArray(alphaChannel);
  const radius = Math.abs(Math.round(chokeAmount));
  const isErode = chokeAmount > 0; // 正の値なら内側へ削る（収縮）
  const temp = new Uint8ClampedArray(width * height);
  const output = new Uint8ClampedArray(width * height);

  // 水平パス
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      let best = isErode ? 255 : 0;
      const startX = Math.max(0, x - radius);
      const endX = Math.min(width - 1, x + radius);
      for (let kx = startX; kx <= endX; kx++) {
        const val = alphaChannel[rowOffset + kx];
        if (isErode) {
          if (val < best) best = val;
        } else {
          if (val > best) best = val;
        }
      }
      temp[rowOffset + x] = best;
    }
  }

  // 垂直パス
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let best = isErode ? 255 : 0;
      const startY = Math.max(0, y - radius);
      const endY = Math.min(height - 1, y + radius);
      for (let ky = startY; ky <= endY; ky++) {
        const val = temp[ky * width + x];
        if (isErode) {
          if (val < best) best = val;
        } else {
          if (val > best) best = val;
        }
      }
      output[y * width + x] = best;
    }
  }
  return output;
};

// ④ 高速セパラブル・ボックスブラー（マスクの境界ぼかし Feather用）
const applySeparableBlur = (alphaChannel, width, height, radius) => {
  const r = Math.round(radius);
  if (r <= 0) return alphaChannel;
  const temp = new Uint8ClampedArray(width * height);
  const output = new Uint8ClampedArray(width * height);

  // 水平方向平均化
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0, count = 0;
      const sx = Math.max(0, x - r);
      const ex = Math.min(width - 1, x + r);
      for (let kx = sx; kx <= ex; kx++) {
        sum += alphaChannel[rowOffset + kx];
        count++;
      }
      temp[rowOffset + x] = (sum / count) | 0;
    }
  }

  // 垂直方向平均化
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0, count = 0;
      const sy = Math.max(0, y - r);
      const ey = Math.min(height - 1, y + r);
      for (let ky = sy; ky <= ey; ky++) {
        sum += temp[ky * width + x];
        count++;
      }
      output[y * width + x] = (sum / count) | 0;
    }
  }
  return output;
};

// ⑤ ルックアップテーブル(LUT)を用いた超高速色調補正＋デフリンジ＋ライトラップ合成
const processImageLayerPipeline = (layer, bgAverageColor) => {
  const { width, height, originalImageData, maskCanvas, adjustments, edgeRefinement } = layer;
  if (!originalImageData || !maskCanvas) return null;

  const src = originalImageData.data;
  const mskCtx = maskCanvas.getContext('2d');
  const mskData = mskCtx.getImageData(0, 0, width, height).data;

  // アルファチャンネルの抽出
  let alpha = new Uint8ClampedArray(width * height);
  for (let i = 0; i < alpha.length; i++) {
    alpha[i] = mskData[i * 4 + 3];
  }

  // 1. 境界の収縮・膨張 (Choke)
  if (edgeRefinement.choke !== 0) {
    alpha = applyMaskMorphology(alpha, width, height, edgeRefinement.choke);
  }

  // 2. 境界のぼかし (Feather) - 2回パスでガウシアン近似
  if (edgeRefinement.feather > 0) {
    alpha = applySeparableBlur(alpha, width, height, edgeRefinement.feather);
    alpha = applySeparableBlur(alpha, width, height, Math.max(1, (edgeRefinement.feather / 2) | 0));
  }

  // 3. 明るさ・コントラスト・ガンマ用のLUT（0〜255の事前計算表）を作成
  const lut = new Uint8ClampedArray(256);
  const bOffset = (adjustments.brightness / 100) * 255;
  const cFactor = (259 * (adjustments.contrast + 255)) / (255 * (259 - adjustments.contrast));
  for (let i = 0; i < 256; i++) {
    let val = cFactor * (i - 128) + 128 + bOffset;
    lut[i] = Math.max(0, Math.min(255, val));
  }

  const satFactor = 1 + adjustments.saturation / 100;
  const warmthShift = adjustments.warmth * 0.8; // 色温度（赤み・青み）
  const tintShift = adjustments.tint * 0.6;     // 色かぶり補正（緑・マゼンタ）

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext('2d');
  const outImgData = outCtx.createImageData(width, height);
  const dst = outImgData.data;

  const doDefringe = edgeRefinement.defringe;
  const lightWrapStrength = edgeRefinement.lightWrap / 100;
  const [bgR, bgG, bgB] = bgAverageColor || [128, 128, 128];

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x;
      const pIdx = idx * 4;
      const a = alpha[idx];

      if (a === 0) {
        dst[pIdx + 3] = 0;
        continue;
      }

      let r = src[pIdx];
      let g = src[pIdx + 1];
      let b = src[pIdx + 2];

      // 4. デフリンジ処理（半透明境界ピクセルの色を、内側の不透明な被写体ピクセルの色で置換して背景色残りを除去）
      if (doDefringe && a > 0 && a < 235) {
        let bestA = a;
        const searchR = 3;
        const sy = Math.max(0, y - searchR), ey = Math.min(height - 1, y + searchR);
        const sx = Math.max(0, x - searchR), ex = Math.min(width - 1, x + searchR);
        for (let ky = sy; ky <= ey; ky += 2) {
          for (let kx = sx; kx <= ex; kx += 2) {
            const nIdx = ky * width + kx;
            if (alpha[nIdx] > bestA) {
              bestA = alpha[nIdx];
              const npIdx = nIdx * 4;
              r = src[npIdx];
              g = src[npIdx + 1];
              b = src[npIdx + 2];
            }
          }
        }
      }

      // LUT適用（明るさ・コントラスト）
      r = lut[r];
      g = lut[g];
      b = lut[b];

      // 彩度調整
      if (satFactor !== 1) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * satFactor;
        g = gray + (g - gray) * satFactor;
        b = gray + (b - gray) * satFactor;
      }

      // 色温度・ティント調整
      if (warmthShift !== 0 || tintShift !== 0) {
        r += warmthShift;
        b -= warmthShift;
        g += tintShift;
      }

      // 5. ライトラップ（背景の光が被写体のエッジに回り込むプロ向け合成効果）
      if (lightWrapStrength > 0 && a < 245) {
        const edgeWeight = Math.pow(1 - a / 255, 1.4) * lightWrapStrength;
        r = r * (1 - edgeWeight) + bgR * edgeWeight;
        g = g * (1 - edgeWeight) + bgG * edgeWeight;
        b = b * (1 - edgeWeight) + bgB * edgeWeight;
      }

      dst[pIdx] = Math.max(0, Math.min(255, r));
      dst[pIdx + 1] = Math.max(0, Math.min(255, g));
      dst[pIdx + 2] = Math.max(0, Math.min(255, b));
      dst[pIdx + 3] = a;
    }
  }

  outCtx.putImageData(outImgData, 0, 0);
  return outCanvas;
};

// ============================================================================
// 2. Photoshop超えの「スーパーテキスト・レンダリングエンジン」
// ============================================================================

const TEXT_STYLE_PRESETS = [
  {
    id: 'youtuber_gold',
    name: '実況ゴールド（3重フチ＋立体）',
    style: {
      fontFamily: '"Hiragino Kaku Gothic ProN", "Meiryo", sans-serif',
      fontSize: 68,
      fontWeight: '900',
      fillType: 'gradient',
      color1: '#FFF6A9',
      color2: '#F59E0B',
      gradAngle: 90,
      strokes: [
        { color: '#000000', width: 18 },
        { color: '#FFFFFF', width: 10 },
        { color: '#78350F', width: 4 }
      ],
      shadow: { enabled: true, color: 'rgba(0,0,0,0.75)', blur: 12, offsetX: 0, offsetY: 8 },
      extrude3D: { enabled: true, depth: 8, color: '#451A03', angle: 45 },
      bevel: { enabled: true, strength: 4 }
    }
  },
  {
    id: 'cyber_neon',
    name: 'サイバーネオン発光',
    style: {
      fontFamily: '"Impact", "Arial Black", sans-serif',
      fontSize: 72,
      fontWeight: '900',
      fillType: 'gradient',
      color1: '#E0F2FE',
      color2: '#38BDF8',
      gradAngle: 90,
      strokes: [
        { color: '#0284C7', width: 10 },
        { color: '#FFFFFF', width: 3 }
      ],
      shadow: { enabled: true, color: '#0EA5E9', blur: 32, offsetX: 0, offsetY: 0 },
      extrude3D: { enabled: false, depth: 0, color: '#000000', angle: 45 },
      bevel: { enabled: false, strength: 0 }
    }
  },
  {
    id: 'pop_variety',
    name: 'TVテロップ風（ポップ赤白）',
    style: {
      fontFamily: '"Hiragino Maru Gothic ProN", "Rounded Mplus 1c", sans-serif',
      fontSize: 64,
      fontWeight: '900',
      fillType: 'solid',
      color1: '#EF4444',
      color2: '#DC2626',
      gradAngle: 90,
      strokes: [
        { color: '#1E293B', width: 16 },
        { color: '#FFFFFF', width: 9 }
      ],
      shadow: { enabled: true, color: 'rgba(0,0,0,0.5)', blur: 6, offsetX: 4, offsetY: 6 },
      extrude3D: { enabled: true, depth: 5, color: '#0F172A', angle: 60 },
      bevel: { enabled: true, strength: 3 }
    }
  },
  {
    id: 'chrome_metal',
    name: '重厚クロームメタル',
    style: {
      fontFamily: 'Georgia, serif',
      fontSize: 70,
      fontWeight: 'bold',
      fillType: 'gradient',
      color1: '#F8FAFC',
      color2: '#475569',
      gradAngle: 90,
      strokes: [
        { color: '#0F172A', width: 14 },
        { color: '#94A3B8', width: 6 },
        { color: '#1E293B', width: 2 }
      ],
      shadow: { enabled: true, color: 'rgba(0,0,0,0.85)', blur: 16, offsetX: 0, offsetY: 10 },
      extrude3D: { enabled: true, depth: 10, color: '#020617', angle: 45 },
      bevel: { enabled: true, strength: 5 }
    }
  }
];

const renderRichTextToCanvas = (layer) => {
  const { text, textStyle } = layer;
  const lines = (text || 'TEXT').split('\n');
  const fontSize = textStyle.fontSize || 64;
  const fontSpec = `${textStyle.fontWeight || '900'} ${fontSize}px ${textStyle.fontFamily || 'sans-serif'}`;

  // サイズ計測用の一時Canvas
  const tempCanvas = document.createElement('canvas');
  const tempCtx = tempCanvas.getContext('2d');
  tempCtx.font = fontSpec;

  let maxLineWidth = 0;
  lines.forEach(line => {
    const w = tempCtx.measureText(line).width;
    if (w > maxLineWidth) maxLineWidth = w;
  });

  const lineHeight = fontSize * 1.25;
  const padding = 80; // フチやシャドウ・3D押し出しが見切れないための余白
  const width = Math.max(120, Math.ceil(maxLineWidth + padding * 2));
  const height = Math.max(80, Math.ceil(lines.length * lineHeight + padding * 2));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext('2d');

  ctx.font = fontSpec;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const centerX = width / 2;
  const startY = height / 2 - ((lines.length - 1) * lineHeight) / 2;

  // 1. ドロップシャドウ / アウターグロー描画パス
  if (textStyle.shadow?.enabled) {
    ctx.save();
    ctx.shadowColor = textStyle.shadow.color;
    ctx.shadowBlur = textStyle.shadow.blur;
    ctx.shadowOffsetX = textStyle.shadow.offsetX;
    ctx.shadowOffsetY = textStyle.shadow.offsetY;
    const outerStrokeWidth = textStyle.strokes?.length > 0 ? textStyle.strokes[0].width : 0;
    lines.forEach((line, i) => {
      const y = startY + i * lineHeight;
      if (outerStrokeWidth > 0) {
        ctx.lineWidth = outerStrokeWidth;
        ctx.strokeStyle = textStyle.strokes[0].color;
        ctx.strokeText(line, centerX, y);
      } else {
        ctx.fillStyle = textStyle.color1;
        ctx.fillText(line, centerX, y);
      }
    });
    ctx.restore();
  }

  // 2. 3D押し出し（立体化）パス
  if (textStyle.extrude3D?.enabled && textStyle.extrude3D.depth > 0) {
    ctx.save();
    const depth = textStyle.extrude3D.depth;
    const rad = ((textStyle.extrude3D.angle || 45) * Math.PI) / 180;
    const stepX = Math.cos(rad);
    const stepY = Math.sin(rad);
    const baseStrokeWidth = textStyle.strokes?.length > 0 ? textStyle.strokes[0].width : 0;

    ctx.fillStyle = textStyle.extrude3D.color;
    ctx.strokeStyle = textStyle.extrude3D.color;
    ctx.lineWidth = baseStrokeWidth;

    for (let d = depth; d >= 1; d--) {
      const ox = centerX + stepX * d;
      const oyOffset = stepY * d;
      lines.forEach((line, i) => {
        const y = startY + i * lineHeight + oyOffset;
        if (baseStrokeWidth > 0) ctx.strokeText(line, ox, y);
        ctx.fillText(line, ox, y);
      });
    }
    ctx.restore();
  }

  // 3. 多重ストローク（外側の太いフチから順番に重ね描き）
  if (textStyle.strokes && textStyle.strokes.length > 0) {
    textStyle.strokes.forEach(st => {
      if (st.width > 0) {
        ctx.save();
        ctx.lineWidth = st.width * 2;
        ctx.strokeStyle = st.color;
        lines.forEach((line, i) => {
          ctx.strokeText(line, centerX, startY + i * lineHeight);
        });
        ctx.restore();
      }
    });
  }

  // 4. 文字本体の塗り（単色または線形グラデーション）
  ctx.save();
  if (textStyle.fillType === 'gradient') {
    const grad = ctx.createLinearGradient(0, startY - fontSize / 2, 0, startY + (lines.length - 0.5) * lineHeight);
    grad.addColorStop(0, textStyle.color1);
    grad.addColorStop(0.5, textStyle.color1);
    grad.addColorStop(1, textStyle.color2);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = textStyle.color1;
  }

  lines.forEach((line, i) => {
    ctx.fillText(line, centerX, startY + i * lineHeight);
  });
  ctx.restore();

  // 5. 擬似ベベル＆エンボス（内側のハイライトでぷっくりした立体感を付与）
  if (textStyle.bevel?.enabled && textStyle.bevel.strength > 0) {
    ctx.save();
    ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    lines.forEach((line, i) => {
      ctx.fillText(line, centerX - 1.5, startY + i * lineHeight - 2);
    });
    ctx.restore();
  }

  return outCanvas;
};

// ============================================================================
// 3. サンプル画像ジェネレーター（起動直後にすぐ全機能を試せる合成デモ用素材）
// ============================================================================

const createDemoStudioLayers = () => {
  // 1. 背景レイヤー（美しい夕暮れのグラデーションと幾何学グリッド）
  const bgW = 800, bgH = 540;
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = bgW; bgCanvas.height = bgH;
  const bgCtx = bgCanvas.getContext('2d');

  const skyGrad = bgCtx.createLinearGradient(0, 0, 0, bgH);
  skyGrad.addColorStop(0, '#0F172A');
  skyGrad.addColorStop(0.55, '#3B0764');
  skyGrad.addColorStop(1, '#F97316');
  bgCtx.fillStyle = skyGrad;
  bgCtx.fillRect(0, 0, bgW, bgH);

  // 夕日
  const sunGrad = bgCtx.createRadialGradient(bgW * 0.72, bgH * 0.55, 10, bgW * 0.72, bgH * 0.55, 150);
  sunGrad.addColorStop(0, '#FEF08A');
  sunGrad.addColorStop(0.4, '#F97316');
  sunGrad.addColorStop(1, 'rgba(249, 115, 22, 0)');
  bgCtx.fillStyle = sunGrad;
  bgCtx.beginPath();
  bgCtx.arc(bgW * 0.72, bgH * 0.55, 150, 0, Math.PI * 2);
  bgCtx.fill();

  const bgOrigData = bgCtx.getImageData(0, 0, bgW, bgH);
  const bgMaskCanvas = document.createElement('canvas');
  bgMaskCanvas.width = bgW; bgMaskCanvas.height = bgH;
  const bgMaskCtx = bgMaskCanvas.getContext('2d');
  bgMaskCtx.fillStyle = '#FFFFFF';
  bgMaskCtx.fillRect(0, 0, bgW, bgH);

  // 2. 被写体レイヤー（スタジオ撮影風のグリーンバック付きキャラクターイラスト）
  // → ユーザーがワンクリックで「自動背景消去」や「スポイト色域透過」を体験できるように単色背景を持たせる
  const subW = 420, subH = 420;
  const subCanvas = document.createElement('canvas');
  subCanvas.width = subW; subCanvas.height = subH;
  const subCtx = subCanvas.getContext('2d');

  // 鮮やかなグリーンバック背景（自動消去やクロマキーのテストに最適）
  subCtx.fillStyle = '#10B981';
  subCtx.fillRect(0, 0, subW, subH);

  // 被写体（レトロフューチャーなロボット・クリスタル球体）を描画
  subCtx.save();
  subCtx.translate(subW / 2, subH / 2 + 10);

  // 本体のボディ
  const bodyGrad = subCtx.createRadialGradient(-30, -40, 20, 0, 0, 140);
  bodyGrad.addColorStop(0, '#F8FAFC');
  bodyGrad.addColorStop(0.5, '#94A3B8');
  bodyGrad.addColorStop(1, '#1E293B');
  subCtx.fillStyle = bodyGrad;
  subCtx.beginPath();
  subCtx.arc(0, 0, 130, 0, Math.PI * 2);
  subCtx.fill();
  subCtx.lineWidth = 6;
  subCtx.strokeStyle = '#0F172A';
  subCtx.stroke();

  // バイザー（目）
  const visorGrad = subCtx.createLinearGradient(-80, -30, 80, 20);
  visorGrad.addColorStop(0, '#06B6D4');
  visorGrad.addColorStop(1, '#3B82F6');
  subCtx.fillStyle = visorGrad;
  subCtx.beginPath();
  subCtx.roundRect(-85, -38, 170, 56, 28);
  subCtx.fill();
  subCtx.lineWidth = 5;
  subCtx.strokeStyle = '#020617';
  subCtx.stroke();

  // ハイライト
  subCtx.fillStyle = 'rgba(255,255,255,0.75)';
  subCtx.beginPath();
  subCtx.ellipse(-40, -65, 36, 16, -0.3, 0, Math.PI * 2);
  subCtx.fill();

  // アンテナリング
  subCtx.strokeStyle = '#F59E0B';
  subCtx.lineWidth = 10;
  subCtx.beginPath();
  subCtx.arc(0, -145, 18, 0, Math.PI * 2);
  subCtx.stroke();
  subCtx.restore();

  const subOrigData = subCtx.getImageData(0, 0, subW, subH);
  const subMaskCanvas = document.createElement('canvas');
  subMaskCanvas.width = subW; subMaskCanvas.height = subH;
  const subMaskCtx = subMaskCanvas.getContext('2d');
  subMaskCtx.fillStyle = '#FFFFFF';
  subMaskCtx.fillRect(0, 0, subW, subH);

  const bgLayer = {
    id: 'layer-bg-1',
    name: '夕暮れサイバー背景',
    type: 'image',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'source-over',
    x: 400,
    y: 270,
    scale: 1,
    rotation: 0,
    width: bgW,
    height: bgH,
    originalImageData: bgOrigData,
    maskCanvas: bgMaskCanvas,
    processedCanvas: bgCanvas,
    adjustments: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 },
    edgeRefinement: { choke: 0, feather: 0, defringe: false, lightWrap: 0 }
  };

  const subjectLayer = {
    id: 'layer-sub-2',
    name: '被写体（グリーンバック素材）',
    type: 'image',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'source-over',
    x: 310,
    y: 280,
    scale: 0.85,
    rotation: 0,
    width: subW,
    height: subH,
    originalImageData: subOrigData,
    maskCanvas: subMaskCanvas,
    processedCanvas: subCanvas,
    adjustments: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 },
    edgeRefinement: { choke: 1, feather: 2, defringe: true, lightWrap: 25 }
  };

  const presetStyle = JSON.parse(JSON.stringify(TEXT_STYLE_PRESETS[0].style));
  const textLayer = {
    id: 'layer-text-3',
    name: 'タイトルロゴ文字',
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'source-over',
    x: 430,
    y: 120,
    scale: 0.85,
    rotation: -3,
    text: 'PIXEL FORGE',
    textStyle: presetStyle,
    processedCanvas: null,
    width: 400,
    height: 150
  };
  const renderedText = renderRichTextToCanvas(textLayer);
  textLayer.processedCanvas = renderedText;
  textLayer.width = renderedText.width;
  textLayer.height = renderedText.height;

  // レイヤー配列は先頭が一番上（前面）になるように格納
  return [textLayer, subjectLayer, bgLayer];
};

// ============================================================================
// 4. メインアプリケーションコンポーネント
// ============================================================================

export default function App() {
  const [layers, setLayers] = useState([]);
  const [activeLayerId, setActiveLayerId] = useState(null);
  const [activeTool, setActiveTool] = useState('move'); // 'move' | 'magic' | 'eyedropper' | 'brush_erase' | 'brush_restore'
  const [rightTab, setRightTab] = useState('cutout');   // 'cutout' | 'edge' | 'adjust' | 'text'

  // キャンバス表示・ズーム状態
  const [canvasSize] = useState({ width: 800, height: 540 });
  const [zoom, setZoom] = useState(0.95);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [bgPreviewMode, setBgPreviewMode] = useState('checker'); // 'checker' | 'dark' | 'light' | 'magenta'

  // ツール別パラメータ
  const [floodTolerance, setFloodTolerance] = useState(38);
  const [floodSoftness, setFloodSoftness] = useState(16);
  const [pickedColor, setPickedColor] = useState('#10B981');
  const [chromaTolerance, setChromaTolerance] = useState(40);
  const [chromaSoftness, setChromaSoftness] = useState(20);

  // 手動ブラシ＆エッジ保護パラメータ
  const [brushSize, setBrushSize] = useState(36);
  const [brushHardness, setBrushHardness] = useState(65);
  const [brushOpacity, setBrushOpacity] = useState(100);
  const [edgeProtectMode, setEdgeProtectMode] = useState(true);
  const [edgeThreshold, setEdgeThreshold] = useState(42);

  // アセットストック（スタンプ再利用トレイ）
  const [savedStamps, setSavedStamps] = useState([]);
  // 通知トースト
  const [toastMsg, setToastMsg] = useState('グリーンバックの被写体レイヤーを選択中！「自動背景消去」をワンクリックで試せます');

  // Undo / Redo 履歴スタック（マスク編集や自動消去の復元用）
  const [historyStack, setHistoryStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  // Refs
  const viewportCanvasRef = useRef(null);
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef({ x: 0, y: 0, layerX: 0, layerY: 0 });
  const brushEdgeSampleRef = useRef(null);
  const cursorPosRef = useRef({ x: -999, y: -999, visible: false });

  const showToast = useCallback((msg) => {
    setToastMsg(msg);
  }, []);

  // 初期化：デモプロジェクトの生成
  useEffect(() => {
    const initialLayers = createDemoStudioLayers();
    setLayers(initialLayers);
    setActiveLayerId('layer-sub-2'); // 切り抜き対象レイヤーを初期選択
  }, []);

  const activeLayer = layers.find(l => l.id === activeLayerId) || null;

  // レイヤー選択時に適切なタブへ自動切り替え
  const handleSelectLayer = (id) => {
    setActiveLayerId(id);
    const target = layers.find(l => l.id === id);
    if (target?.type === 'text') {
      setRightTab('text');
      if (activeTool !== 'move') setActiveTool('move');
    } else if (target?.type === 'image' && rightTab === 'text') {
      setRightTab('cutout');
    }
  };

  // 背面にある背景レイヤーの平均色を算出（ライトラップ＆自動カラーマッチ用）
  const getBackgroundAverageColor = useCallback((targetLayerId, currentLayers) => {
    const idx = currentLayers.findIndex(l => l.id === targetLayerId);
    // ターゲットより背面にある最初の表示画像レイヤーを探す
    for (let i = idx + 1; i < currentLayers.length; i++) {
      const bg = currentLayers[i];
      if (bg.visible && bg.type === 'image' && bg.originalImageData) {
        const data = bg.originalImageData.data;
        let r = 0, g = 0, b = 0, count = 0;
        const step = 4 * 40; // 高速サンプリング
        for (let j = 0; j < data.length; j += step) {
          if (data[j + 3] > 128) {
            r += data[j]; g += data[j + 1]; b += data[j + 2];
            count++;
          }
        }
        if (count > 0) return [(r / count) | 0, (g / count) | 0, (b / count) | 0];
      }
    }
    return [128, 128, 128];
  }, []);

  // 現在のマスク状態をUndo履歴に保存
  const pushMaskHistory = useCallback((layer) => {
    if (!layer || layer.type !== 'image' || !layer.maskCanvas) return;
    const ctx = layer.maskCanvas.getContext('2d');
    const snapshot = ctx.getImageData(0, 0, layer.width, layer.height);
    setHistoryStack(prev => [...prev.slice(-14), { layerId: layer.id, maskData: snapshot }]);
    setRedoStack([]);
  }, []);

  // Undo実行
  const handleUndo = () => {
    if (historyStack.length === 0) return;
    const last = historyStack[historyStack.length - 1];
    setHistoryStack(prev => prev.slice(0, -1));

    setLayers(prevLayers => prevLayers.map(l => {
      if (l.id !== last.layerId) return l;
      const ctx = l.maskCanvas.getContext('2d');
      const currentSnapshot = ctx.getImageData(0, 0, l.width, l.height);
      setRedoStack(rPrev => [...rPrev, { layerId: l.id, maskData: currentSnapshot }]);

      ctx.putImageData(last.maskData, 0, 0);
      const bgAvg = getBackgroundAverageColor(l.id, prevLayers);
      const updatedCanvas = processImageLayerPipeline(l, bgAvg);
      return { ...l, processedCanvas: updatedCanvas };
    }));
    showToast('操作を1つ元に戻しました (Undo)');
  };

  // Redo実行
  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack(prev => prev.slice(0, -1));

    setLayers(prevLayers => prevLayers.map(l => {
      if (l.id !== next.layerId) return l;
      const ctx = l.maskCanvas.getContext('2d');
      const currentSnapshot = ctx.getImageData(0, 0, l.width, l.height);
      setHistoryStack(hPrev => [...hPrev, { layerId: l.id, maskData: currentSnapshot }]);

      ctx.putImageData(next.maskData, 0, 0);
      const bgAvg = getBackgroundAverageColor(l.id, prevLayers);
      const updatedCanvas = processImageLayerPipeline(l, bgAvg);
      return { ...l, processedCanvas: updatedCanvas };
    }));
    showToast('操作をやり直しました (Redo)');
  };

  // ============================================================================
  // 5. メインビューポートのリアルタイム合成レンダリング
  // ============================================================================
  const renderMainViewport = useCallback(() => {
    const canvas = viewportCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const { width, height } = canvasSize;

    ctx.clearRect(0, 0, width, height);

    // 1. 背景プレビュー描画（透過確認用の市松模様 or 単色確認背景）
    if (bgPreviewMode === 'checker') {
      const tileSize = 16;
      for (let y = 0; y < height; y += tileSize) {
        for (let x = 0; x < width; x += tileSize) {
          ctx.fillStyle = ((x / tileSize + y / tileSize) & 1) === 0 ? '#1E293B' : '#0F172A';
          ctx.fillRect(x, y, tileSize, tileSize);
        }
      }
    } else if (bgPreviewMode === 'dark') {
      ctx.fillStyle = '#090D16';
      ctx.fillRect(0, 0, width, height);
    } else if (bgPreviewMode === 'light') {
      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(0, 0, width, height);
    } else if (bgPreviewMode === 'magenta') {
      // 切り抜き残し（フリンジ）を厳密にチェックするためのプロ用マゼンタ背景
      ctx.fillStyle = '#EC4899';
      ctx.fillRect(0, 0, width, height);
    }

    // 2. 下のレイヤー（配列の末尾）から順番に合成描画
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      if (!layer.visible || !layer.processedCanvas) continue;

      ctx.save();
      ctx.globalAlpha = (layer.opacity ?? 100) / 100;
      ctx.globalCompositeOperation = layer.blendMode || 'source-over';
      ctx.translate(layer.x, layer.y);
      ctx.rotate(((layer.rotation || 0) * Math.PI) / 180);
      ctx.scale(layer.scale || 1, layer.scale || 1);
      ctx.drawImage(layer.processedCanvas, -layer.width / 2, -layer.height / 2);
      ctx.restore();
    }

    // 3. 選択中レイヤーのバウンディングボックス描画
    if (activeLayer && activeLayer.visible) {
      ctx.save();
      ctx.translate(activeLayer.x, activeLayer.y);
      ctx.rotate(((activeLayer.rotation || 0) * Math.PI) / 180);
      const sw = activeLayer.width * (activeLayer.scale || 1);
      const sh = activeLayer.height * (activeLayer.scale || 1);

      ctx.strokeStyle = '#38BDF8';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(-sw / 2, -sh / 2, sw, sh);
      ctx.setLineDash([]);

      // 四隅のハンドル
      const corners = [
        [-sw / 2, -sh / 2], [sw / 2, -sh / 2],
        [-sw / 2, sh / 2], [sw / 2, sh / 2]
      ];
      ctx.fillStyle = '#0284C7';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.5;
      corners.forEach(([cx, cy]) => {
        ctx.beginPath();
        ctx.arc(cx, cy, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });
      ctx.restore();
    }

    // 4. ブラシツール選択時のリアルタイム円形カーソル表示
    if ((activeTool === 'brush_erase' || activeTool === 'brush_restore') && cursorPosRef.current.visible) {
      const { x, y } = cursorPosRef.current;
      const scaledRadius = (brushSize / 2) * (activeLayer?.scale || 1);
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, Math.max(2, scaledRadius), 0, Math.PI * 2);
      ctx.strokeStyle = activeTool === 'brush_erase' ? '#F43F5E' : '#10B981';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // 硬さ（内側のコア範囲）のガイド円
      if (brushHardness < 95) {
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, scaledRadius * (brushHardness / 100)), 0, Math.PI * 2);
        ctx.setLineDash([2, 2]);
        ctx.strokeStyle = 'rgba(255,255,255,0.6)';
        ctx.stroke();
      }
      ctx.restore();
    }
  }, [layers, activeLayer, canvasSize, bgPreviewMode, activeTool, brushSize, brushHardness]);

  useEffect(() => {
    renderMainViewport();
  }, [renderMainViewport]);

  // ============================================================================
  // 6. 背景消去・マスク加工アクション群
  // ============================================================================

  // ワンクリック自動背景消去（四隅サンプリング＋外周Flood Fill）
  const handleAutoFloodFillErase = () => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    pushMaskHistory(activeLayer);

    const mskCtx = activeLayer.maskCanvas.getContext('2d');
    const mskData = mskCtx.getImageData(0, 0, activeLayer.width, activeLayer.height);

    applyAutoFloodFillErase(
      activeLayer.originalImageData,
      mskData,
      activeLayer.width,
      activeLayer.height,
      floodTolerance,
      floodSoftness
    );

    mskCtx.putImageData(mskData, 0, 0);
    const bgAvg = getBackgroundAverageColor(activeLayer.id, layers);
    const newProcessed = processImageLayerPipeline(activeLayer, bgAvg);

    setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, processedCanvas: newProcessed } : l));
    showToast('四隅サンプリング＋外周Flood Fillで背景を一発透過しました！');
  };

  // 色域指定クロマキー消去の実行
  const handleApplyChromaKey = (customRgb = null) => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    pushMaskHistory(activeLayer);

    const targetRgb = customRgb || hexToRgb(pickedColor);
    const mskCtx = activeLayer.maskCanvas.getContext('2d');
    const mskData = mskCtx.getImageData(0, 0, activeLayer.width, activeLayer.height);

    applyChromaKeyErase(
      activeLayer.originalImageData,
      mskData,
      targetRgb,
      chromaTolerance,
      chromaSoftness
    );

    mskCtx.putImageData(mskData, 0, 0);
    const bgAvg = getBackgroundAverageColor(activeLayer.id, layers);
    const newProcessed = processImageLayerPipeline(activeLayer, bgAvg);

    setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, processedCanvas: newProcessed } : l));
    showToast('指定した色域をYUV色空間距離で滑らかに透明化しました！');
  };

  // マスクを完全初期状態（不透明）にリセット
  const handleResetMask = () => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    pushMaskHistory(activeLayer);

    const mskCtx = activeLayer.maskCanvas.getContext('2d');
    mskCtx.fillStyle = '#FFFFFF';
    mskCtx.fillRect(0, 0, activeLayer.width, activeLayer.height);

    const bgAvg = getBackgroundAverageColor(activeLayer.id, layers);
    const newProcessed = processImageLayerPipeline(activeLayer, bgAvg);
    setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, processedCanvas: newProcessed } : l));
    showToast('透過マスクをリセットし、元画像を完全復元しました');
  };

  // エッジなじませ・色調補正パラメータの更新（非破壊リアルタイム反映）
  const updateImageLayerParams = (category, key, value) => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    setLayers(prev => prev.map(l => {
      if (l.id !== activeLayer.id) return l;
      const updated = {
        ...l,
        [category]: {
          ...l[category],
          [key]: value
        }
      };
      const bgAvg = getBackgroundAverageColor(l.id, prev);
      updated.processedCanvas = processImageLayerPipeline(updated, bgAvg);
      return updated;
    }));
  };

  // 背面の背景レイヤーの色温度・トーンに被写体をワンクリックで自動マッチング
  const handleAutoColorMatch = () => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    const bgAvg = getBackgroundAverageColor(activeLayer.id, layers);
    const [bgR, bgG, bgB] = bgAvg;

    // 背景の赤み・青みバランスと緑・マゼンタバランスから最適な補正量を算出
    const targetWarmth = Math.max(-50, Math.min(50, Math.round((bgR - bgB) * 0.35)));
    const targetTint = Math.max(-40, Math.min(40, Math.round((bgG - (bgR + bgB) / 2) * 0.25)));

    setLayers(prev => prev.map(l => {
      if (l.id !== activeLayer.id) return l;
      const updated = {
        ...l,
        adjustments: {
          ...l.adjustments,
          warmth: targetWarmth,
          tint: targetTint
        },
        edgeRefinement: {
          ...l.edgeRefinement,
          lightWrap: Math.max(l.edgeRefinement.lightWrap, 35)
        }
      };
      updated.processedCanvas = processImageLayerPipeline(updated, bgAvg);
      return updated;
    }));
    showToast(`背面レイヤーの色調（RGB: ${bgR},${bgG},${bgB}）を解析し、色温度とライトラップを自動調和しました！`);
  };

  // ============================================================================
  // 7. キャンバス上のマウス/タッチ操作（移動・スポイト・エッジ保護ブラシ）
  // ============================================================================

  // ビューポート座標からレイヤー内部のローカルピクセル座標への逆変換
  const viewportToLayerCoords = (vx, vy, layer) => {
    const dx = vx - layer.x;
    const dy = vy - layer.y;
    const rad = (-(layer.rotation || 0) * Math.PI) / 180;
    const rx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ry = dx * Math.sin(rad) + dy * Math.cos(rad);
    const scale = layer.scale || 1;
    const lx = rx / scale + layer.width / 2;
    const ly = ry / scale + layer.height / 2;
    return { lx, ly };
  };

  // 手動ブラシ（硬さグラデーション＆エッジ自動保護アルゴリズム内蔵）のストローク処理
  const applyBrushDab = (lx, ly, isErase) => {
    if (!activeLayer || activeLayer.type !== 'image') return;
    const { width, height, originalImageData, maskCanvas } = activeLayer;
    const radius = Math.max(1, brushSize / 2);
    const cx = Math.round(lx);
    const cy = Math.round(ly);

    if (cx < -radius || cx >= width + radius || cy < -radius || cy >= height + radius) return;

    const mskCtx = maskCanvas.getContext('2d');
    const startX = Math.max(0, Math.floor(cx - radius));
    const endX = Math.min(width - 1, Math.ceil(cx + radius));
    const startY = Math.max(0, Math.floor(cy - radius));
    const endY = Math.min(height - 1, Math.ceil(cy + radius));
    const boxW = endX - startX + 1;
    const boxH = endY - startY + 1;
    if (boxW <= 0 || boxH <= 0) return;

    const subMask = mskCtx.getImageData(startX, startY, boxW, boxH);
    const mData = subMask.data;
    const origData = originalImageData.data;

    // ブラシ中心のピクセル色を基準色として取得（エッジ保護モード用）
    const clampedCx = Math.max(0, Math.min(width - 1, cx));
    const clampedCy = Math.max(0, Math.min(height - 1, cy));
    const centerIdx = (clampedCy * width + clampedCx) * 4;
    const refColor = brushEdgeSampleRef.current || [
      origData[centerIdx],
      origData[centerIdx + 1],
      origData[centerIdx + 2]
    ];

    const hardRatio = (brushHardness / 100) * 0.85;
    const strength = brushOpacity / 100;

    for (let y = startY; y <= endY; y++) {
      for (let x = startX; x <= endX; x++) {
        const dist = Math.hypot(x - lx, y - ly);
        if (dist > radius) continue;

        // 1. ブラシの硬さ（Hardness）に基づく減衰計算
        const normDist = dist / radius;
        let falloff = 1;
        if (normDist > hardRatio) {
          falloff = 1 - (normDist - hardRatio) / (1 - hardRatio);
          falloff = falloff * falloff; // 滑らかな二次曲線減衰
        }

        // 2. エッジ自動保護モード（中心色と大きく異なる輪郭の向こう側を保護）
        if (edgeProtectMode) {
          const pIdx = (y * width + x) * 4;
          const pr = origData[pIdx], pg = origData[pIdx + 1], pb = origData[pIdx + 2];
          const colorDiff = colorDistanceRGB(pr, pg, pb, refColor[0], refColor[1], refColor[2]);
          if (colorDiff > edgeThreshold) {
            const edgePenalty = Math.max(0, 1 - (colorDiff - edgeThreshold) / 25);
            falloff *= edgePenalty;
          }
        }

        const localIdx = ((y - startY) * boxW + (x - startX)) * 4;
        const currentAlpha = mData[localIdx + 3];
        const delta = 255 * falloff * strength;

        if (isErase) {
          mData[localIdx + 3] = Math.max(0, currentAlpha - delta);
        } else {
          mData[localIdx + 3] = Math.min(255, currentAlpha + delta);
        }
      }
    }

    mskCtx.putImageData(subMask, startX, startY);
    const bgAvg = getBackgroundAverageColor(activeLayer.id, layers);
    const updatedCanvas = processImageLayerPipeline(activeLayer, bgAvg);
    setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, processedCanvas: updatedCanvas } : l));
  };

  const getCanvasPointFromEvent = (e) => {
    const canvas = viewportCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    const x = ((clientX - rect.left) / rect.width) * canvasSize.width;
    const y = ((clientY - rect.top) / rect.height) * canvasSize.height;
    return { x, y };
  };

  const handlePointerDown = (e) => {
    const pt = getCanvasPointFromEvent(e);
    if (!activeLayer || activeLayer.locked) return;

    if (activeTool === 'move') {
      isDraggingRef.current = true;
      dragStartRef.current = { x: pt.x, y: pt.y, layerX: activeLayer.x, layerY: activeLayer.y };
      return;
    }

    if (activeLayer.type !== 'image') {
      showToast('ブラシや背景透過ツールは「画像レイヤー」を選択中に使用できます');
      return;
    }

    const { lx, ly } = viewportToLayerCoords(pt.x, pt.y, activeLayer);
    const ix = Math.round(lx), iy = Math.round(ly);

    // スポイトで色域取得またはクリック箇所からのシード消去
    if (activeTool === 'eyedropper' || activeTool === 'magic') {
      if (ix >= 0 && ix < activeLayer.width && iy >= 0 && iy < activeLayer.height) {
        const pIdx = (iy * activeLayer.width + ix) * 4;
        const d = activeLayer.originalImageData.data;
        const r = d[pIdx], g = d[pIdx + 1], b = d[pIdx + 2];
        const hex = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
        setPickedColor(hex);

        if (activeTool === 'magic') {
          handleApplyChromaKey([r, g, b]);
        } else {
          showToast(`スポイトで色 (${hex}) を取得しました。「この色域を消去」で透明化できます`);
        }
      }
      return;
    }

    // 手動ブラシ開始
    if (activeTool === 'brush_erase' || activeTool === 'brush_restore') {
      pushMaskHistory(activeLayer);
      isDraggingRef.current = true;

      // クリック開始地点のピクセル色をエッジ保護の基準色としてロック
      if (ix >= 0 && ix < activeLayer.width && iy >= 0 && iy < activeLayer.height) {
        const pIdx = (iy * activeLayer.width + ix) * 4;
        const d = activeLayer.originalImageData.data;
        brushEdgeSampleRef.current = [d[pIdx], d[pIdx + 1], d[pIdx + 2]];
      } else {
        brushEdgeSampleRef.current = null;
      }

      applyBrushDab(lx, ly, activeTool === 'brush_erase');
    }
  };

  const handlePointerMove = (e) => {
    const pt = getCanvasPointFromEvent(e);
    cursorPosRef.current = { x: pt.x, y: pt.y, visible: true };

    if (!isDraggingRef.current || !activeLayer || activeLayer.locked) {
      if (activeTool === 'brush_erase' || activeTool === 'brush_restore') {
        renderMainViewport();
      }
      return;
    }

    if (activeTool === 'move') {
      const dx = pt.x - dragStartRef.current.x;
      const dy = pt.y - dragStartRef.current.y;
      setLayers(prev => prev.map(l =>
        l.id === activeLayer.id
          ? { ...l, x: Math.round(dragStartRef.current.layerX + dx), y: Math.round(dragStartRef.current.layerY + dy) }
          : l
      ));
      return;
    }

    if (activeTool === 'brush_erase' || activeTool === 'brush_restore') {
      const { lx, ly } = viewportToLayerCoords(pt.x, pt.y, activeLayer);
      applyBrushDab(lx, ly, activeTool === 'brush_erase');
    }
  };

  const handlePointerUp = () => {
    isDraggingRef.current = false;
    brushEdgeSampleRef.current = null;
  };

  // ============================================================================
  // 8. ファイル読み込み・テキスト編集・レイヤー管理・書き出し機能
  // ============================================================================

  // 画像ファイルの追加読み込み（複数枚合成対応）
  const handleImageUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        // 高速かつ高精細に処理するため最大長辺1200pxに最適化
        const maxDim = 1100;
        let w = img.width, h = img.height;
        if (w > maxDim || h > maxDim) {
          if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
          else { w = Math.round((w * maxDim) / h); h = maxDim; }
        }

        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const origData = ctx.getImageData(0, 0, w, h);

        const mskCanvas = document.createElement('canvas');
        mskCanvas.width = w; mskCanvas.height = h;
        const mskCtx = mskCanvas.getContext('2d');
        mskCtx.fillStyle = '#FFFFFF';
        mskCtx.fillRect(0, 0, w, h);

        // キャンバス内に収まる初期スケール計算
        const fitScale = Math.min(1, (canvasSize.width * 0.75) / w, (canvasSize.height * 0.75) / h);

        const newLayer = {
          id: 'layer-img-' + Date.now(),
          name: file.name.replace(/\.[^/.]+$/, ''),
          type: 'image',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'source-over',
          x: canvasSize.width / 2,
          y: canvasSize.height / 2,
          scale: Number(fitScale.toFixed(2)),
          rotation: 0,
          width: w,
          height: h,
          originalImageData: origData,
          maskCanvas: mskCanvas,
          processedCanvas: c,
          adjustments: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 },
          edgeRefinement: { choke: 0, feather: 0, defringe: true, lightWrap: 0 }
        };

        setLayers(prev => [newLayer, ...prev]);
        setActiveLayerId(newLayer.id);
        setRightTab('cutout');
        showToast(`画像「${newLayer.name}」を新規レイヤーとして読み込みました！`);
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  // 新規スーパーテキストレイヤーの追加
  const handleAddTextLayer = () => {
    const defaultStyle = JSON.parse(JSON.stringify(TEXT_STYLE_PRESETS[0].style));
    const newLayer = {
      id: 'layer-text-' + Date.now(),
      name: '新規デザイン文字',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'source-over',
      x: canvasSize.width / 2,
      y: canvasSize.height / 2,
      scale: 0.9,
      rotation: 0,
      text: 'NEW TEXT',
      textStyle: defaultStyle,
      processedCanvas: null,
      width: 300,
      height: 120
    };
    const rendered = renderRichTextToCanvas(newLayer);
    newLayer.processedCanvas = rendered;
    newLayer.width = rendered.width;
    newLayer.height = rendered.height;

    setLayers(prev => [newLayer, ...prev]);
    setActiveLayerId(newLayer.id);
    setRightTab('text');
    setActiveTool('move');
    showToast('多重エフェクト対応のテキストレイヤーを追加しました！');
  };

  // テキストレイヤーの内容・スタイルの更新
  const updateTextLayer = (updater) => {
    if (!activeLayer || activeLayer.type !== 'text') return;
    setLayers(prev => prev.map(l => {
      if (l.id !== activeLayer.id) return l;
      const updated = updater(l);
      const rendered = renderRichTextToCanvas(updated);
      updated.processedCanvas = rendered;
      updated.width = rendered.width;
      updated.height = rendered.height;
      return updated;
    }));
  };

  // 選択中のレイヤー（加工済み画像や豪華な文字）を「マイ素材スタンプ」として画像化ストック
  const handleSaveLayerAsStamp = () => {
    if (!activeLayer || !activeLayer.processedCanvas) return;
    const dataUrl = activeLayer.processedCanvas.toDataURL('image/png');
    const newStamp = {
      id: 'stamp-' + Date.now(),
      name: activeLayer.name,
      dataUrl,
      width: activeLayer.width,
      height: activeLayer.height
    };
    setSavedStamps(prev => [newStamp, ...prev]);
    showToast(`「${activeLayer.name}」を透過PNGパーツとして素材トレイにスタンプ化しました！`);
  };

  // 素材トレイのスタンプを画像レイヤーとしてキャンバスに再配置
  const handleInsertStamp = (stamp) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const origData = ctx.getImageData(0, 0, img.width, img.height);

      const mskCanvas = document.createElement('canvas');
      mskCanvas.width = img.width; mskCanvas.height = img.height;
      const mskCtx = mskCanvas.getContext('2d');
      mskCtx.fillStyle = '#FFFFFF';
      mskCtx.fillRect(0, 0, img.width, img.height);

      const newLayer = {
        id: 'layer-stamp-' + Date.now(),
        name: `${stamp.name} (複製)`,
        type: 'image',
        visible: true,
        locked: false,
        opacity: 100,
        blendMode: 'source-over',
        x: canvasSize.width / 2 + 20,
        y: canvasSize.height / 2 + 20,
        scale: 0.85,
        rotation: 0,
        width: img.width,
        height: img.height,
        originalImageData: origData,
        maskCanvas: mskCanvas,
        processedCanvas: c,
        adjustments: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 },
        edgeRefinement: { choke: 0, feather: 0, defringe: false, lightWrap: 0 }
      };
      setLayers(prev => [newLayer, ...prev]);
      setActiveLayerId(newLayer.id);
      showToast('ストック素材を新規画像レイヤーとして配置しました');
    };
    img.src = stamp.dataUrl;
  };

  // 書き出し（全体合成PNG または 選択レイヤー単体の透過PNG）
  const handleExportImage = (onlyActiveLayer = false) => {
    if (onlyActiveLayer) {
      if (!activeLayer || !activeLayer.processedCanvas) return;
      const link = document.createElement('a');
      link.download = `${activeLayer.name || 'layer'}_transparent.png`;
      link.href = activeLayer.processedCanvas.toDataURL('image/png');
      link.click();
      showToast(`「${activeLayer.name}」単体を高画質透過PNGとして書き出しました！`);
      return;
    }

    const outCanvas = document.createElement('canvas');
    outCanvas.width = canvasSize.width;
    outCanvas.height = canvasSize.height;
    const ctx = outCanvas.getContext('2d');

    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      if (!layer.visible || !layer.processedCanvas) continue;
      ctx.save();
      ctx.globalAlpha = (layer.opacity ?? 100) / 100;
      ctx.globalCompositeOperation = layer.blendMode || 'source-over';
      ctx.translate(layer.x, layer.y);
      ctx.rotate(((layer.rotation || 0) * Math.PI) / 180);
      ctx.scale(layer.scale || 1, layer.scale || 1);
      ctx.drawImage(layer.processedCanvas, -layer.width / 2, -layer.height / 2);
      ctx.restore();
    }

    const link = document.createElement('a');
    link.download = `pixelforge_composite_${Date.now()}.png`;
    link.href = outCanvas.toDataURL('image/png');
    link.click();
    showToast('全レイヤーの合成結果を透過PNGとして書き出しました！');
  };

  // レイヤー順序入れ替え・削除
  const moveLayerOrder = (id, dir) => {
    setLayers(prev => {
      const idx = prev.findIndex(l => l.id === id);
      if (idx === -1) return prev;
      const targetIdx = idx + dir;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(targetIdx, 0, item);
      return copy;
    });
  };

  const deleteLayer = (id) => {
    setLayers(prev => {
      const filtered = prev.filter(l => l.id !== id);
      if (activeLayerId === id) {
        setActiveLayerId(filtered[0]?.id || null);
      }
      return filtered;
    });
    showToast('レイヤーを削除しました');
  };

  // ============================================================================
  // 9. UIレイアウト描画
  // ============================================================================

  return (
    <div className="flex flex-col h-screen w-screen bg-slate-950 text-slate-100 font-sans select-none overflow-hidden">
      {/* トップヘッダーバー */}
      <header className="h-14 bg-slate-900 border-b border-slate-800 px-4 flex items-center justify-between shrink-0 z-20">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-sky-500/20">
            <Aperture className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="font-bold text-base tracking-tight text-white">PixelForge Pro</h1>
              <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                100% Pure Algorithm Engine
              </span>
            </div>
            <p className="text-[11px] text-slate-400 hidden sm:block">
              非破壊マルチレイヤー切り抜き・境界なじませ・スーパーテキスト合成スタジオ
            </p>
          </div>
        </div>

        {/* 中央：ファイル追加＆Undo/Redo */}
        <div className="flex items-center gap-2">
          <label className="cursor-pointer bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium px-3 py-2 rounded-lg border border-slate-700 flex items-center gap-1.5 transition">
            <Plus className="w-4 h-4 text-sky-400" />
            <span>画像レイヤー追加</span>
            <input type="file" accept="image/*" onChange={handleImageUpload} className="hidden" />
          </label>

          <button
            onClick={handleAddTextLayer}
            className="bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium px-3 py-2 rounded-lg border border-slate-700 flex items-center gap-1.5 transition"
          >
            <Type className="w-4 h-4 text-amber-400" />
            <span>豪華テキスト追加</span>
          </button>

          <div className="h-5 w-px bg-slate-800 mx-1" />

          <button
            onClick={handleUndo}
            disabled={historyStack.length === 0}
            title="マスク操作を元に戻す"
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-35 border border-slate-700 transition"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="やり直す"
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-35 border border-slate-700 transition"
          >
            <Redo2 className="w-4 h-4" />
          </button>
        </div>

        {/* 右側：書き出しボタン群 */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => handleExportImage(true)}
            disabled={!activeLayer}
            className="bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium px-3 py-2 rounded-lg border border-slate-700 flex items-center gap-1.5 transition"
            title="選択中の文字や切り抜き被写体だけを透過PNGとして単体保存します"
          >
            <FileImage className="w-4 h-4 text-emerald-400" />
            <span className="hidden md:inline">選択レイヤー単体保存</span>
          </button>
          <button
            onClick={() => handleExportImage(false)}
            className="bg-gradient-to-r from-sky-500 to-indigo-600 hover:from-sky-400 hover:to-indigo-500 text-white text-xs font-semibold px-3.5 py-2 rounded-lg shadow-lg shadow-sky-500/20 flex items-center gap-1.5 transition"
          >
            <Download className="w-4 h-4" />
            <span>全体合成PNG書き出し</span>
          </button>
        </div>
      </header>

      {/* メインワークスペース */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左ツールバー */}
        <aside className="w-16 bg-slate-900 border-r border-slate-800 flex flex-col items-center py-3 gap-2 shrink-0 z-10">
          {[
            { id: 'move', icon: Move, label: '移動・変形' },
            { id: 'magic', icon: Wand2, label: 'クリック色域消去' },
            { id: 'eyedropper', icon: Pipette, label: 'スポイト色取得' },
            { id: 'brush_erase', icon: Eraser, label: '精密消去ブラシ' },
            { id: 'brush_restore', icon: Brush, label: '復元ブラシ' }
          ].map(tool => {
            const Icon = tool.icon;
            const isSelected = activeTool === tool.id;
            return (
              <button
                key={tool.id}
                onClick={() => {
                  setActiveTool(tool.id);
                  if (tool.id !== 'move' && activeLayer?.type === 'image') {
                    setRightTab('cutout');
                  }
                }}
                className={`w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 transition border ${
                  isSelected
                    ? 'bg-sky-500/20 border-sky-400 text-sky-300 shadow-inner'
                    : 'bg-slate-800/60 border-transparent text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
                title={tool.label}
              >
                <Icon className="w-4 h-4" />
                <span className="text-[9px] leading-none tracking-tighter">{tool.label.slice(0, 4)}</span>
              </button>
            );
          })}
        </aside>

        {/* 中央：キャンバスビューポート＆下部アセットトレイ */}
        <main className="flex-1 flex flex-col bg-slate-950 relative overflow-hidden">
          {/* キャンバス上部サブバー（背景プレビュー切替・ズーム・座標・変形スライダー） */}
          <div className="h-10 bg-slate-900/90 border-b border-slate-800 px-4 flex items-center justify-between text-xs shrink-0">
            <div className="flex items-center gap-3">
              <span className="text-slate-400 font-medium">透過チェック背景:</span>
              <div className="flex items-center gap-1 bg-slate-800 p-0.5 rounded-lg border border-slate-700">
                {[
                  { id: 'checker', label: '市松模様' },
                  { id: 'dark', label: 'ダーク' },
                  { id: 'light', label: 'ホワイト' },
                  { id: 'magenta', label: 'フリンジ確認' }
                ].map(mode => (
                  <button
                    key={mode.id}
                    onClick={() => setBgPreviewMode(mode.id)}
                    className={`px-2 py-1 rounded-md text-[11px] transition ${
                      bgPreviewMode === mode.id
                        ? 'bg-sky-500 text-white font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>

            {/* 選択レイヤーの拡大率・回転クイック調整 */}
            {activeLayer && (
              <div className="hidden lg:flex items-center gap-4 text-slate-300">
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">レイヤー拡大率:</span>
                  <input
                    type="range"
                    min="0.1"
                    max="2.5"
                    step="0.02"
                    value={activeLayer.scale || 1}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, scale: val } : l));
                    }}
                    className="w-24 accent-sky-400"
                  />
                  <span className="w-10 text-right font-mono text-[11px]">{Math.round((activeLayer.scale || 1) * 100)}%</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">回転:</span>
                  <input
                    type="range"
                    min="-180"
                    max="180"
                    step="1"
                    value={activeLayer.rotation || 0}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, rotation: val } : l));
                    }}
                    className="w-24 accent-sky-400"
                  />
                  <span className="w-9 text-right font-mono text-[11px]">{activeLayer.rotation || 0}°</span>
                </div>
              </div>
            )}

            {/* 表示ズーム */}
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setZoom(z => Math.max(0.4, +(z - 0.1).toFixed(2)))}
                className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="font-mono text-[11px] w-12 text-center">{Math.round(zoom * 100)}%</span>
              <button
                onClick={() => setZoom(z => Math.min(2.0, +(z + 0.1).toFixed(2)))}
                className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* キャンバス描画エリア */}
          <div className="flex-1 flex items-center justify-center overflow-auto p-6 relative">
            <div
              style={{
                width: canvasSize.width * zoom,
                height: canvasSize.height * zoom,
                transform: `translate(${pan.x}px, ${pan.y}px)`
              }}
              className="relative shadow-2xl shadow-black/80 ring-1 ring-slate-700/80 rounded-sm overflow-hidden shrink-0"
            >
              <canvas
                ref={viewportCanvasRef}
                width={canvasSize.width}
                height={canvasSize.height}
                onMouseDown={handlePointerDown}
                onMouseMove={handlePointerMove}
                onMouseUp={handlePointerUp}
                onMouseLeave={() => {
                  cursorPosRef.current.visible = false;
                  handlePointerUp();
                  renderMainViewport();
                }}
                onTouchStart={handlePointerDown}
                onTouchMove={handlePointerMove}
                onTouchEnd={handlePointerUp}
                className={`w-full h-full block ${
                  activeTool === 'move'
                    ? 'cursor-move'
                    : activeTool === 'eyedropper' || activeTool === 'magic'
                    ? 'cursor-crosshair'
                    : 'cursor-none'
                }`}
              />
            </div>

            {/* ステータス・トーストバー */}
            {toastMsg && (
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-slate-900/95 border border-slate-700/90 text-slate-200 px-4 py-2 rounded-full shadow-xl text-xs flex items-center gap-2 backdrop-blur-md pointer-events-none">
                <Sparkles className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>{toastMsg}</span>
              </div>
            )}
          </div>

          {/* 下部：マイ素材スタンプ・ストック置き場（画像化した文字や切り抜き素材の再利用トレイ） */}
          <div className="h-20 bg-slate-900 border-t border-slate-800 px-4 flex items-center gap-4 shrink-0">
            <div className="flex flex-col justify-center shrink-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Bookmark className="w-3.5 h-3.5 text-amber-400" />
                <span>マイ素材スタンプ置き場</span>
              </div>
              <p className="text-[10px] text-slate-400">
                加工した被写体や文字を画像化してストック・再利用
              </p>
            </div>

            <button
              onClick={handleSaveLayerAsStamp}
              disabled={!activeLayer}
              className="px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-xs font-medium flex items-center gap-1.5 shrink-0 transition"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>現在のレイヤーをスタンプ化</span>
            </button>

            <div className="flex-1 flex items-center gap-2 overflow-x-auto py-1">
              {savedStamps.length === 0 ? (
                <span className="text-xs text-slate-500 italic">
                  まだストックされた素材はありません。「現在のレイヤーをスタンプ化」を押すとここに透過PNG部品として保存されます。
                </span>
              ) : (
                savedStamps.map(st => (
                  <button
                    key={st.id}
                    onClick={() => handleInsertStamp(st)}
                    className="group relative h-14 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 flex items-center gap-2 shrink-0 transition"
                    title="クリックしてキャンバスにスタンプ配置"
                  >
                    <img src={st.dataUrl} alt={st.name} className="h-10 w-10 object-contain" />
                    <span className="text-[11px] text-slate-300 max-w-[90px] truncate">{st.name}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </main>

        {/* 右サイドバー：アルゴリズム調整パネル＆マルチレイヤー管理 */}
        <aside className="w-96 bg-slate-900 border-l border-slate-800 flex flex-col shrink-0 z-10">
          {/* 上半分：専門機能タブパネル */}
          <div className="flex-1 flex flex-col min-h-0 border-b border-slate-800">
            {/* タブヘッダー */}
            <div className="grid grid-cols-4 border-b border-slate-800 bg-slate-950/60 text-[11px] font-medium">
              {[
                { id: 'cutout', label: '① 背景消去', icon: Wand2 },
                { id: 'edge', label: '② 境界なじませ', icon: Sparkles },
                { id: 'adjust', label: '③ 色調・調和', icon: Sliders },
                { id: 'text', label: '④ 文字デザイン', icon: Type }
              ].map(tab => {
                const Icon = tab.icon;
                const active = rightTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setRightTab(tab.id)}
                    className={`py-2.5 px-1 flex flex-col items-center justify-center gap-1 border-b-2 transition ${
                      active
                        ? 'border-sky-400 text-sky-300 bg-slate-900'
                        : 'border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {/* タブの中身 */}
            <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
              {/* ==================== タブ1: 背景消去＆精密ブラシ ==================== */}
              {rightTab === 'cutout' && (
                <>
                  {activeLayer?.type !== 'image' ? (
                    <div className="p-4 rounded-xl bg-slate-800/60 border border-slate-700 text-slate-300 space-y-2">
                      <p className="font-semibold text-amber-300">画像レイヤーを選択してください</p>
                      <p className="text-[11px] text-slate-400">
                        下のレイヤー一覧から画像レイヤー（「被写体（グリーンバック素材）」など）をクリックすると、背景消去や精密ブラシが使えます。
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* 1. 自動背景消去 (Flood Fill) */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-100 flex items-center gap-1.5">
                            <Wand2 className="w-4 h-4 text-sky-400" />
                            <span>自動背景消去（四隅Flood Fill）</span>
                          </span>
                          <button
                            onClick={handleResetMask}
                            className="text-[11px] text-slate-400 hover:text-white flex items-center gap-1"
                            title="消去したマスクを元に戻します"
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>マスクリセット</span>
                          </button>
                        </div>

                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          画像の四隅から背景色を自動検出し、外周と繋がっている近似色領域を一発で透明化します（被写体内部の同色は保護されます）。
                        </p>

                        <div className="space-y-2">
                          <div className="flex justify-between">
                            <span className="text-slate-300">色差の許容値 (Tolerance)</span>
                            <span className="font-mono text-sky-300">{floodTolerance}</span>
                          </div>
                          <input
                            type="range" min="5" max="110" value={floodTolerance}
                            onChange={(e) => setFloodTolerance(Number(e.target.value))}
                            className="w-full accent-sky-400"
                          />

                          <div className="flex justify-between">
                            <span className="text-slate-300">境界のソフトネス (グラデ透過)</span>
                            <span className="font-mono text-sky-300">{floodSoftness}</span>
                          </div>
                          <input
                            type="range" min="0" max="60" value={floodSoftness}
                            onChange={(e) => setFloodSoftness(Number(e.target.value))}
                            className="w-full accent-sky-400"
                          />
                        </div>

                        <button
                          onClick={handleAutoFloodFillErase}
                          className="w-full py-2.5 rounded-lg bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 text-white font-semibold shadow-md shadow-sky-500/20 flex items-center justify-center gap-2 transition"
                        >
                          <Wand2 className="w-4 h-4" />
                          <span>ワンクリックで外周背景を自動消去</span>
                        </button>
                      </div>

                      {/* 2. 色域指定消去 (YUVソフト・クロマキー) */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-100 flex items-center gap-1.5">
                            <Pipette className="w-4 h-4 text-emerald-400" />
                            <span>色域指定透過（YUVソフト・クロマキー）</span>
                          </span>
                        </div>

                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={pickedColor}
                            onChange={(e) => setPickedColor(e.target.value.toUpperCase())}
                            className="w-9 h-9 rounded-lg cursor-pointer bg-transparent border border-slate-600"
                          />
                          <div className="flex-1">
                            <div className="text-[11px] text-slate-300 font-mono">{pickedColor}</div>
                            <div className="text-[10px] text-slate-400">キャンバスをスポイトでクリックして取得可能</div>
                          </div>
                          <button
                            onClick={() => setActiveTool('eyedropper')}
                            className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center gap-1 transition ${
                              activeTool === 'eyedropper'
                                ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                                : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                            }`}
                          >
                            <Pipette className="w-3.5 h-3.5" />
                            <span>スポイト</span>
                          </button>
                        </div>

                        <div className="space-y-2">
                          <div className="flex justify-between">
                            <span className="text-slate-300">色域許容値</span>
                            <span className="font-mono text-emerald-300">{chromaTolerance}</span>
                          </div>
                          <input
                            type="range" min="5" max="110" value={chromaTolerance}
                            onChange={(e) => setChromaTolerance(Number(e.target.value))}
                            className="w-full accent-emerald-400"
                          />
                          <div className="flex justify-between">
                            <span className="text-slate-300">ソフトネス（境界階調）</span>
                            <span className="font-mono text-emerald-300">{chromaSoftness}</span>
                          </div>
                          <input
                            type="range" min="0" max="60" value={chromaSoftness}
                            onChange={(e) => setChromaSoftness(Number(e.target.value))}
                            className="w-full accent-emerald-400"
                          />
                        </div>

                        <button
                          onClick={() => handleApplyChromaKey()}
                          className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold transition"
                        >
                          この色域を画像全体から透明化
                        </button>
                      </div>

                      {/* 3. 手動ブラシ（ざっくり〜超精密＋エッジ保護） */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-100 flex items-center gap-1.5">
                            <Brush className="w-4 h-4 text-rose-400" />
                            <span>手動マスクブラシ（消去・復元）</span>
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <button
                            onClick={() => setActiveTool('brush_erase')}
                            className={`py-2 rounded-lg border font-medium flex items-center justify-center gap-1.5 transition ${
                              activeTool === 'brush_erase'
                                ? 'bg-rose-500/25 border-rose-400 text-rose-300'
                                : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                            }`}
                          >
                            <Eraser className="w-3.5 h-3.5" />
                            <span>消去ブラシ</span>
                          </button>
                          <button
                            onClick={() => setActiveTool('brush_restore')}
                            className={`py-2 rounded-lg border font-medium flex items-center justify-center gap-1.5 transition ${
                              activeTool === 'brush_restore'
                                ? 'bg-emerald-500/25 border-emerald-400 text-emerald-300'
                                : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                            }`}
                          >
                            <Brush className="w-3.5 h-3.5" />
                            <span>復元ブラシ</span>
                          </button>
                        </div>

                        <div className="space-y-2">
                          <div className="flex justify-between">
                            <span className="text-slate-300">ブラシサイズ (1px精密〜200px)</span>
                            <span className="font-mono text-slate-200">{brushSize}px</span>
                          </div>
                          <input
                            type="range" min="2" max="180" value={brushSize}
                            onChange={(e) => setBrushSize(Number(e.target.value))}
                            className="w-full accent-sky-400"
                          />

                          <div className="flex justify-between">
                            <span className="text-slate-300">ブラシの硬さ (Hardness)</span>
                            <span className="font-mono text-slate-200">{brushHardness}%</span>
                          </div>
                          <input
                            type="range" min="0" max="100" value={brushHardness}
                            onChange={(e) => setBrushHardness(Number(e.target.value))}
                            className="w-full accent-sky-400"
                          />

                          <div className="flex justify-between">
                            <span className="text-slate-300">不透明度 (Opacity)</span>
                            <span className="font-mono text-slate-200">{brushOpacity}%</span>
                          </div>
                          <input
                            type="range" min="10" max="100" value={brushOpacity}
                            onChange={(e) => setBrushOpacity(Number(e.target.value))}
                            className="w-full accent-sky-400"
                          />
                        </div>

                        {/* エッジ自動認識保護モード */}
                        <div className="pt-2 border-t border-slate-700/70 space-y-2">
                          <label className="flex items-center justify-between cursor-pointer">
                            <span className="text-slate-200 font-medium flex items-center gap-1.5">
                              <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                              <span>エッジ自動保護（輪郭はみ出し防止）</span>
                            </span>
                            <input
                              type="checkbox"
                              checked={edgeProtectMode}
                              onChange={(e) => setEdgeProtectMode(e.target.checked)}
                              className="rounded accent-amber-400"
                            />
                          </label>
                          {edgeProtectMode && (
                            <div className="space-y-1">
                              <div className="flex justify-between text-[11px]">
                                <span className="text-slate-400">エッジ検出感度（コントラスト閾値）</span>
                                <span className="font-mono text-amber-300">{edgeThreshold}</span>
                              </div>
                              <input
                                type="range" min="15" max="100" value={edgeThreshold}
                                onChange={(e) => setEdgeThreshold(Number(e.target.value))}
                                className="w-full accent-amber-400"
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </>
              )}

              {/* ==================== タブ2: 境界ぼかし・なじませ処理 ==================== */}
              {rightTab === 'edge' && (
                <>
                  {activeLayer?.type !== 'image' ? (
                    <div className="p-4 rounded-xl bg-slate-800/60 border border-slate-700 text-slate-300">
                      画像レイヤーを選択すると、切り抜き後の境界なじませフィルタが調整できます。
                    </div>
                  ) : (
                    <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-4">
                      <div>
                        <h3 className="font-semibold text-slate-100 flex items-center gap-1.5">
                          <Sparkles className="w-4 h-4 text-sky-400" />
                          <span>非破壊エッジなじませ（合成品質向上）</span>
                        </h3>
                        <p className="text-[11px] text-slate-400 mt-1">
                          切り抜いた被写体の周囲に残る背景のフリンジを削り、境界を滑らかにぼかして別背景へ自然に溶け込ませます。
                        </p>
                      </div>

                      {/* 1. 境界の収縮・膨張 (Choke) */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between">
                          <span className="text-slate-200 font-medium">境界を内側へ削る (Choke / 収縮)</span>
                          <span className="font-mono text-sky-300">{activeLayer.edgeRefinement.choke} px</span>
                        </div>
                        <input
                          type="range" min="-4" max="8" step="1"
                          value={activeLayer.edgeRefinement.choke}
                          onChange={(e) => updateImageLayerParams('edgeRefinement', 'choke', Number(e.target.value))}
                          className="w-full accent-sky-400"
                        />
                        <p className="text-[10px] text-slate-400">
                          プラスにすると輪郭を数px内側に削り、背景の残りカスを完全に消去します。
                        </p>
                      </div>

                      {/* 2. 境界ぼかし (Feather) */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between">
                          <span className="text-slate-200 font-medium">境界フェザーぼかし (Feather)</span>
                          <span className="font-mono text-sky-300">{activeLayer.edgeRefinement.feather} px</span>
                        </div>
                        <input
                          type="range" min="0" max="15" step="1"
                          value={activeLayer.edgeRefinement.feather}
                          onChange={(e) => updateImageLayerParams('edgeRefinement', 'feather', Number(e.target.value))}
                          className="w-full accent-sky-400"
                        />
                        <p className="text-[10px] text-slate-400">
                          被写体内部はくっきり保ったまま、輪郭のアルファ境界だけを柔らかくぼかします。
                        </p>
                      </div>

                      {/* 3. ライトラップ (Light Wrap) */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between">
                          <span className="text-slate-200 font-medium">背景光の回り込み (Light Wrap)</span>
                          <span className="font-mono text-amber-300">{activeLayer.edgeRefinement.lightWrap}%</span>
                        </div>
                        <input
                          type="range" min="0" max="100" step="2"
                          value={activeLayer.edgeRefinement.lightWrap}
                          onChange={(e) => updateImageLayerParams('edgeRefinement', 'lightWrap', Number(e.target.value))}
                          className="w-full accent-amber-400"
                        />
                        <p className="text-[10px] text-slate-400">
                          背面にある背景レイヤーの色光を被写体のエッジに回り込ませ、「貼り付けた感」を劇的に消します。
                        </p>
                      </div>

                      {/* 4. デフリンジ (色かぶり除去) */}
                      <label className="pt-2 border-t border-slate-700 flex items-center justify-between cursor-pointer">
                        <div>
                          <div className="text-slate-200 font-medium">デフリンジ（輪郭の色かぶり除去）</div>
                          <div className="text-[10px] text-slate-400">半透明エッジのピクセル色を内側の被写体色で浄化します</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={activeLayer.edgeRefinement.defringe}
                          onChange={(e) => updateImageLayerParams('edgeRefinement', 'defringe', e.target.checked)}
                          className="rounded accent-sky-400 w-4 h-4"
                        />
                      </label>
                    </div>
                  )}
                </>
              )}

              {/* ==================== タブ3: 色調補正＆背景自動カラーマッチ ==================== */}
              {rightTab === 'adjust' && (
                <>
                  {activeLayer?.type !== 'image' ? (
                    <div className="p-4 rounded-xl bg-slate-800/60 border border-slate-700 text-slate-300">
                      画像レイヤーを選択すると色調・明るさ・コントラストの非破壊調整ができます。
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {/* ワンクリック自動トーン調和 */}
                      <div className="p-3.5 rounded-xl bg-gradient-to-br from-indigo-950/80 to-slate-900 border border-indigo-500/40 space-y-2.5">
                        <div className="font-semibold text-indigo-200 flex items-center gap-1.5">
                          <Sparkles className="w-4 h-4 text-indigo-400" />
                          <span>背景レイヤーとの自動トーン調和</span>
                        </div>
                        <p className="text-[11px] text-slate-300 leading-relaxed">
                          背面にある背景画像の平均色温度・彩度を数学的に解析し、切り抜いた被写体の色味とライトラップをワンクリックで背景に馴染ませます。
                        </p>
                        <button
                          onClick={handleAutoColorMatch}
                          className="w-full py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shadow-md transition"
                        >
                          背景レイヤーの色調に自動マッチさせる
                        </button>
                      </div>

                      {/* 各種LUT色調補正スライダー */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-100">色調・パラメータ調整 (LUT高速演算)</span>
                          <button
                            onClick={() => {
                              setLayers(prev => prev.map(l => {
                                if (l.id !== activeLayer.id) return l;
                                const reset = {
                                  ...l,
                                  adjustments: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 }
                                };
                                reset.processedCanvas = processImageLayerPipeline(reset, getBackgroundAverageColor(l.id, prev));
                                return reset;
                              }));
                            }}
                            className="text-[11px] text-slate-400 hover:text-white"
                          >
                            リセット
                          </button>
                        </div>

                        {[
                          { key: 'brightness', label: '明るさ (Brightness)', min: -80, max: 80 },
                          { key: 'contrast', label: 'コントラスト (Contrast)', min: -80, max: 80 },
                          { key: 'saturation', label: '彩度 (Saturation)', min: -100, max: 100 },
                          { key: 'warmth', label: '色温度 (Warmth 青⇔橙)', min: -60, max: 60 },
                          { key: 'tint', label: '色かぶり (Tint 緑⇔赤紫)', min: -60, max: 60 }
                        ].map(item => (
                          <div key={item.key} className="space-y-1">
                            <div className="flex justify-between">
                              <span className="text-slate-300">{item.label}</span>
                              <span className="font-mono text-sky-300">{activeLayer.adjustments[item.key]}</span>
                            </div>
                            <input
                              type="range"
                              min={item.min}
                              max={item.max}
                              value={activeLayer.adjustments[item.key]}
                              onChange={(e) => updateImageLayerParams('adjustments', item.key, Number(e.target.value))}
                              className="w-full accent-sky-400"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* ==================== タブ4: Photoshop超えのスーパーテキストエンジン ==================== */}
              {rightTab === 'text' && (
                <div className="space-y-4">
                  {activeLayer?.type !== 'text' ? (
                    <div className="p-4 rounded-xl bg-slate-800/60 border border-slate-700 space-y-3">
                      <p className="font-semibold text-amber-300">テキストレイヤーを選択または追加してください</p>
                      <p className="text-[11px] text-slate-400">
                        多重フチどり・グラデーション・3D立体押し出し・ネオン発光などを付与した文字を作り、その場で透過画像化できます。
                      </p>
                      <button
                        onClick={handleAddTextLayer}
                        className="w-full py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold transition"
                      >
                        ＋ 新規デザイン文字レイヤーを作成
                      </button>
                    </div>
                  ) : (
                    <>
                      {/* テキスト入力とワンクリックプリセット */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <label className="block font-semibold text-slate-200">テキスト内容（改行対応）</label>
                        <textarea
                          rows={2}
                          value={activeLayer.text}
                          onChange={(e) => updateTextLayer(l => ({ ...l, text: e.target.value, name: e.target.value.split('\n')[0] || 'テキスト' }))}
                          className="w-full rounded-lg bg-slate-950 border border-slate-700 p-2 text-sm text-white focus:border-sky-400 focus:outline-none"
                        />

                        <div className="space-y-1.5">
                          <span className="text-slate-300 font-medium">ワンクリック・スタイルプリセット</span>
                          <div className="grid grid-cols-2 gap-1.5">
                            {TEXT_STYLE_PRESETS.map(preset => (
                              <button
                                key={preset.id}
                                onClick={() => updateTextLayer(l => ({
                                  ...l,
                                  textStyle: JSON.parse(JSON.stringify(preset.style))
                                }))}
                                className="px-2.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-left text-[11px] font-medium text-slate-200 transition truncate"
                              >
                                {preset.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* 文字塗り（グラデーション・フォントサイズ） */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="font-semibold text-slate-200">文字の塗り＆サイズ</div>
                        <div className="flex items-center justify-between">
                          <span className="text-slate-300">フォントサイズ</span>
                          <span className="font-mono text-sky-300">{activeLayer.textStyle.fontSize}px</span>
                        </div>
                        <input
                          type="range" min="24" max="130"
                          value={activeLayer.textStyle.fontSize}
                          onChange={(e) => updateTextLayer(l => ({
                            ...l,
                            textStyle: { ...l.textStyle, fontSize: Number(e.target.value) }
                          }))}
                          className="w-full accent-sky-400"
                        />

                        <div className="flex items-center gap-2">
                          <div className="flex items-center gap-1.5 flex-1">
                            <input
                              type="color"
                              value={activeLayer.textStyle.color1}
                              onChange={(e) => updateTextLayer(l => ({
                                ...l,
                                textStyle: { ...l.textStyle, color1: e.target.value }
                              }))}
                              className="w-8 h-8 rounded cursor-pointer bg-transparent"
                            />
                            <span className="text-[11px] text-slate-300">メイン色</span>
                          </div>

                          <div className="flex items-center gap-1.5 flex-1">
                            <input
                              type="color"
                              value={activeLayer.textStyle.color2}
                              onChange={(e) => updateTextLayer(l => ({
                                ...l,
                                textStyle: { ...l.textStyle, color2: e.target.value, fillType: 'gradient' }
                              }))}
                              className="w-8 h-8 rounded cursor-pointer bg-transparent"
                            />
                            <span className="text-[11px] text-slate-300">グラデ終点</span>
                          </div>
                        </div>
                      </div>

                      {/* 多重フチどり（最大3重ストローク） */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="font-semibold text-slate-200">多重フチどり（外側→内側）</div>
                        {activeLayer.textStyle.strokes.map((st, idx) => (
                          <div key={idx} className="flex items-center gap-2">
                            <span className="text-[11px] text-slate-400 w-12">フチ {idx + 1}</span>
                            <input
                              type="color"
                              value={st.color}
                              onChange={(e) => updateTextLayer(l => {
                                const nextStrokes = [...l.textStyle.strokes];
                                nextStrokes[idx] = { ...nextStrokes[idx], color: e.target.value };
                                return { ...l, textStyle: { ...l.textStyle, strokes: nextStrokes } };
                              })}
                              className="w-7 h-7 rounded cursor-pointer bg-transparent"
                            />
                            <input
                              type="range" min="0" max="30"
                              value={st.width}
                              onChange={(e) => updateTextLayer(l => {
                                const nextStrokes = [...l.textStyle.strokes];
                                nextStrokes[idx] = { ...nextStrokes[idx], width: Number(e.target.value) };
                                return { ...l, textStyle: { ...l.textStyle, strokes: nextStrokes } };
                              })}
                              className="flex-1 accent-amber-400"
                            />
                            <span className="font-mono text-[11px] w-8 text-right">{st.width}px</span>
                          </div>
                        ))}
                      </div>

                      {/* 3D押し出し＆シャドウ・発光 */}
                      <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/80 space-y-3">
                        <div className="font-semibold text-slate-200">3D立体押し出し＆光彩シャドウ</div>

                        <div className="flex items-center justify-between">
                          <span className="text-slate-300">3D立体押し出しの深さ</span>
                          <span className="font-mono text-amber-300">{activeLayer.textStyle.extrude3D?.depth || 0}px</span>
                        </div>
                        <input
                          type="range" min="0" max="20"
                          value={activeLayer.textStyle.extrude3D?.depth || 0}
                          onChange={(e) => {
                            const d = Number(e.target.value);
                            updateTextLayer(l => ({
                              ...l,
                              textStyle: {
                                ...l.textStyle,
                                extrude3D: { ...l.textStyle.extrude3D, enabled: d > 0, depth: d }
                              }
                            }));
                          }}
                          className="w-full accent-amber-400"
                        />

                        <div className="flex items-center justify-between">
                          <span className="text-slate-300">シャドウ・ネオン発光ぼかし量</span>
                          <span className="font-mono text-sky-300">{activeLayer.textStyle.shadow?.blur || 0}px</span>
                        </div>
                        <input
                          type="range" min="0" max="45"
                          value={activeLayer.textStyle.shadow?.blur || 0}
                          onChange={(e) => {
                            const b = Number(e.target.value);
                            updateTextLayer(l => ({
                              ...l,
                              textStyle: {
                                ...l.textStyle,
                                shadow: { ...l.textStyle.shadow, enabled: b > 0, blur: b }
                              }
                            }));
                          }}
                          className="w-full accent-sky-400"
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 下半分：マルチレイヤー管理パネル（ブレンドモード・不透明度・順序） */}
          <div className="h-72 flex flex-col bg-slate-950/50 shrink-0">
            <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between text-xs">
              <div className="font-semibold text-slate-200 flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-sky-400" />
                <span>レイヤー構成 ({layers.length})</span>
              </div>

              {/* 選択レイヤーの合成モード＆不透明度 */}
              {activeLayer && (
                <div className="flex items-center gap-2">
                  <select
                    value={activeLayer.blendMode || 'source-over'}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLayers(prev => prev.map(l => l.id === activeLayer.id ? { ...l, blendMode: val } : l));
                    }}
                    className="bg-slate-800 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200"
                    title="ブレンドモード（合成モード）"
                  >
                    <option value="source-over">通常 (Normal)</option>
                    <option value="multiply">乗算 (Multiply)</option>
                    <option value="screen">スクリーン (Screen)</option>
                    <option value="overlay">オーバーレイ (Overlay)</option>
                    <option value="lighten">比較(明) / 発光</option>
                    <option value="color-dodge">覆い焼きカラー</option>
                  </select>
                </div>
              )}
            </div>

            {/* レイヤー一覧リスト */}
            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {layers.map((layer, index) => {
                const isSelected = layer.id === activeLayerId;
                return (
                  <div
                    key={layer.id}
                    onClick={() => handleSelectLayer(layer.id)}
                    className={`p-2 rounded-xl border flex items-center gap-2.5 cursor-pointer transition ${
                      isSelected
                        ? 'bg-sky-500/15 border-sky-500/60 text-white'
                        : 'bg-slate-900/90 border-slate-800/90 text-slate-300 hover:bg-slate-800/70'
                    }`}
                  >
                    {/* 表示/非表示 */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setLayers(prev => prev.map(l => l.id === layer.id ? { ...l, visible: !l.visible } : l));
                      }}
                      className="text-slate-400 hover:text-white p-1"
                    >
                      {layer.visible ? <Eye className="w-4 h-4 text-sky-400" /> : <EyeOff className="w-4 h-4 text-slate-600" />}
                    </button>

                    {/* サムネイル表示 */}
                    <div className="w-10 h-10 rounded-lg bg-slate-950 border border-slate-700 flex items-center justify-center overflow-hidden shrink-0">
                      {layer.type === 'text' ? (
                        <Type className="w-5 h-5 text-amber-400" />
                      ) : (
                        <ImageIcon className="w-5 h-5 text-sky-400" />
                      )}
                    </div>

                    {/* レイヤー名＆不透明度スライダー */}
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium truncate">{layer.name}</div>
                      <div className="flex items-center gap-2 mt-1" onClick={(e) => e.stopPropagation()}>
                        <span className="text-[10px] text-slate-400">不透明度</span>
                        <input
                          type="range" min="0" max="100"
                          value={layer.opacity ?? 100}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setLayers(prev => prev.map(l => l.id === layer.id ? { ...l, opacity: val } : l));
                          }}
                          className="w-20 h-1 accent-sky-400"
                        />
                        <span className="text-[10px] font-mono text-slate-400">{layer.opacity ?? 100}%</span>
                      </div>
                    </div>

                    {/* 上下順序移動＆削除 */}
                    <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        onClick={() => moveLayerOrder(layer.id, -1)}
                        disabled={index === 0}
                        className="p-1 rounded hover:bg-slate-700 disabled:opacity-25"
                        title="前面へ移動"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => moveLayerOrder(layer.id, 1)}
                        disabled={index === layers.length - 1}
                        className="p-1 rounded hover:bg-slate-700 disabled:opacity-25"
                        title="背面へ移動"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => deleteLayer(layer.id)}
                        disabled={layers.length <= 1}
                        className="p-1 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-400 disabled:opacity-25"
                        title="レイヤー削除"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
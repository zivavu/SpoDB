// Sample pictures: album covers for the songs this page is stored in.
import { FRAG, VERT } from 'openmosh/generators/gradient/shader';
import { planGradientTextures } from 'openmosh/generators/gradient/plan';
import { wildColors } from 'openmosh/generators/palette';
import { createProgram, getUniformLocations } from 'openmosh/gl/utils';
import { hexToVec3 } from 'openmosh/color';

const SIZE = 1080;
let gl: WebGL2RenderingContext, program: WebGLProgram, u: Record<string, WebGLUniformLocation>;

/** OpenMosh's gradient generator, one still at a time. */
function gradient(colors: string[]) {
  if (!gl) {
    gl = new OffscreenCanvas(SIZE, SIZE).getContext('webgl2', { preserveDrawingBuffer: true })! as WebGL2RenderingContext;
    program = createProgram(gl, VERT, FRAG);
    u = getUniformLocations(gl, program);
  }
  const [t] = planGradientTextures(Math.random, 1, 'wild');
  const light = [Math.cos(t.angle), Math.sin(t.angle), 0.7], length = Math.hypot(...light);
  gl.useProgram(program);
  gl.uniform2f(u.uRes, SIZE, SIZE);
  gl.uniform2f(u.uOffset, ...t.offset);
  gl.uniform3f(u.uLightDir, light[0] / length, light[1] / length, light[2] / length);
  for (const [name, value] of Object.entries({
    uSeed: t.seed, uScale: t.scale, uWarp: t.warp, uLight: t.light, uContrast: t.contrast, uInvGamma: 1 / t.gamma,
    uSpread: t.spread, uThresh: t.thresh, uSoft: t.soft, uGrain: 0, uFlip: 0, uPhase: 0,
  })) if (u[name]) gl.uniform1f(u[name], value);
  gl.uniform1i(u.uMode, t.mode);
  if (u.uVelBaked) gl.uniform1i(u.uVelBaked, 0);
  colors.forEach((c, i) => gl.uniform3f(u[`uC${i}`], ...hexToVec3(c)));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  return gl.canvas as OffscreenCanvas;
}

let lastLayout = -1;
/** `titles` are the tracks to pick a song from. */
export async function drawCover(titles: string[]) {
  await document.fonts.load('800 100px Archivo');
  const canvas = Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE });
  const c = canvas.getContext('2d')!;
  const [{ colors }] = wildColors(Math.random, 1, undefined);
  const track = Math.floor(Math.random() * titles.length);
  const title = titles[track].replace(/[^A-Za-z0-9+/=]/g, '') || 'SpoDB';
  const pale = colors[4], deep = colors[0];
  const M = 64;
  /** Sets the largest type that makes the text `width` wide. */
  const fit = (text: string, width: number) => {
    c.font = '800 100px Archivo';
    const m = c.measureText(text), size = 100 * width / m.width;
    c.font = `800 ${size}px Archivo`;
    return size;
  };
  const layout = lastLayout = (lastLayout + 1 + Math.floor(Math.random() * 2)) % 3;
  c.fillStyle = pale;
  if (layout === 0) {
    // Title set as a full block
    c.drawImage(gradient(colors), 0, 0);
    c.globalAlpha = 0.6;
    c.fillStyle = deep;
    c.fillRect(0, 0, SIZE, SIZE);
    c.globalAlpha = 1;
    c.fillStyle = pale;
    const rows = 5, step = (SIZE - 2 * M - 40) / rows;
    for (let i = 0; i < rows; i++) {
      const line = title.slice(i * 6, i * 6 + 6) || title.slice(0, 6);
      c.save();
      fit(line, SIZE - 2 * M);
      const box = c.measureText('H').actualBoundingBoxAscent;
      c.translate(M, M + step * (i + 1) - 24);
      c.scale(1, (step - 24) / box);
      c.fillText(line, 0, 0);
      c.restore();
    }
  } else if (layout === 1) {
    // Two letters, too big for the sleeve
    c.drawImage(gradient(colors), 0, 0);
    const size = fit(title.slice(0, 2), SIZE * 1.12);
    c.globalCompositeOperation = 'difference';
    c.fillText(title.slice(0, 2), -SIZE * 0.06, SIZE / 2 + size * 0.35);
    c.globalCompositeOperation = 'source-over';
  } else {
    // A disc on plain card
    c.fillRect(0, 0, SIZE, SIZE);
    c.save();
    c.beginPath();
    c.arc(SIZE / 2, SIZE * 0.43, SIZE * 0.35, 0, 7);
    c.moveTo(SIZE * 0.56, SIZE * 0.43);
    c.arc(SIZE / 2, SIZE * 0.43, SIZE * 0.06, 0, 7);
    c.clip('evenodd');
    c.drawImage(gradient(colors), 0, 0);
    c.restore();
    c.fillStyle = deep;
    const name = title.slice(0, 9), size = fit(name, SIZE - 2 * M);
    c.fillText(name, M, SIZE - M - 44 - size * 0.02);
  }
  c.fillStyle = layout === 2 ? deep : layout === 1 ? '#fff' : pale;
  if (layout === 1) c.globalCompositeOperation = 'difference';
  c.font = '800 30px Archivo';
  c.fillText(`Track ${track + 1}`, M, SIZE - 34);
  return canvas;
}

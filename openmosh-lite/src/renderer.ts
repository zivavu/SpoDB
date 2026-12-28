// A small stand-in for OpenMosh's renderer: one source, one chain of effects.
import { getDefinition, getEffect } from 'openmosh/effects/index';
import { H, PYRAMID_DOWN_FRAG, effectFrameSize } from 'openmosh/gl/shader-lib';
import { createProgram, getUniformLocations } from 'openmosh/gl/utils';

const VERTEX = `#version 300 es
layout(location=0) in vec2 a_position;out vec2 v_uv;uniform float u_flipY;
void main(){gl_Position=vec4(a_position.x,a_position.y*u_flipY,0.,1.);v_uv=a_position*.5+.5;}`;
const COPY = `${H}void main(){outColor=texture(u_texture,v_uv);}`;

type Program = { program: WebGLProgram; u: Record<string, WebGLUniformLocation> };
type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };
type Pass = { flip?: number; time?: number; delta?: number; def?: any; values?: any; original?: WebGLTexture; feedback?: WebGLTexture; level?: WebGLTexture; texel?: [number, number]; finer?: number };

export class Renderer {
  gl: WebGL2RenderingContext;
  width = 0;
  height = 0;
  #float: boolean;
  #programs = new Map<string, Program>();
  #source!: Target;
  #swap: Target[] = [];
  #half: Target[] = [];
  #levels: { down: Target; up: Target }[] = [];
  /** What an effect remembers from earlier frames, by instance and pass. */
  #memory = new Map<string, { pair: Target[]; at: number }>();
  #phase = new Map<string, number>();

  constructor(public canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('No WebGL 2');
    this.gl = gl;
    this.#float = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  program(fragment: string): Program {
    let p = this.#programs.get(fragment);
    if (!p) {
      const program = createProgram(this.gl, VERTEX, fragment);
      this.#programs.set(fragment, p = { program, u: getUniformLocations(this.gl, program) });
    }
    return p;
  }

  #target(w: number, h: number, hdr = false, linear = false): Target {
    const gl = this.gl, tex = gl.createTexture()!, fbo = gl.createFramebuffer()!;
    const wide = hdr && this.#float;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    this.#linear(tex, linear);
    gl.texImage2D(gl.TEXTURE_2D, 0, wide ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, wide ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }

  #free(targets: Target[]) {
    for (const t of targets) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fbo); }
  }

  #linear(tex: WebGLTexture, on: boolean) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, side, on ? gl.LINEAR : gl.NEAREST);
  }

  /** Shows this picture from now on. Call again for each frame of a video. */
  load(picture: TexImageSource, w: number, h: number) {
    const gl = this.gl;
    if (w !== this.width || h !== this.height) {
      this.#free([this.#source, ...this.#swap, ...this.#half, ...this.#levels.flatMap((l) => [l.down, l.up])].filter(Boolean));
      this.forget();
      this.canvas.width = this.width = w;
      this.canvas.height = this.height = h;
      this.#source = this.#target(w, h);
      this.#swap = [this.#target(w, h), this.#target(w, h)];
      let hw = Math.max(1, Math.round(w / 2)), hh = Math.max(1, Math.round(h / 2));
      this.#half = [this.#target(hw, hh, true, true), this.#target(hw, hh, true, true)];
      this.#levels = [];
      while (this.#levels.length < 12 && Math.min(hw, hh) >= 16) {
        hw = Math.max(1, hw >> 1);
        hh = Math.max(1, hh >> 1);
        this.#levels.push({ down: this.#target(hw, hh, true, true), up: this.#target(hw, hh, true, true) });
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, this.#source.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, picture);
  }

  /** Clears what effects remember, for these instances or for all. */
  forget(keep: Set<string> = new Set()) {
    for (const [key, { pair }] of this.#memory) if (!keep.has(key.split(':')[0])) { this.#free(pair); this.#memory.delete(key); }
    for (const id of this.#phase.keys()) if (!keep.has(id)) this.#phase.delete(id);
  }

  #pass(p: Program, to: Target | null, input: WebGLTexture, o: Pass = {}) {
    const { gl } = this, { u } = p;
    const w = to?.w ?? this.width, h = to?.h ?? this.height;
    const bind = (unit: number, name: string, tex?: WebGLTexture) => {
      if (!tex || !u[name]) return;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(u[name], unit);
    };
    const set = (name: string, value?: number) => { if (u[name] && value !== undefined) gl.uniform1f(u[name], value); };
    gl.bindFramebuffer(gl.FRAMEBUFFER, to?.fbo ?? null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.program);
    bind(1, 'u_feedback', o.feedback);
    bind(2, 'u_level', o.level);
    bind(3, 'u_original', o.original);
    bind(0, 'u_texture', input);
    gl.activeTexture(gl.TEXTURE0);
    set('u_flipY', o.flip ?? 1);
    set('u_time', o.time ?? 0);
    set('u_delta', o.delta);
    set('u_finerThanFrame', o.finer);
    set('u_mediaFill', 1);
    set('u_chainAspect', this.width / this.height);
    if (u.u_resolution) gl.uniform2f(u.u_resolution, ...effectFrameSize(this.width, this.height));
    if (u.u_texel && o.texel) gl.uniform2f(u.u_texel, ...o.texel);
    if (o.def) o.def.setUniforms(gl, u, o.values);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Runs a pass that reads its own last result. */
  #remember(key: string, p: Program, input: WebGLTexture, hdr: boolean, o: Pass) {
    let m = this.#memory.get(key);
    if (!m) {
      m = { pair: [this.#target(this.width, this.height, hdr), this.#target(this.width, this.height, hdr)], at: 0 };
      this.#memory.set(key, m);
      this.#pass(this.program(COPY), m.pair[0], input);
    }
    this.#pass(p, m.pair[1 - m.at], input, { ...o, feedback: m.pair[m.at].tex });
    m.at = 1 - m.at;
    return m.pair[m.at].tex;
  }

  #spare = (input: WebGLTexture) => this.#half[this.#half[0].tex === input ? 1 : 0];

  /** Halves the picture down a ladder of sizes, then runs the pass on the way back up. */
  #pyramid(p: Program, input: WebGLTexture, def: any, values: any) {
    if (!this.#levels.length) return input;
    const down = this.program(PYRAMID_DOWN_FRAG), levels = this.#levels;
    let from: Target = { ...this.#half[0], tex: input };
    for (const l of levels) {
      this.#pass(down, l.down, from.tex, { texel: [1 / from.w, 1 / from.h] });
      from = l.down;
    }
    const finest = Math.min(...effectFrameSize(this.width, this.height)) / 2;
    for (let i = levels.length - 2; i >= -1; i--) {
      const to = i >= 0 ? levels[i].up : this.#spare(input);
      const finer = Math.min(1, Math.max(0, Math.log2(Math.min(to.w, to.h) / finest)));
      this.#pass(p, to, from.tex, { texel: [1 / from.w, 1 / from.h], level: i >= 0 ? levels[i].down.tex : input, def, values, finer });
      from = to;
    }
    return from.tex;
  }

  draw(effects: any[], time: number, dt: number) {
    let input = this.#source.tex, slot = 0;
    for (const { instanceId: id, defId, values } of effects) {
      const def = getEffect(defId)!.shader as any, info = getDefinition(defId)!;
      if (def.isNoop?.(values)) continue;

      // A speed moves the effect's own clock, so changing it never makes the picture jump.
      const rate = info.rateParam ?? 'speed';
      let clock = time, delta = dt;
      if (rate in values) {
        delta = dt * values[rate] ** (info.rateExponent ?? 1);
        clock = (this.#phase.get(id) ?? 0) + delta;
        this.#phase.set(id, clock);
      }
      const original = def.prePasses ? input : undefined;
      const o: Pass = { time: clock, delta, def, values, original };

      if (def.prePasses) {
        def.prePasses.forEach((pre: any, i: number) => {
          if (pre.skip?.(values)) return;
          const p = this.program(pre.fragment);
          if (pre.feedback) input = this.#remember(`${id}:${i}`, p, input, false, o);
          else if (pre.pyramid) input = this.#pyramid(p, input, def, values);
          else {
            const to = this.#spare(input), full = input === original;
            if (full) this.#linear(input, !!pre.linearFilter);
            this.#pass(p, to, input, o);
            if (full) this.#linear(input, false);
            input = to.tex;
          }
        });
      }
      const smooth = def.linearFilter || input !== original && !!def.prePasses, main = this.program(def.fragment), read = input;
      if (smooth) this.#linear(read, true);
      if (main.u.u_feedback) input = this.#remember(id, main, input, !!def.hdrFeedback, o);
      else {
        const to = this.#swap[slot];
        this.#pass(main, to, input, o);
        input = to.tex;
        slot = 1 - slot;
      }
      // Only the half-size buffers stay smooth.
      if (smooth && !this.#half.some((t) => t.tex === read)) this.#linear(read, false);
    }
    this.#pass(this.program(COPY), null, input, { flip: -1 });
  }
}

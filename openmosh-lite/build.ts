// Packs the page, and the effects it takes from OpenMosh, into site/index.html.
// Needs Bun and a checkout of https://github.com/zivavu/OpenMosh next to this repo:
//   bun openmosh-lite/build.ts
import { join, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

const here = import.meta.dir;
const openmosh = resolve(process.env.OPENMOSH ?? join(here, '../../OpenMosh'), 'src/lib').replaceAll('\\', '/');

/** Every effect a curated mosh may pick, less the heavy, the flashing and the near twins. */
const EFFECTS = `mirror kaleido tile bulge wobble swirl ripple ring-warp shockwave zoom shake
  feedback smear melt tunnel optical-flow
  slices pixel-sort data-bend jitter soft-glitch screen-jump patchwork quad-crush stylize-glitch
  channel-split rgb-burst stereoscopic
  duotone trio-tone aura thermal hsv-swap posterize solarize color-halves bleach color-correction
  edges neon-edges sobel-neon emboss relief
  chrome engraving ridgelines brushwork dither moire kintsugi
  glow prism-flare holo-foil liquid-light ghosting blur radial-blur
  scanlines vhs grain vignette`.split(/\s+/);

/** Stand-ins for the parts of OpenMosh that would drag in the rest of the app. */
const STUBS: Record<string, string> = {
  'effects/index.ts': `
    ${EFFECTS.map((id, i) => `import * as e${i} from '${openmosh}/effects/catalog/${id}.ts';`).join('\n')}
    export { FREQ_PRESETS } from '${openmosh}/effects/types.ts';
    export const CATALOG = [${EFFECTS.map((_, i) => `e${i}`)}];
    const byId = new Map(CATALOG.map((e) => [e.definition.id, e]));
    export const getEffect = (id) => byId.get(id);
    export const getDefinition = (id) => byId.get(id)?.definition;`,
  'effects/catalog/mask.ts': 'export const isMaskEffect = () => false;',
  'mesh/camera.ts': `export const TRANSFORM_3D_ID = 'transform-3d';`,
};

/** Drops comments and spare whitespace from the GLSL inside template strings. */
function packShaders(source: string) {
  return source.replace(/`([^`]*)`/g, (whole, text: string) => {
    if (!/;/.test(text)) return whole;
    const lines = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').split('\n').map((l) => l.trim());
    let out = '';
    for (const line of lines) {
      if (!line) continue;
      // Lines starting with # must stay on their own.
      if (line.startsWith('#')) out += `${out && !out.endsWith('\n') ? '\n' : ''}${line}\n`;
      else out += `${line.replace(/\s+/g, ' ').replace(/ ?([{}();,=+*<>?:&|]) ?/g, (_, c) => c)} `;
    }
    out = out.replace(/([;{},(]) (?=[^#])/g, '$1').replace(/ ?\/ ?/g, '/')
      .replace(/(\d)\.0+(?!\d)/g, '$1.').replace(/(?<![\w.])0\.(?=\d)/g, '.');
    return `\`${out}\``;
  });
}

const result = await Bun.build({
  entrypoints: [join(here, 'src/main.ts')],
  minify: true,
  target: 'browser',
  plugins: [{
    name: 'openmosh',
    setup(build) {
      build.onResolve({ filter: /^openmosh\// }, ({ path }) => ({ path: resolve(openmosh, `${path.slice('openmosh/'.length)}.ts`) }));
      build.onLoad({ filter: /OpenMosh[\\/]src[\\/]lib[\\/].*\.ts$/ }, async ({ path }) => {
        const name = path.replaceAll('\\', '/').split('/src/lib/')[1];
        const contents = STUBS[name] ?? await Bun.file(path).text();
        const shaders = /^(effects\/catalog\/|gl\/shader-lib|generators\/gradient\/shader)/.test(name);
        return { contents: shaders ? packShaders(contents) : contents, loader: 'ts' };
      });
    },
  }],
});
if (!result.success) throw new AggregateError(result.logs, 'Build failed');

const read = (name: string) => Bun.file(join(here, 'src', name)).text();
const font = Buffer.from(await Bun.file(join(here, 'src/archivo.woff2')).arrayBuffer()).toString('base64');
const css = (await read('style.css')).replace('FONT', () => font).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, '').replace(/ ?([{};,]) ?/g, '$1').replace(/: /g, ':');
const js = (await result.outputs[0].text()).replaceAll('</script', '<\\/script');
const html = (await read('index.html'))
  .replace('/*css*/', () => css).replace('/*js*/', () => js);
await Bun.write(join(here, 'site/index.html'), html);
const packed = brotliCompressSync(html).length;
console.log(`${EFFECTS.length} effects, ${html.length} bytes, ${packed} compressed, about ${Math.ceil(packed / 150)} rows`);

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const root = dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  options: {
    composer: { type: 'string' },
    chrome: { type: 'string' },
    out: { type: 'string', default: join(root, 'png') },
    size: { type: 'string' },
    gpu: { type: 'boolean' },
  },
  allowPositionals: true,
});

const config = JSON.parse(await readFile(join(root, 'materials.json'), 'utf8'));
const assets = new Map();
for (const file of (await readdir(join(root, 'layers'))).sort()) {
  const id = file.replace(/\.svg$/, '');
  const svg = await readFile(join(root, 'layers', file), 'utf8');
  assets.set(id, svg.slice(svg.indexOf('>') + 1, svg.lastIndexOf('</svg>')).trim());
}

const svgDocument = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="1024" height="1024" viewBox="0 0 1024 1024">\n${body}\n</svg>\n`;
const svgGroup = ([id, body]) =>
  `  <g id="layer-${id}" inkscape:groupmode="layer" inkscape:label="${id}">\n${body}\n  </g>`;

const baseSvg = svgDocument(Array.from(assets, svgGroup).join('\n'));
await writeFile(join(root, 'guanmo-base.svg'), baseSvg);
if (positionals[0] === 'svg') process.exit(0);

const plan = positionals.length ? positionals : ['base', ...Object.keys(config.presets)];
for (const id of plan) {
  if (id !== 'base' && !Object.hasOwn(config.presets, id)) throw new Error(`Unknown variant ${id}`);
}

const require = createRequire(import.meta.url);
const composer = values.composer
  ? resolve(values.composer)
  : dirname(require.resolve('liquid-composer/package.json'));
const composerRequire = createRequire(join(composer, 'package.json'));
const { chromium } = composerRequire('playwright-core');
const { preview } = await import(pathToFileURL(composerRequire.resolve('vite')).href);
const { checkRecipe } = await import(pathToFileURL(join(composer, 'scripts/agent/session.mjs')).href);

const matte = { enabled: false, shadow: { enabled: false, value: 0 } };
function glass(preset) {
  return {
    enabled: true,
    specular: 'inside',
    specularIntensity: preset.light,
    translucency: { enabled: true, value: preset.translucency },
    refraction: { enabled: true },
    blur: { enabled: false, value: 0 },
    shadow: { enabled: preset.shadow > 0, value: preset.shadow },
    aberration: 0,
    effects: {
      keyHighlight: preset.top,
      fillHighlight: preset.bottom,
      darklight: preset.dark,
      refraction: preset.refraction,
      bevel: preset.height,
      frostiness: 0,
    },
  };
}

function recipe(id) {
  const preset = config.presets[id];
  const layers = [];
  for (const [name, body] of assets) {
    if (name === '09-left-page') continue;
    const isSheet = name === '08-right-page';
    const source = isSheet ? body + '\n' + assets.get('09-left-page') : body;
    const material = isSheet ? preset?.sheet : name === '03-bookmark' ? preset?.bookmark : undefined;
    layers.push({ name, src: svgDocument(source), liquidGlass: material ? glass(material) : matte });
  }
  return {
    name: `Guanmo ${id}`,
    appearance: 'default',
    background: { colors: [config.background, config.background] },
    layers: layers.reverse(),
  };
}

const server = await preview({ root: composer, configFile: false, logLevel: 'silent',
  preview: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  const args = values.gpu
    ? ['--enable-gpu', '--ignore-gpu-blocklist']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  const executable = values.chrome ? { executablePath: resolve(values.chrome) } : { channel: 'chrome' };
  browser = await chromium.launch({ ...executable, headless: true, args });
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error.message));
  await page.goto(new URL('?agent', server.resolvedUrls.local[0]).href);
  await page.waitForFunction(() => window.liquidComposer);
  const renderer = await page.evaluate(async () => {
    await window.liquidComposer.ready;
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return gl && gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  });
  if (!renderer) throw new Error('WebGL2 is required for the glass materials.');
  console.log(renderer);
  const out = resolve(values.out);
  await mkdir(out, { recursive: true });
  for (const id of plan) {
    const input = await checkRecipe(recipe(id));
    const size = Number(values.size ?? config.size);
    const rendered = await page.evaluate(async ({ input, size }) => {
      await window.liquidComposer.apply(input);
      const png = await window.liquidComposer.render({ size, bare: true });
      if (window.liquidComposer.state().webgl !== 'active') throw new Error('WebGL2 rendering is inactive.');
      return png;
    }, { input, size });
    const file = join(out, `guanmo-${id}-${size}.png`);
    await writeFile(file, Buffer.from(rendered, 'base64'));
    console.log(file);
  }
} finally {
  await browser?.close();
  await server.close();
}

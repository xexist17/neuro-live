// Bundles the app into a folder of static files that any HTTPS host can serve.
//   node build.mjs        → dist/      (release: locked-down content security policy)
//   node build.mjs --dev  → dist-dev/  (tests: service URLs can be overridden via ?stt= & ?llm=)
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const dev = process.argv.includes('--dev');
const out = dev ? 'dist-dev' : 'dist';

// The page may only talk to the two services it needs, so the API keys it
// holds cannot be sent anywhere else even if a dependency misbehaved.
const CSP = [
  "default-src 'self'",
  "connect-src 'self' https://api.anthropic.com wss://*.soniox.com https://*.soniox.com",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await build({
  entryPoints: { app: 'src/main.ts' },
  outdir: out,
  bundle: true,
  format: 'esm',
  splitting: true, // keeps the script converter out of the main bundle until it is needed
  chunkNames: 'chunk-[hash]',
  target: ['safari16', 'chrome110'],
  minify: !dev,
  sourcemap: dev,
  define: { __DEV__: String(dev) },
  logLevel: 'info',
});

const html = await readFile('src/index.html', 'utf8');
const meta = dev ? '' : `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;
await writeFile(`${out}/index.html`, html.replace('<!--CSP-->', meta));

for (const file of ['style.css', 'pcm-worklet.js', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-512.png']) {
  await cp(`src/${file}`, `${out}/${file}`);
}
console.log(`Built ${out}/`);

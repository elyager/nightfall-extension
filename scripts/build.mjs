import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import * as esbuild from 'esbuild';

const args = new Set(process.argv.slice(2));
const isWatch = args.has('--watch');
const shouldZip = args.has('--zip');

const outdir = resolve('dist');

function copyStaticAssets() {
  mkdirSync(outdir, { recursive: true });
  cpSync(resolve('public'), outdir, {
    recursive: true,
    filter: (source) => !source.endsWith('.DS_Store'),
  });
  cpSync(resolve('manifest.json'), resolve(outdir, 'manifest.json'));
  cpSync(resolve('entrypoints/popup/index.html'), resolve(outdir, 'popup.html'));
}

const buildOptions = {
  entryPoints: {
    background: resolve('entrypoints/background.ts'),
    'content-scripts/content': resolve('entrypoints/content.ts'),
    popup: resolve('entrypoints/popup/main.ts'),
  },
  outdir,
  bundle: true,
  format: 'iife',
  target: 'chrome127',
  minify: !isWatch,
  sourcemap: isWatch ? 'inline' : false,
  logLevel: 'info',
};

rmSync(outdir, { recursive: true, force: true });
copyStaticAssets();

if (isWatch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();

  const staticPaths = [
    resolve('manifest.json'),
    resolve('entrypoints/popup/index.html'),
    resolve('public'),
  ];
  for (const targetPath of staticPaths) {
    watch(targetPath, { recursive: targetPath.endsWith('public') }, () => {
      try {
        copyStaticAssets();
        console.log('[nightfall] synced static assets to dist/');
      } catch (error) {
        console.error('[nightfall] failed to copy static assets:', error);
      }
    });
  }

  console.log('[nightfall] watching for changes — load dist/ as an unpacked extension in Chrome');
} else {
  await esbuild.build(buildOptions);

  if (shouldZip) {
    const manifest = JSON.parse(readFileSync(resolve('manifest.json'), 'utf8'));
    const outputDir = resolve('output');
    mkdirSync(outputDir, { recursive: true });
    const zipPath = resolve(outputDir, `nightfall-extension-${manifest.version}-chrome.zip`);
    rmSync(zipPath, { force: true });
    execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: outdir });
    console.log(`[nightfall] created ${zipPath}`);
  }
}

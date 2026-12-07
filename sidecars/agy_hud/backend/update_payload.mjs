import fsp from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

export function validateStagedRuntime(payloadDir, pluginManifest) {
  // Parse and link staged modules without evaluating their code.
  return new Promise((resolve, reject) => {
    const execArgv = ['--experimental-vm-modules', '--no-warnings'];
    if (process.allowedNodeEnvironmentFlags.has('--experimental-sqlite')) execArgv.push('--experimental-sqlite');
    const worker = new Worker(new URL(import.meta.url), {
      execArgv,
      workerData: { stagedRuntimeDir: payloadDir, pluginManifest },
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`无法校验更新包运行文件（退出码 ${code}）`));
    });
  });
}

const HTML_TAG = /<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>|<link\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const HTML_ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const CSS_IMPORT = /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s"'();]+))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi;

async function checkRuntimeFiles(payloadDir, pluginManifest) {
  const styles = new Set();
  const serverModules = new Map();
  const panelModules = new Map();
  const builtinModules = new Map();
  const sidecarDir = path.join(payloadDir, 'sidecars', 'agy_hud');
  const panelIndex = path.join(sidecarDir, 'panel', 'index.html');

  function resolveLocal(specifier, fromFile, panel = false) {
    const ref = specifier.trim();
    if (!ref || /^(?:[\w+.-]+:|\/\/|#)/.test(ref)) return null;
    if (panel && ref.startsWith('/')) {
      return fileURLToPath(new URL(`.${ref}`, pathToFileURL(panelIndex)));
    }
    return fileURLToPath(new URL(ref, pathToFileURL(fromFile)));
  }

  async function readRuntimeFile(file) {
    const relative = path.relative(payloadDir, file);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('更新包的运行文件引用超出了暂存目录');
    }
    const name = relative.split(path.sep).join('/');
    try {
      if (!(await fsp.stat(file)).isFile()) throw new Error('不是普通文件');
      return await fsp.readFile(file, 'utf8');
    } catch (error) {
      throw new Error(`更新包缺少或无法读取运行文件 ${name}`, { cause: error });
    }
  }

  function parseScript(source, file, classic = false) {
    try {
      return classic ? new vm.Script(source, { filename: file }) : new vm.SourceTextModule(source, { identifier: file });
    } catch (error) {
      throw new Error(`更新包的脚本语法无效（${path.basename(file)}）：${error.message}`, { cause: error });
    }
  }

  function loadModule(file, panel) {
    const modules = panel ? panelModules : serverModules;
    if (!modules.has(file)) {
      modules.set(file, readRuntimeFile(file).then((source) => parseScript(source, file)));
    }
    return modules.get(file);
  }

  async function checkStyle(file, panel) {
    if (!file || styles.has(file)) return;
    styles.add(file);
    const source = await readRuntimeFile(file);
    for (const [, quoted, singleQuoted, unquoted] of source.matchAll(CSS_IMPORT)) {
      const ref = quoted || singleQuoted || unquoted;
      if (ref) await checkStyle(resolveLocal(ref, file, panel), panel);
    }
  }

  async function linkScript(module, panel = false) {
    if (module.status !== 'unlinked') return;
    await module.link(async (specifier, importer) => {
      if (/^\.\.?\//.test(specifier) || (panel && /^\/(?!\/)/.test(specifier))) {
        const dependency = resolveLocal(specifier, importer.identifier, panel);
        const extension = path.extname(dependency).toLowerCase();
        if (!extension || extension === '.js' || extension === '.mjs') return loadModule(dependency, panel);
        if (extension === '.css') await checkStyle(dependency, panel);
        else await readRuntimeFile(dependency);
      } else if (isBuiltin(specifier)) {
        const name = specifier.replace(/^node:/, '');
        if (!builtinModules.has(name)) {
          builtinModules.set(name, import(specifier).then((exports) => new vm.SyntheticModule(Object.keys(exports), () => {})));
        }
        return builtinModules.get(name);
      }
      return new vm.SyntheticModule(['default'], () => {});
    });
  }

  const coreManifest = path.join(sidecarDir, 'sidecar.json');
  const manifestFiles = new Set([coreManifest]);
  const sidecars = pluginManifest?.sidecars;
  for (const sidecar of typeof sidecars === 'string' ? [sidecars] : Object.values(sidecars ?? {})) {
    const ref = typeof sidecar === 'string' ? sidecar : sidecar?.manifest ?? sidecar?.path;
    if (typeof ref === 'string' && ref) manifestFiles.add(path.resolve(payloadDir, ref));
  }
  for (const file of manifestFiles) {
    const source = await readRuntimeFile(file);
    const name = path.relative(payloadDir, file).split(path.sep).join('/');
    let manifest;
    try {
      manifest = JSON.parse(source);
    } catch (error) {
      throw new Error(`更新包的 ${name} 不是有效的 JSON`, { cause: error });
    }
    const entry = Array.isArray(manifest?.args) ? manifest.args[0] : null;
    if (typeof entry !== 'string' || !entry.trim() || entry.startsWith('-')) {
      throw new Error(`更新包的 ${name} 缺少有效入口`);
    }
    await linkScript(await loadModule(path.resolve(path.dirname(file), entry), false));
  }

  const html = await readRuntimeFile(panelIndex);
  for (const [, scriptAttrs, inlineScript, linkAttrs] of html.matchAll(HTML_TAG)) {
    const values = scriptAttrs ?? linkAttrs;
    if (values == null) continue;
    const attrs = new Map(Array.from(values.matchAll(HTML_ATTR), ([, key, quoted, singleQuoted, unquoted]) => [
      key.toLowerCase(), quoted ?? singleQuoted ?? unquoted ?? '',
    ]));
    if (scriptAttrs != null) {
      const scriptType = (attrs.get('type') || '').trim().toLowerCase().split(';')[0].trim();
      const isModule = scriptType === 'module';
      const isJsScript = !scriptType || isModule ||
        scriptType === 'text/javascript' || scriptType === 'application/javascript' ||
        scriptType === 'application/ecmascript' || scriptType === 'text/ecmascript';
      if (!isJsScript) continue;
      const classic = !isModule;
      if (attrs.has('src')) {
        const file = resolveLocal(attrs.get('src'), panelIndex, true);
        if (!file) continue;
        if (classic) parseScript(await readRuntimeFile(file), file, true);
        else await linkScript(await loadModule(file, true), true);
      } else if (classic) {
        parseScript(inlineScript, panelIndex, true);
      } else {
        await linkScript(parseScript(inlineScript, panelIndex), true);
      }
    } else {
      const rel = (attrs.get('rel') || '').toLowerCase().split(/\s+/);
      const as = attrs.get('as')?.toLowerCase();
      const ref = attrs.get('href') || '';
      if (rel.includes('stylesheet') || (rel.includes('preload') && as === 'style')) {
        await checkStyle(resolveLocal(ref, panelIndex, true), true);
      } else if (rel.includes('modulepreload') || (rel.includes('preload') && as === 'script')) {
        const file = resolveLocal(ref, panelIndex, true);
        if (!file) continue;
        let module;
        try {
          module = await loadModule(file, true);
        } catch (error) {
          if (rel.includes('modulepreload')) throw error;
          // Ordinary preload does not choose between classic and module syntax.
          parseScript(await readRuntimeFile(file), file, true);
        }
        if (module) await linkScript(module, true);
      }
    }
  }
}

if (!isMainThread && workerData?.stagedRuntimeDir) {
  await checkRuntimeFiles(workerData.stagedRuntimeDir, workerData.pluginManifest);
}

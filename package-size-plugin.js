'use strict';

const fs = require('fs');
const path = require('path');

const MIN_FILE_SIZE = 100 * 1000;
const OTHER = '(webpack runtime / other)';

/**
 * After a build, prints the biggest packages of a bundle to the console and writes
 * the packages of at least 100 KB to a text file. Package sizes are the "Stat" sizes of
 * webpack-bundle-analyzer (module sources before minification), counted per package.
 * The analyzer counts per folder instead, so a folder there also includes other
 * packages that webpack merged into its modules, and its nested node_modules.
 *
 * Options:
 *   asset      RegExp for the JS file to inspect, e.g. /js\/index/. Default: the biggest JS file.
 *   top        Number of packages to print to the console. Default: 10.
 *   showAll    true lists every package in the file, not only those of at least 100 KB. Default: false.
 *   showDuplicates  true also lists packages bundled from more than one location. Default: false.
 *   outputDir  Where packages.txt goes. Default: <webpack context>/bundle-report.
 *   groupBy    (file) => string | undefined. Overrides the package name of a source file.
 */
class PackageSizePlugin {
  constructor({ asset, top = 10, showAll = false, showDuplicates = false, outputDir, groupBy } = {}) {
    this.options = { asset, top, showAll, showDuplicates, outputDir, groupBy };
    this.packageCache = new Map();
  }

  apply(compiler) {
    compiler.hooks.done.tap('PackageSizePlugin', (stats) => {
      if (compiler.watchMode || stats.hasErrors()) return;

      const logger = compiler.getInfrastructureLogger('PackageSizePlugin');
      try {
        const report = this.createReport(stats.compilation);
        if (!report) {
          logger.warn('No matching JS file found, so there is no package size report.');
          return;
        }

        const dir = path.resolve(compiler.context, this.options.outputDir || 'bundle-report');
        const suffix = compiler.name ? `.${compiler.name.replace(/[^\w.-]+/g, '_')}` : '';
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `packages${suffix}.txt`), this.formatFile(report) + '\n');
        console.log(`\n${this.formatConsole(report)}\n`);
      } catch (error) {
        // A reporting problem must never fail a production build.
        logger.warn(`Could not create the package size report: ${error.stack}`);
      }
    });
  }

  createReport(compilation) {
    const { chunkGraph } = compilation;
    const candidates = [];
    for (const chunk of compilation.chunks) {
      for (const file of chunk.files) {
        const name = file.split('?')[0];
        if (!/\.[cm]?js$/.test(name) || /\.hot-update\.js$/.test(name)) continue;
        if (this.options.asset && name.search(this.options.asset) === -1) continue;
        const asset = compilation.getAsset(file);
        const size = asset ? asset.info.size || asset.source.size() : 0;
        candidates.push({ chunk, file, size });
      }
    }
    if (!candidates.length) return null;
    const { chunk, file, size } = candidates.reduce((a, b) => (b.size > a.size ? b : a));

    const packages = new Map();
    let statSize = 0;
    const add = (module) => {
      // Scope-hoisted modules are merged into one; count what is inside.
      if (Array.isArray(module.modules)) {
        module.modules.forEach(add);
        return;
      }
      const bytes = module.size('javascript');
      if (!bytes) return;
      const { name, location } = this.getPackage(module, compilation.compiler.context);
      let entry = packages.get(name);
      if (!entry) packages.set(name, (entry = { name, size: 0, modules: 0, locations: new Set() }));
      entry.size += bytes;
      entry.modules += 1;
      if (location) entry.locations.add(location);
      statSize += bytes;
    };
    for (const module of chunkGraph.getChunkModulesIterable(chunk)) {
      if (chunkGraph.getModuleSourceTypes(module, chunk.runtime).has('javascript')) add(module);
    }

    return {
      date: new Date().toISOString(),
      file,
      emittedSize: size,
      statSize,
      packages: [...packages.values()]
        .map((entry) => ({ ...entry, locations: [...entry.locations].sort() }))
        .sort((a, b) => b.size - a.size || a.name.localeCompare(b.name)),
    };
  }

  getPackage(module, context) {
    const file = module.nameForCondition && module.nameForCondition();
    if (!file) return { name: OTHER };

    const custom = this.options.groupBy && this.options.groupBy(file);
    if (custom) return { name: custom };

    // node_modules/foo, node_modules/@scope/foo, and pnpm's node_modules/.pnpm/x/node_modules/foo
    const match = /^(.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+))[\\/]/.exec(file);
    if (match) {
      return { name: match[2].replace('\\', '/'), location: relative(context, match[1]) };
    }

    // Workspace package: the nearest package.json that has a name.
    const found = this.findWorkspacePackage(path.dirname(file));
    return found
      ? { name: found.name, location: relative(context, found.dir) }
      : { name: OTHER };
  }

  findWorkspacePackage(dir) {
    if (this.packageCache.has(dir)) return this.packageCache.get(dir);
    const json = readJson(path.join(dir, 'package.json'));
    const parent = path.dirname(dir);
    let found = null;
    if (json && json.name) found = { name: json.name, dir };
    else if (parent !== dir) found = this.findWorkspacePackage(parent);
    this.packageCache.set(dir, found);
    return found;
  }

  formatConsole(report) {
    const { top } = this.options;
    return this.format(report, 'Biggest packages', report.packages.slice(0, top), top);
  }

  formatFile(report) {
    if (this.options.showAll) return this.format(report, 'Biggest packages', report.packages);
    const big = report.packages.filter((entry) => entry.size >= MIN_FILE_SIZE);
    return this.format(report, 'Biggest packages bigger than 100KB', big);
  }

  format(report, title, packages, maxCopies = Infinity) {
    const lines = [
      `Built: ${report.date}`,
      `Bundle: ${report.file}`,
      `Emitted file: ${formatSize(report.emittedSize)}`,
      `Packages before minification (Stat): ${formatSize(report.statSize)}`,
      '',
      `${title} (${packages.length} of ${report.packages.length}):`,
    ];
    for (const { name, size, modules } of packages) {
      const share = ((size / report.statSize) * 100).toFixed(1);
      lines.push(`  * ${name} - ${formatSize(size)} (${share}%, ${formatModules(modules)})`);
    }

    const copies = this.options.showDuplicates
      ? report.packages.filter((entry) => entry.locations.length > 1)
      : [];
    if (copies.length) {
      lines.push('', 'Packages bundled from more than one location:');
      for (const { name, locations } of copies.slice(0, maxCopies)) {
        lines.push(`  * ${name}`, ...locations.map((location) => `      ${location}`));
      }
    }

    return lines.join('\n');
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function relative(from, to) {
  return path.relative(from, to).replace(/\\/g, '/') || '.';
}

// 1 MB = 1,000,000 bytes, as in the webpack-bundle-analyzer 5 report.
function formatSize(bytes) {
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(2)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(2)} KB`;
  return `${bytes} B`;
}

function formatModules(count) {
  return `${count} ${count === 1 ? 'module' : 'modules'}`;
}

module.exports = PackageSizePlugin;

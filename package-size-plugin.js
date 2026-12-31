'use strict';

const fs = require('fs');
const path = require('path');

const MIN_FILE_SIZE = 100 * 1000;
const OTHER = '(webpack runtime / other)';
const DETAILS_LIMIT = 5;

/**
 * After a build, prints the biggest packages of a bundle to the console and writes
 * the packages of at least 100 KB to a text file. Package sizes are the "Stat" sizes of
 * webpack-bundle-analyzer (module sources before minification), counted per package.
 * The analyzer counts per folder instead, so a folder there also includes other
 * packages that webpack merged into its modules, and its nested node_modules.
 *
 * Options:
 *   asset      RegExp for the JS file to measure, e.g. /js\/index/. If it matches several
 *              files, they are added up. Default: all JS files of the build.
 *   top        Number of packages to print to the console. Default: 10.
 *   showAll    true lists every package in the file, not only those of at least 100 KB. Default: false.
 *   showDuplicates  true also lists packages bundled from more than one location. Default: false.
 *   detailed   true adds the location, module formats, biggest folders and files, and importers of
 *              every listed package. Default: false.
 *   outputDir  Where packages.txt goes. Default: <webpack context>/bundle-report.
 *   groupBy    (file) => string | undefined. Overrides the package name of a source file.
 */
class PackageSizePlugin {
  constructor({
    asset,
    top = 10,
    showAll = false,
    showDuplicates = false,
    detailed = false,
    outputDir,
    groupBy,
  } = {}) {
    this.options = { asset, top, showAll, showDuplicates, detailed, outputDir, groupBy };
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
        const reportFile = path.join(dir, `packages${suffix}.txt`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(reportFile, this.formatFile(report) + '\n');
        console.log(`\n${this.formatConsole(report)}\n\nReport file: ${reportFile}\n`);
      } catch (error) {
        // A reporting problem must never fail a production build.
        logger.warn(`Could not create the package size report: ${error.stack}`);
      }
    });
  }

  createReport(compilation) {
    const { chunkGraph } = compilation;
    const files = new Map();
    const chunks = new Map();
    for (const chunk of compilation.chunks) {
      for (const file of chunk.files) {
        const name = file.split('?')[0];
        if (!/\.[cm]?js$/.test(name) || /\.hot-update\.js$/.test(name)) continue;
        if (this.options.asset && name.search(this.options.asset) === -1) continue;
        const asset = compilation.getAsset(file);
        const size = asset ? asset.info.size || asset.source.size() : 0;
        files.set(file, size);
        chunks.set(chunk, file);
      }
    }
    if (!files.size) return null;

    const { context } = compilation.compiler;
    const packages = new Map();
    const included = new Map();
    let statSize = 0;
    let repeatedSize = 0;
    const add = (module, merged, chunk) => {
      // Scope-hoisted modules are merged into one; count what is inside.
      if (Array.isArray(module.modules)) {
        module.modules.forEach((inner) => add(inner, module, chunk));
        return;
      }
      const bytes = module.size('javascript');
      if (!bytes) return;
      const { name, location } = this.getPackage(module, context);
      let entry = packages.get(name);
      if (!entry) {
        entry = { name, size: 0, modules: 0, locations: new Set(), jsFiles: new Map() };
        packages.set(name, entry);
      }
      entry.size += bytes;
      if (location) entry.locations.add(location);
      addSize(entry.jsFiles, chunks.get(chunk), bytes);
      statSize += bytes;

      // A module that is in several JS files takes space in each of them.
      let info = included.get(module);
      if (info) {
        repeatedSize += bytes;
      } else {
        entry.modules += 1;
        info = { name, bytes: 0, targets: new Set([module]), runtimes: new Set() };
        included.set(module, info);
      }
      info.bytes += bytes;
      info.runtimes.add(chunk.runtime);
      // Webpack moves the importers of a merged module's root to the merged module.
      if (merged && merged.rootModule === module) info.targets.add(merged);
    };
    for (const chunk of chunks.keys()) {
      for (const module of chunkGraph.getChunkModulesIterable(chunk)) {
        if (chunkGraph.getModuleSourceTypes(module, chunk.runtime).has('javascript')) {
          add(module, null, chunk);
        }
      }
    }
    if (this.options.detailed) this.addDetails(compilation, packages, included);

    return {
      date: new Date().toISOString(),
      files: [...files].map(([name, size]) => ({ name, size })).sort((a, b) => b.size - a.size),
      emittedSize: [...files.values()].reduce((sum, size) => sum + size, 0),
      statSize,
      repeatedSize,
      packages: [...packages.values()]
        .map((entry) => ({ ...entry, locations: [...entry.locations].sort() }))
        .sort((a, b) => b.size - a.size || a.name.localeCompare(b.name)),
    };
  }

  addDetails(compilation, packages, included) {
    const { moduleGraph, requestShortener } = compilation;
    const { context } = compilation.compiler;

    for (const entry of packages.values()) {
      entry.formats = new Map();
      entry.folders = new Map();
      entry.files = new Map();
      entry.importers = new Map();
    }

    for (const [module, { name, bytes, targets, runtimes }] of included) {
      const entry = packages.get(name);
      const format = getFormat(module);
      const total = entry.formats.get(format) || { size: 0, modules: 0 };
      total.size += bytes;
      total.modules += 1;
      entry.formats.set(format, total);

      const source = module.nameForCondition && module.nameForCondition();
      if (source) {
        // Paths are relative to the package, or to the webpack context if it has several locations.
        const [location] = entry.locations;
        const base = entry.locations.size === 1 ? path.resolve(context, location) : context;
        const file = relative(base, source);
        addSize(entry.files, file, bytes);
        const parts = file.split('/').slice(0, -1);
        const depth = parts.filter((part) => part === '..').length + 2;
        addSize(entry.folders, parts.slice(0, depth).join('/') || '.', bytes);
      } else {
        addSize(entry.files, module.readableIdentifier(requestShortener), bytes);
      }

      const connections = [...targets].flatMap((target) => [...moduleGraph.getIncomingConnections(target)]);
      for (const connection of connections) {
        const { dependency } = connection;
        // The original importer, also when webpack has merged it into another module.
        const importer = dependency && moduleGraph.getParentModule(dependency);
        const from = importer && included.get(importer);
        if (!from || from.name === name) continue;
        if (![...runtimes].some((runtime) => connection.isTargetActive(runtime))) continue;

        const kind = dependency.category === 'commonjs' ? 'require' : 'import';
        if (!entry.importers.has(kind)) entry.importers.set(kind, new Map());
        const byPackage = entry.importers.get(kind);
        if (!byPackage.has(from.name)) byPackage.set(from.name, new Set());
        const file = importer.nameForCondition && importer.nameForCondition();
        byPackage.get(from.name).add(file ? relative(context, file) : from.name);
      }
    }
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
    const { files } = report;
    const split = files.length > 1;
    const lines = [
      `Built: ${report.date}`,
      `Bundle: ${split ? `${files.length} JS files` : files[0].name}`,
      `Emitted ${split ? 'files' : 'file'}: ${formatSize(report.emittedSize)}`,
      `Packages before minification (Stat): ${formatSize(report.statSize)}`,
    ];
    if (report.repeatedSize) {
      lines.push(`  of which repeated in more than one JS file: ${formatSize(report.repeatedSize)}`);
    }
    if (split) {
      const shown = files.slice(0, this.options.top);
      lines.push('', `Biggest JS files (${shown.length} of ${files.length}):`);
      lines.push(...shown.map(({ name, size }) => `  * ${name} - ${formatSize(size)}`));
    }
    lines.push('', `${title} (${packages.length} of ${report.packages.length}):`);
    for (const entry of packages) {
      const { name, size, modules } = entry;
      const share = ((size / report.statSize) * 100).toFixed(1);
      const spread = entry.jsFiles.size > 1 ? `, in ${entry.jsFiles.size} JS files` : '';
      lines.push(`  * ${name} - ${formatSize(size)} (${share}%, ${formatModules(modules)}${spread})`);
      if (this.options.detailed) lines.push(...formatDetails(entry), '');
    }
    if (lines[lines.length - 1] === '') lines.pop();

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

function getFormat(module) {
  if (!module.type.startsWith('javascript/')) return module.type;
  return module.buildMeta && module.buildMeta.exportsType === 'namespace' ? 'ESM' : 'CommonJS';
}

function addSize(map, key, bytes) {
  map.set(key, (map.get(key) || 0) + bytes);
}

function formatDetails(entry) {
  const lines = [];
  const list = (title, items) => {
    if (!items.length) return;
    lines.push(`      ${title}:`);
    lines.push(...items.slice(0, DETAILS_LIMIT).map((item) => `        ${item}`));
    if (items.length > DETAILS_LIMIT) lines.push(`        ... and ${items.length - DETAILS_LIMIT} more`);
  };
  const bySize = (map) =>
    [...map].sort((a, b) => b[1] - a[1]).map(([name, size]) => `${name} - ${formatSize(size)}`);

  list('Location', entry.locations);
  if (entry.jsFiles.size > 1) list('In JS files', bySize(entry.jsFiles));
  list(
    'Formats',
    [...entry.formats]
      .sort((a, b) => b[1].size - a[1].size)
      .map(([format, { size, modules }]) => `${format} - ${formatSize(size)} (${formatModules(modules)})`)
  );
  list('Biggest folders', bySize(entry.folders));
  list('Biggest files', bySize(entry.files));
  for (const kind of ['require', 'import']) {
    const importers = [...(entry.importers.get(kind) || [])]
      .sort((a, b) => b[1].size - a[1].size)
      .map(([name, files]) => {
        const more = files.size > 1 ? ` and ${files.size - 1} more` : '';
        return `${name} - ${[...files].sort()[0]}${more}`;
      });
    list(`Used with ${kind} by`, importers);
  }
  return lines;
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

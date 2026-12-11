import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pi's Jiti provides this require function when it loads the extension.
declare const require: {
  transform(options: {
    source: string;
    filename: string;
    ts: true;
    async: true;
    interopDefault: false;
  }): string;
};

function workerModule(file: string, imports: Record<string, string> = {}) {
  const url = new URL(file, import.meta.url);
  // Give the worker transform its own Jiti cache entry.
  const source = `/* Pi-logf Worker */${readFileSync(url, 'utf8')}`;
  const code = require.transform({
    source,
    filename: fileURLToPath(url),
    ts: true,
    async: true,
    interopDefault: false,
  });

  // Give Jiti's output its exports and import function. Load filter scripts with Node.
  return new URL(`data:text/javascript,${encodeURIComponent(`
    const exports = {};
    const imports = ${JSON.stringify(imports)};
    const jitiImport = (specifier) => Object.hasOwn(imports, specifier)
      ? import(imports[specifier]).then((module) => module.default)
      : import(specifier);
    ${code}
    export default exports;
    //# sourceURL=${url.href}
  `)}`);
}

export const workerEntry = workerModule('./runner.ts', {
  './helpers.ts': workerModule('./helpers.ts').href,
  './survey.ts': workerModule('./survey.ts').href,
});

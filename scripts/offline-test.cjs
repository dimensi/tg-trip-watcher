const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');

const urlFor = path => pathToFileURL(resolve(path)).href;
const entrypoint = urlFor('src/index.ts');
const dotenvFixture = urlFor('scripts/offline-dotenv.cjs');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'dotenv') return nextResolve(dotenvFixture, context);
    const result = nextResolve(specifier, context);
    if (result.url === entrypoint || /\/node_modules\/dotenv\//.test(result.url)) {
      throw new Error('Offline tests must inject runtime dependencies');
    }
    return result;
  },
});

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadPackageVersion(): string {
  try {
    const pkg = require('../package.json') as { version?: string };
    if (typeof pkg?.version === 'string' && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback if package.json is not adjacent
  }
  return '0.1.0';
}

export const PUSHME_VERSION = loadPackageVersion();

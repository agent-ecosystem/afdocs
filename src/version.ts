import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Version of the afdocs package, read from its package.json. */
export const AFDOCS_VERSION = (require('../package.json') as { version: string }).version;

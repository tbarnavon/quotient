// CLI sessions run Quotient's MCP server under Landlock, which can read dist/ but not /app/package.json.
// Node refuses to start an ES module when the nearest package.json is unreadable, so dist carries its own.
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../dist/package.json', import.meta.url), '{ "type": "module" }\n');

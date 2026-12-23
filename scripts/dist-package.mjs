// CLI sessions run Quotient's MCP server under Landlock, which can read dist/ but not /app/package.json.
// Node refuses to start an ES module when the nearest package.json is unreadable, so dist carries its own.
import { chmodSync, cpSync, rmSync, writeFileSync } from 'node:fs';
writeFileSync(new URL('../dist/package.json', import.meta.url), '{ "type": "module" }\n');

const distFixtures = new URL('../dist/src/evaluation-fixtures/', import.meta.url);
rmSync(distFixtures, { recursive: true, force: true });
cpSync(new URL('../src/evaluation-fixtures/', import.meta.url), distFixtures, { recursive: true });
// Provider sessions can read dist but run as their own users in the Docker image, which root builds and serves.
// Keep the graders from them there. Other builds stay replaceable by whoever builds next.
if (process.getuid?.() === 0) chmodSync(distFixtures, 0o700);

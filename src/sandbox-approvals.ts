import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { accessDomains, networkSources } from './network-rules.js';
import { networkDomain, networkSourceId } from './settings.js';
import { packageList } from './spawner.js';

const reason = z.string().trim().min(1).max(500);
export const installArgs = z.object({ packages: packageList, reason }).strict();
export const networkArgs = z.object({ sources: z.array(networkSourceId).max(20).optional(), domains: z.array(networkDomain).max(20).optional(), reason }).strict();

// Only arguments cross the link. Neither the scope nor any display fields come from the worker.
const request = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('install_packages'), args: installArgs }).strict(),
  z.object({ operation: z.literal('request_network'), args: networkArgs.refine(args => args.sources?.length || args.domains?.length) }).strict(),
]);
export type SandboxRequest = z.infer<typeof request>;
const limit = 16;
export const questions = z.object({ task: z.uuid(), requests: z.array(z.object({ id: z.uuid(), request }).strict()).max(limit) }).strict();
export const answers = z.array(z.object({ id: z.uuid(), outcome: z.enum(['approved', 'denied', 'expired', 'cancelled']) }).strict()).max(limit);
export type SandboxAnswer = z.infer<typeof answers>[number];
type Question = z.infer<typeof questions>['requests'][number];
type Outcome = SandboxAnswer['outcome'];

/** Keep untrusted text on one line, including in the plain-text approval view. */
const line = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
export function sandboxDetail(input: SandboxRequest, project: string, environment?: string, temporary = false) {
  const scope = environment === undefined ? { project } : { environment: line(environment), project: line(project) };
  const reason = environment === undefined ? input.args.reason : line(input.args.reason);
  const { operation } = input;
  if (input.operation === 'install_packages') return { operation, detail: { ...scope, packages: input.args.packages, reason } };
  const { sources = [], domains = [] } = input.args;
  const named = networkSources.filter(source => sources.includes(source.id)).map(source => source.name + ': ' + source.domains.join(', '));
  return { operation, detail: {
    ...scope, domains: accessDomains({ sources, domains }), ...(named.length ? { sources: named.join('\n') } : {}),
    access: 'Download only (GET and HEAD over HTTPS). These domains see the requested URLs.',
    kept: temporary ? 'Only for this task' : 'Kept for this project until removed in Settings', reason,
  } };
}

/** One inbox per received task. A question stays in every report until its answer arrives. */
export class SandboxApprovals {
  private readonly pending = new Map<string, { question: Question; finish(outcome: Outcome): void }>();
  constructor(readonly task: string, private readonly changed: () => void) {}
  get waiting(): boolean { return this.pending.size > 0; }
  report(): z.infer<typeof questions> {
    return { task: this.task, requests: [...this.pending.values()].map(entry => entry.question) };
  }
  ask(input: SandboxRequest, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.pending.size >= limit) throw new Error('Too many pending approvals');
    const id = randomUUID(), question = { id, request: request.parse(input) };
    return new Promise((resolve, reject) => {
      const finish = (outcome: Outcome) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener('abort', abort);
        this.changed();
        if (outcome === 'approved') resolve(); else reject(new Error('Approval ' + outcome));
      };
      const abort = () => finish('cancelled');
      this.pending.set(id, { question, finish });
      signal.addEventListener('abort', abort, { once: true });
      this.changed();
    });
  }
  answer({ id, outcome }: SandboxAnswer): void { this.pending.get(id)?.finish(outcome); }
  cancel(): void { for (const entry of this.pending.values()) entry.finish('cancelled'); }
}

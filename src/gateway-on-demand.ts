// The local stack creates the gateway's container without starting it. This starts it for the first sandbox that is
// allowed to download something; until then the sandboxes get what they mount from here.
import { chmod, chown, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { waitingForwarderScript, type GatewayControl, type GatewayState } from './gateway.js';
import { isHostname } from './network-rules.js';
import type { DockerRunner } from './spawner.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Whether any sandbox may download anything. */
function wanted({ policy, sandboxes }: GatewayState): boolean {
  return Object.values(sandboxes).some(project => policy.global.length || (Object.hasOwn(policy.projects, project) && policy.projects[project]!.length));
}

export class GatewayOnDemand implements GatewayControl {
  /** With no download allowed, a container that could be started is as good as a gateway that answers. */
  private exists = false;
  private failed?: { error: Error; until: number };
  private asked = new Map<string, number>();
  /**
   * `project` is this stack's Compose project, and `container` names a sandbox's container. The caller sends one state
   * after the other, so two sandboxes never start the gateway at the same time.
   */
  constructor(private control: GatewayControl, private directory: string, private project: string, private run: DockerRunner, private container: (id: string) => string, private limitMs = 10_000) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error('Invalid Compose project of the gateway');
  }

  async setState(state: GatewayState): Promise<void> {
    if (await this.answers(state)) return;
    if (!wanted(state)) {
      if (!this.exists) { await this.find(10_000); this.exists = true; }
      await this.prepare(state);
    } else await this.start(state);
  }

  async takeBlocked(id: string): Promise<string[]> {
    try { return await this.control.takeBlocked(id); }
    catch {
      // Without a gateway the sandbox's own forwarder refuses, and says so in the log of its container. Sandboxes can
      // write there too, but it only names hosts to ask the user for.
      const since = this.asked.get(id) ?? 0;
      this.asked.set(id, Date.now());
      const log = await this.run(['logs', '--since', String(since / 1000), '--tail', '200', this.container(id)], 5000);
      return log.stdout.split('\n').flatMap(line => /^quotient-refused (\S+)$/.exec(line)?.[1] ?? []).filter(isHostname);
    }
  }

  private async answers(state: GatewayState): Promise<boolean> {
    return await this.control.setState(state).then(() => { this.failed = undefined; return true; }, () => false);
  }

  /** By the labels Compose sets: a name could belong to another container. */
  private async find(timeout: number): Promise<string> {
    const labels = { project: this.project, service: 'gateway', oneoff: 'False' };
    const result = await this.run(['ps', '--all', '--quiet', '--no-trunc', ...Object.entries(labels).flatMap(([name, value]) => ['--filter', `label=com.docker.compose.${name}=${value}`])], timeout);
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`Docker did not list the gateway: ${result.stderr}`);
    const ids = result.stdout.split(/\s+/).filter(Boolean);
    if (ids.length !== 1 || !/^[a-f0-9]{64}$/.test(ids[0]!)) throw new Error(`Expected one gateway container in ${this.project}, found ${ids.length}`);
    return ids[0]!;
  }

  private async start(state: GatewayState): Promise<void> {
    // The regular resync must not pile up behind a gateway that does not start.
    if (this.failed && Date.now() < this.failed.until) throw this.failed.error;
    // The core waits 20 seconds for all of this.
    const deadline = Date.now() + this.limitMs, left = () => Math.max(1, deadline - Date.now());
    try {
      const started = await this.run(['start', await this.find(left())], left());
      if (started.exitCode !== 0 || started.timedOut) throw new Error(`Docker did not start the gateway: ${started.timedOut ? 'no answer in time' : started.stderr}`);
      while (!await this.answers(state)) {
        if (Date.now() > deadline) throw new Error('The gateway was started but does not answer');
        await delay(200);
      }
    } catch (error) {
      console.error(String(error));
      this.failed = { error: error as Error, until: Date.now() + 1.5 * this.limitMs };
      throw error;
    }
  }

  /** The folders a gateway would make, so that running sandboxes can use it from the moment it starts. */
  private async prepare({ sandboxes }: GatewayState): Promise<void> {
    const owner = await stat(this.directory);
    for (const name of await readdir(this.directory)) if (uuid.test(name) && !Object.hasOwn(sandboxes, name)) {
      await rm(join(this.directory, name), { recursive: true, force: true }); this.asked.delete(name);
    }
    for (const id of Object.keys(sandboxes)) {
      const folder = join(this.directory, id);
      await mkdir(folder, { recursive: true });
      // No CA yet: an empty file is none to Node, and the others get the public roots.
      const files = { 'ca.pem': '', 'bundle.pem': `${rootCertificates.join('\n')}\n`, 'forward.mjs': waitingForwarderScript };
      for (const [name, content] of Object.entries(files)) {
        // What a gateway left there before it stopped is good enough, and it may be starting right now.
        const fresh = await writeFile(join(folder, name), content, { flag: 'wx' }).then(() => true, error => { if (error.code !== 'EEXIST') throw error; return false; });
        if (fresh) { await chmod(join(folder, name), 0o644); await chown(join(folder, name), owner.uid, owner.gid); }
      }
      await chmod(folder, 0o755); await chown(folder, owner.uid, owner.gid);
    }
  }
}

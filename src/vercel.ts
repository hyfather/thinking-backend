import type { Config } from "./config.ts";

// The two things the hosted deployment asks of Vercel's REST API (the jobs nginx
// does on EC2): drop cached responses by tag after a write (src/edge_vercel.ts)
// and keep the firewall's IP rules equal to the active bans (src/bans_vercel.ts).
//
// The token never leaves this process: agents run with a filtered environment
// (src/engine/claude.ts) and have no tool that could read it.

export interface FirewallIp {
  id: string;
  ip: string;
  hostname: string;
  action: string;
  notes?: string;
}

export class VercelApi {
  private base: string;
  private token: string;
  private project: string;
  private team: string;

  constructor(cfg: Pick<Config, "vercelApiUrl" | "vercelToken" | "vercelProjectId" | "vercelTeamId">) {
    this.base = cfg.vercelApiUrl.replace(/\/+$/, "");
    this.token = cfg.vercelToken;
    this.project = cfg.vercelProjectId;
    this.team = cfg.vercelTeamId;
  }

  get configured(): boolean {
    return !!this.token && !!this.project;
  }

  private async call(method: string, path: string, query: Record<string, string>, body?: unknown, timeoutMs = 5_000): Promise<unknown> {
    const q = new URLSearchParams(query);
    if (this.team) q.set("teamId", this.team);
    const res = await fetch(`${this.base}${path}?${q}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Vercel ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  // Delete (not "invalidate": that would serve the stale copy once more) every
  // cached response carrying one of these tags. At most 16 tags per call.
  async deleteTags(tags: string[]): Promise<void> {
    for (let i = 0; i < tags.length; i += 16) {
      await this.call("POST", "/v1/edge-cache/dangerously-delete-by-tags", { projectIdOrName: this.project }, { tags: tags.slice(i, i + 16) });
    }
  }

  async firewallIps(): Promise<FirewallIp[]> {
    try {
      const cfg = (await this.call("GET", "/v1/security/firewall/config/active", { projectId: this.project })) as { ips?: FirewallIp[] } | null;
      return cfg?.ips ?? [];
    } catch (e) {
      if (/HTTP 404/.test((e as Error).message)) return []; // a project whose firewall was never configured
      throw e;
    }
  }

  async denyIp(ip: string, hostname: string, notes: string): Promise<void> {
    await this.call("PATCH", "/v1/security/firewall/config", { projectId: this.project }, { action: "ip.insert", value: { hostname, ip, notes, action: "deny" } });
  }

  async removeIpRule(id: string): Promise<void> {
    await this.call("PATCH", "/v1/security/firewall/config", { projectId: this.project }, { action: "ip.remove", id });
  }
}

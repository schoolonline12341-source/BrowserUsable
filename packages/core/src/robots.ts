interface RobotRule {
  allow: boolean;
  path: string;
}

export interface RobotsPolicy {
  rules: RobotRule[];
  sitemaps: string[];
  crawlDelayMs?: number;
  fetchedAt: number;
}

function robotPatternToRegex(pattern: string): RegExp {
  let regexStr = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      regexStr += '.*';
    } else if (ch === '$' && i === pattern.length - 1) {
      regexStr += '$';
    } else {
      regexStr += ch.replace(/[.+?^{}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(regexStr);
}

export function parseRobotsTxt(content: string, userAgent = 'browserusable'): RobotsPolicy {
  const lines = content.split(/\r?\n/);
  const sitemaps: string[] = [];

  interface Group {
    agents: string[];
    rules: RobotRule[];
    crawlDelayMs?: number;
  }

  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of lines) {
    const uncommented = rawLine.split('#')[0].trim();
    if (!uncommented) continue;
    const colon = uncommented.indexOf(':');
    if (colon === -1) continue;
    const field = uncommented.slice(0, colon).trim().toLowerCase();
    const value = uncommented.slice(colon + 1).trim();

    if (field === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }

    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }

    lastWasAgent = false;
    if (!current) continue;

    if (field === 'disallow' && value) {
      current.rules.push({ allow: false, path: value });
    } else if (field === 'allow' && value) {
      current.rules.push({ allow: true, path: value });
    } else if (field === 'crawl-delay') {
      const seconds = Number.parseFloat(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        current.crawlDelayMs = Math.min(seconds * 1000, 10_000);
      }
    }
  }

  const ua = userAgent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && ua.includes(a)));
  const wildcard = groups.filter((g) => g.agents.includes('*'));
  const active = specific.length > 0 ? specific : wildcard;

  const rules: RobotRule[] = [];
  let crawlDelayMs: number | undefined;
  for (const g of active) {
    rules.push(...g.rules);
    if (g.crawlDelayMs !== undefined) {
      crawlDelayMs = crawlDelayMs === undefined ? g.crawlDelayMs : Math.max(crawlDelayMs, g.crawlDelayMs);
    }
  }

  return {
    rules,
    sitemaps: [...new Set(sitemaps)],
    crawlDelayMs,
    fetchedAt: Date.now(),
  };
}

export function isAllowedByRobots(policy: RobotsPolicy, urlPathAndQuery: string): boolean {
  if (policy.rules.length === 0) return true;
  let bestMatch: { allow: boolean; length: number } | null = null;
  for (const rule of policy.rules) {
    const re = robotPatternToRegex(rule.path);
    if (re.test(urlPathAndQuery)) {
      const len = rule.path.length;
      if (!bestMatch || len > bestMatch.length || (len === bestMatch.length && rule.allow)) {
        bestMatch = { allow: rule.allow, length: len };
      }
    }
  }
  return bestMatch ? bestMatch.allow : true;
}

export class RobotsCache {
  private cache = new Map<string, RobotsPolicy>();
  private ttlMs = 30 * 60 * 1000;

  async getPolicy(
    origin: string,
    fetchText: (url: string) => Promise<string | null>,
    userAgent?: string
  ): Promise<RobotsPolicy> {
    const cached = this.cache.get(origin);
    if (cached && Date.now() - cached.fetchedAt < this.ttlMs) {
      return cached;
    }
    let policy: RobotsPolicy = { rules: [], sitemaps: [], fetchedAt: Date.now() };
    try {
      const txt = await fetchText(`${origin}/robots.txt`);
      if (txt) {
        policy = parseRobotsTxt(txt, userAgent);
      }
    } catch {
      // Missing or unreachable robots.txt defaults to allow
    }
    this.cache.set(origin, policy);
    return policy;
  }

  clear(): void {
    this.cache.clear();
  }
}

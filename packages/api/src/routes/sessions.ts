import type { Hono } from 'hono';
import { summarizeCookieJar, type BrowserUsableEngine } from '@browserusable/core';

export function registerSessionRoutes(app: Hono, engine: BrowserUsableEngine): void {
  const parseInteractBody = (
    body: Record<string, unknown>,
    overrideSessionId?: string
  ): Parameters<BrowserUsableEngine['interact']>[0] => ({
    url: typeof body.url === 'string' ? body.url : undefined,
    sessionId: overrideSessionId ?? (typeof body.sessionId === 'string' ? body.sessionId : undefined),
    backend:
      body.backend === 'auto' || body.backend === 'virtual-dom' || body.backend === 'cdp'
        ? body.backend
        : undefined,
    prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
    code: typeof body.code === 'string' ? body.code : undefined,
    actions: Array.isArray(body.actions) ? (body.actions as never) : undefined,
    timeout: typeof body.timeout === 'number' && Number.isFinite(body.timeout) ? body.timeout : undefined,
    includeScreenshot: body.includeScreenshot === true,
    profile: typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : undefined,
    allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : undefined,
    prohibitedDomains: Array.isArray(body.prohibitedDomains) ? body.prohibitedDomains.map(String) : undefined,
    secrets: body.secrets && typeof body.secrets === 'object' ? (body.secrets as never) : undefined,
    tabAction:
      body.tabAction === 'list' ||
      body.tabAction === 'new' ||
      body.tabAction === 'switch' ||
      body.tabAction === 'close'
        ? body.tabAction
        : undefined,
    tabId: typeof body.tabId === 'string' ? body.tabId : undefined,
    stateFormat:
      body.stateFormat === 'ax' || body.stateFormat === 'markdown' || body.stateFormat === 'both'
        ? body.stateFormat
        : undefined,
    cookieAction:
      body.cookieAction === 'summary' || body.cookieAction === 'import' || body.cookieAction === 'export'
        ? body.cookieAction
        : undefined,
    cookiesToImport: Array.isArray(body.cookiesToImport) ? (body.cookiesToImport as never) : undefined,
    includeCookieValues: body.includeCookieValues === true,
  });

  const interactStatus = (res: { success: boolean; error?: string }): 200 | 400 | 429 => {
    if (res.success) return 200;
    if (/limit exceeded/i.test(res.error ?? '')) return 429;
    return 400;
  };

  // Observability endpoint listing redacted summaries of live persistent CDP sessions
  app.get('/api/v1/sessions', (c) => {
    const sessions = engine.listActiveCdpSessions();
    return c.json({
      success: true,
      count: sessions.length,
      maxCdpSessions: engine.config.maxCdpSessions ?? 4,
      sessions,
    });
  });

  app.post('/api/v1/session', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.interact(parseInteractBody(body));
    return c.json(res, interactStatus(res));
  });

  app.post('/api/v1/session/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.interact(parseInteractBody(body, sessionId));
    return c.json(res, interactStatus(res));
  });

  app.get('/api/v1/session/:sessionId', (c) => {
    const state = engine.getInteractState(c.req.param('sessionId'));
    if (!state) return c.json({ success: false, error: 'Session not found' }, 404);
    const { cookies, tabs, ...safeState } = state;
    const safeTabs = tabs?.map(({ pendingFormValues: _pfv, ...t }) => t);
    return c.json({
      success: true,
      session: {
        ...safeState,
        ...(safeTabs ? { tabs: safeTabs } : {}),
        ...summarizeCookieJar(cookies),
      },
    });
  });

  app.delete('/api/v1/session/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const ok = await engine.stopInteractAsync(sessionId);
    return c.json({ success: ok, sessionId });
  });

  // ---------------- BROWSER PROFILES ----------------
  app.get('/api/v1/profiles', (c) =>
    c.json({
      success: true,
      profiles: engine.listProfiles().map(({ cookies, ...rest }) => ({
        ...rest,
        ...summarizeCookieJar(cookies),
      })),
    })
  );
  app.delete('/api/v1/profiles/:name', (c) => {
    const name = c.req.param('name');
    const ok = engine.deleteProfile(name);
    return c.json({ success: ok, name }, ok ? 200 : 404);
  });
}

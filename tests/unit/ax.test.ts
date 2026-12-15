import { describe, expect, it } from 'vitest';
import { buildIndexedState, diffIndexedStates } from '../../packages/core/src/index.js';

describe('indexed AX state unit tests', () => {
  const sampleHtml = `
    <html>
      <head><title>Portal</title></head>
      <body>
        <h1>Welcome</h1>
        <form action="/submit" method="POST">
          <label for="email">Work Email</label>
          <input id="email" name="email" type="email" required />
          <input id="pw" name="password" type="password" value="never-show-this" />
          <select name="role">
            <option>Engineer</option>
            <option>Researcher</option>
          </select>
          <button type="submit">Continue</button>
        </form>
        <a href="/hidden" style="display: none">Hidden link</a>
        <a href="/docs">Docs</a>
      </body>
    </html>
  `;

  it('indexes visible interactive elements, masks passwords, resolves labels, and skips hidden nodes', () => {
    const state = buildIndexedState(sampleHtml, 'https://example.com/login');
    expect(state.title).toBe('Portal');
    expect(state.forms.length).toBe(1);
    expect(state.text).toContain('Work Email');
    expect(state.text).toContain('options=[Engineer, Researcher]');
    expect(state.text).toContain('submits POST /submit');
    expect(state.text).not.toContain('never-show-this');
    expect(state.text).not.toContain('Hidden link');
    expect(state.elements.some((e) => e.text === 'Docs')).toBe(true);
  });

  it('uses per-tag sibling counts for fallback CSS selectors when id/name/href are absent', () => {
    const html = `
      <html><body>
        <input type="text" placeholder="first" />
        <button>First</button>
        <input type="text" placeholder="second" />
        <button>Second</button>
      </body></html>
    `;
    const state = buildIndexedState(html, 'https://example.com');
    const secondBtn = state.elements.find((e) => e.text === 'Second');
    expect(secondBtn?.selector).toBe('button:nth-of-type(2)');
  });

  it('computes accurate semantic diffs between states', () => {
    const before = buildIndexedState(sampleHtml, 'https://example.com/login');
    const after = buildIndexedState(
      '<html><head><title>Home</title></head><body><a href="/logout">Sign out</a></body></html>',
      'https://example.com/home'
    );
    const diff = diffIndexedStates(before, after);
    expect(diff.urlChanged).toBe(true);
    expect(diff.titleChanged).toBe(true);
    expect(diff.addedElements.some((e) => e.text === 'Sign out')).toBe(true);
    expect(diff.removedElements.length).toBeGreaterThanOrEqual(2);
    expect(diff.summary).toContain('URL -> https://example.com/home');
  });
});

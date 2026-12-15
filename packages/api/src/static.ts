import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function resolveWebDistDir(explicit?: string): string | null {
  if (explicit && fs.existsSync(path.join(explicit, 'index.html'))) return path.resolve(explicit);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(process.cwd(), 'packages/web/dist'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return null;
}

export function safeReadStatic(
  rootDir: string,
  reqPath: string
): { data: Buffer; contentType: string } | null {
  // Reject double-encoded traversal or null bytes
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('..') || decoded.includes('\\')) return null;

  const cleanRel = decoded.replace(/^\/+/, '');
  const rootReal = fs.realpathSync(rootDir);
  const target = path.resolve(rootReal, cleanRel || 'index.html');
  if (!target.startsWith(rootReal + path.sep) && target !== rootReal) return null;

  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const real = fs.realpathSync(target);
    if (!real.startsWith(rootReal + path.sep)) return null;
    const ext = path.extname(real).toLowerCase();
    return {
      data: fs.readFileSync(real),
      contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }
  return null;
}

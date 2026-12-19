import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildMockData } from './dataset';
import { loadScenarioFiles } from './fixtures';
import { createMockServer, type MockServerOptions } from './server';

/** Connect middleware serving /api from the mock server (vite --mode mock). */
export function createMockMiddleware(options: MockServerOptions = {}) {
  const server = createMockServer(buildMockData(loadScenarioFiles()), { delayMs: 150, ...options });
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url || !(req.url === '/api' || req.url.startsWith('/api/'))) return next();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      void server.handle({ method: req.method ?? 'GET', url: req.url!, body: text ? (JSON.parse(text) as unknown) : undefined }).then((out) => {
        res.statusCode = out.status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out.body));
      });
    });
  };
}

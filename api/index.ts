import type { Request, Response } from 'express';
import { createApp } from '../src/server/app.ts';

let cachedApp: ReturnType<typeof createApp> | null = null;
let initError: Error | null = null;

function getApp() {
  if (cachedApp) return cachedApp;
  if (initError) throw initError;
  try {
    cachedApp = createApp();
    return cachedApp;
  } catch (err) {
    initError = err instanceof Error ? err : new Error(String(err));
    throw initError;
  }
}

export default function handler(req: Request, res: Response) {
  try {
    const app = getApp();
    return app(req, res);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Server initialization failed.';
    return res.status(500).json({
      error: message,
      hint: 'Set SESSION_SECRET (>= 32 chars) and DEMO_MODE=true in Vercel Environment Variables to run the synthetic demo.',
    });
  }
}

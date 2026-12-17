import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './src/server/app.ts';
import { getAgentStartupHealth } from './src/server/stressAgent.ts';

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  const agentHealth = getAgentStartupHealth();
  if (!agentHealth.model_valid) {
    console.warn(`[Startup Agent Check] ${agentHealth.model_error}`);
  }
  const app = createApp();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Adaptive Merchant Credit server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();

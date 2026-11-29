import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

// Servir .well-known con Content-Type JSON explícito para verificación TWA / Android
app.use(
  '/.well-known',
  express.static(path.join(__dirname, '../public/.well-known'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('assetlinks.json')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    }
  })
);

// Archivos estáticos de la PWA
app.use(express.static(path.join(__dirname, '../public')));
app.use('/src', express.static(path.join(__dirname, '../src')));

// Healthcheck para Render y monitoreo
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'starvibe-live',
    mode: 'lives-only',
    timestamp: new Date().toISOString()
  });
});

// Fallback SPA
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

app.listen(PORT, () => {
  console.log(`StarVibe Live Server activo en puerto ${PORT}`);
});

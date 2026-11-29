<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <meta name="theme-color" content="#09090b" />
  <title>StarVibe • En Vivo</title>
  <link rel="manifest" href="./manifest.json" />
  <style>
    :root {
      --bg: #09090b;
      --card: #18181b;
      --border: #27272a;
      --accent: #f59e0b;
      --live: #ef4444;
      --text: #fafafa;
      --muted: #a1a1aa;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
    body { background: var(--bg); color: var(--text); min-height: 100dvh; display: flex; flex-direction: column; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 16px; border-bottom: 1px solid var(--border); background: #09090bee; position: sticky; top: 0; z-index: 10;
    }
    .brand { font-weight: 800; letter-spacing: 0.5px; color: var(--accent); font-size: 1.15rem; }
    .badge-mode { font-size: 0.72rem; padding: 4px 8px; border-radius: 999px; background: #27272a; color: var(--muted); }
    main { flex: 1; padding: 16px; display: flex; flex-direction: column; gap: 14px; }
    .panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px; }
    .hidden { display: none !important; }
    .btn {
      width: 100%; padding: 13px 16px; border: none; border-radius: 12px; font-weight: 700;
      font-size: 0.95rem; cursor: pointer; transition: opacity .15s;
    }
    .btn:active { opacity: 0.8; }
    .btn-primary { background: var(--live); color: #fff; }
    .btn-secondary { background: #27272a; color: var(--text); }
    .btn-accent { background: var(--accent); color: #09090b; }
    .video-box {
      position: relative; width: 100%; aspect-ratio: 9 / 14; max-height:


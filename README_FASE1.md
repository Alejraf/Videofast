# StarVibe - Paquete Fase 1 (Solo Lives)

Este paquete reconfigura la base de StarVibe (`sbs.cashplayapp.starvibe`) para enfocarse 100% en transmisiones en vivo con gestión limpia de estados, cámara, micrófono y reconexión.

## Estructura incluida
- `package.json`: Configuración de arranque en Render (`npm start` -> `node src/server.js`).
- `src/server.js`: Servidor Express con ruta `/health` y entrega explícita en JSON de `/.well-known/assetlinks.json`.
- `src/liveManager.js`: Máquina de estados (`IDLE`, `PREVIEW`, `LIVE_HOST`, `LIVE_VIEWER`, `RECONNECTING`, `ENDED`), cambio de cámara, control de micrófono, reconexión ante pérdida de red y liberación limpia de hardware.
- `public/index.html`: Interfaz limpia dedicada exclusivamente al flujo de *lives* para pruebas en 2 celulares.
- `public/manifest.json`: Manifiesto PWA actualizado para modo solo *lives*.
- `public/.well-known/assetlinks.json`: Verificación de dominio Android TWA ya configurada con tu huella SHA-256.

## Cómo subir desde tu celular a GitHub (`Alejraf/Videofast`)
1. Descomprime este archivo ZIP en tu celular (en **Archivos / Downloads**).
2. Entra a tu repositorio `github.com/Alejraf/Videofast` desde Chrome.
3. Sube o reemplaza los archivos manteniendo exactamente estas rutas:
   - `package.json`
   - `src/server.js`
   - `src/liveManager.js`
   - `public/index.html`
   - `public/manifest.json`
   - `public/.well-known/assetlinks.json`
4. Espera a que Render complete el despliegue automático y verifica:
   - `https://starvibe.cashplayapp.sbs/health`
   - `https://starvibe.cashplayapp.sbs/.well-known/assetlinks.json`

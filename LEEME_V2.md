# StarVibe v2.0 — guía rápida

## Qué cambió
- **Sin repositorios ni CDN externos:** el módulo de video se instala con `npm` y se sirve desde tu propio servidor en `/vendor/`. Se eliminaron Firebase, el P2P (WebRTC directo) y los STUN de Google.
- **Escala:** el video va por LiveKit (SFU). El servidor solo maneja salas, chat y regalos, con contadores agrupados 1 vez por segundo, lista de salas solo para el lobby, límites de mensajes y tope de espectadores por sala (`MAX_VIEWERS_PER_ROOM`, por defecto 5000).
- **Seguridad:** `server.js` ya no se publica (solo se sirve `public/`); identidad firmada con `SESSION_SECRET`; token de LiveKit solo con identidad válida; los espectadores no pueden publicar; se quitó el botón de monedas gratis (se reactiva con `ALLOW_TEST_COINS=true`).
- **Móvil:** si el anfitrión pierde la red, la sala espera 20 s antes de cerrarse y se reanuda sola; la pantalla no se apaga mientras transmites.

## Subir a GitHub (rama `v2` recomendada)
Reemplaza en la raíz: `package.json`, `server.js`, `roomStore.js`, `postgresRepository.js`, `schema.sql`.
Reemplaza en `public/`: `index.html`, `manifest.json`, iconos.
**assetlinks:** si en Render tienes `ANDROID_PACKAGE` y `ANDROID_SHA256`, el servidor genera `/.well-known/assetlinks.json` solo. Si no, pon tu archivo en `public/.well-known/assetlinks.json`.
Borra de la raíz el `index.html` y `sw.js` antiguos si existen.

## Variables en Render (Environment)
| Variable | Valor |
|---|---|
| DATABASE_URL | cadena de conexión de Postgres |
| LIVEKIT_URL | `wss://tu-proyecto.livekit.cloud` |
| LIVEKIT_API_KEY / LIVEKIT_API_SECRET | de tu proyecto LiveKit |
| SESSION_SECRET | texto largo aleatorio (obligatorio) |
| ALLOW_TEST_COINS | solo `true` para pruebas |

Las variables de Firebase y `MP_ACCESS_TOKEN` ya no las usa esta versión (puedes dejarlas).

Comprueba `https://tu-dominio/health`: debe decir `"sfuEnabled": true` y `"dbConnected": true`.

## Límites reales
- **Render gratis** se duerme tras ~15 min sin tráfico y tiene poca RAM: sirve para probar con pocos usuarios, no para miles. Para miles: plan de pago de Render y plan de pago de LiveKit (el plan gratuito tiene límite de participantes; revisa su página de precios).
- El servidor guarda las salas en memoria: **una sola instancia**. Para varias instancias haría falta Redis.
- Las usuarios existentes recibirán una identidad nueva (las monedas anteriores no se migran).
- No hay compra de monedas: el saldo inicial es 500 y no se puede recargar sin una pasarela de pago.

## Modo juego (pantalla)
Funciona con tu app Android (repo Starvibe-plus): la web llama a `StarVibeNative.startGameLive(roomId, wsUrl, token)` y la app captura la pantalla y la publica en LiveKit con la misma identidad del anfitrión. El estado vuelve por `StarVibeOnNativeGameLiveState`. Hay que instalar la APK nueva (versión 2.0.0).
Limitación: Android no entrega el audio interno del juego; se transmite pantalla + micrófono.
Modo cámara: funciona desde el navegador/TWA.

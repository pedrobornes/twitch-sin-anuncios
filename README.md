# Twitch Sin Anuncios

Extensión de Chrome (Manifest V3) que bloquea los anuncios que Twitch inserta en el directo.

Cuando la lista HLS trae un corte de anuncios, el reproductor recibe otra copia de la misma emisión sin esos cortes. Las copias se piden a la vez y se usa la primera limpia. Si no hay ninguna usable, se deja pasar la lista original para que el directo no se corte. Si el reproductor se queda pillado, la extensión intenta recuperarlo sola.

La carpeta que se carga en Chrome es [`twitch-sin-anuncios/`](twitch-sin-anuncios/).

## Instalación

1. Ejecuta `npm run package` o descomprime `twitch-sin-anuncios.zip`.
2. Abre `chrome://extensions` y activa el modo de desarrollador.
3. Pulsa **Cargar descomprimida** y elige la carpeta `twitch-sin-anuncios` (la que tiene `manifest.json`).
4. Entra en un canal en directo en [twitch.tv](https://www.twitch.tv).

El icono de la extensión abre el panel: interruptores de bloqueo y de **Recargar si se para**, estado, cortes bloqueados, recuperaciones automáticas, **Ver registro** y **Recargar reproductor**. Si cambias el bloqueo de anuncios, recarga la pestaña de Twitch.

## Si Twitch cambia los anuncios

Casi todo lo que suele romperse está en [`twitch-sin-anuncios/lib/config.js`](twitch-sin-anuncios/lib/config.js):

- `CLIENT_ID` y el hash de `PlaybackAccessToken`
- marcadores de anuncio en la lista HLS
- tipos de reproductor de respaldo y su orden
- timeouts, reintentos y umbrales de la recarga automática

Después:

```bash
npm test
npm run package
```

Vuelve a cargar la carpeta en `chrome://extensions`.

No uses esta extensión junto con otro bloqueador específico de Twitch. No carga scripts remotos.

## Licencia

MIT. Ver [LICENSE](LICENSE).

# Recetario

App web (PWA) para que la mamá de Pablo guarde las recetas de su libro tomando
fotos. Es HTML/CSS/JS sin build: `index.html`, `app.js`, `app.css`, `sw.js`.
Se publica con GitHub Pages desde `main`.

- Los datos viven en `datos/` en `main`: `datos/recetas.json` y
  `datos/fotos/<id>/<n>.jpg`. La app los escribe con la API de GitHub.
- **Si Pablo pide procesar, pasar a texto o leer las recetas pendientes, sigue
  [PROCESAR.md](PROCESAR.md).** Usa `scripts/recetario.py`; no edites
  `datos/recetas.json` a mano en una rama.
- La interfaz está en español y pensada para alguien no técnico: textos
  claros, botones grandes. Las recetas se quedan en su idioma original.
- Si cambias archivos de la app, sube el número de `CACHE` en `sw.js`.

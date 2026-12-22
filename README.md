# Recetario

A phone web app for Mom's recipe book. She photographs a recipe's pages, the
recipe is saved right away as **Pendiente**, and later Claude reads the photos
and writes out the title, ingredients (with amounts) and steps. After that she
can browse, search by name or ingredient, and edit her recipes. The interface
is in Spanish; recipes stay in their original language.

## How it works

- The app is plain HTML/JS served by **GitHub Pages** from this repo.
- Recipes are stored in this same repo: `datos/recetas.json` (all recipe text)
  and `datos/fotos/<id>/<n>.jpg` (the photos). The app reads and writes them
  through the GitHub API with a personal access token saved on her phone.
- New recipes are kept on the phone first (IndexedDB) and uploaded when
  there's a connection, so nothing is lost on bad Wi-Fi.
- Claude processes pending recipes with `scripts/recetario.py`, following
  [PROCESAR.md](PROCESAR.md). No API key: it runs in your own Claude session.

> The repo is public, so the recipes and photos in `datos/` are visible to
> anyone who finds the repo or the site. The token is never stored in the repo.

## One-time setup (Pablo)

1. **Turn on GitHub Pages**: repo *Settings → Pages → Build and deployment*,
   Source "Deploy from a branch", branch `main`, folder `/ (root)`. The app
   will be at `https://jostamht.github.io/Recetario/`.
2. **Create a token** for the app: GitHub *Settings → Developer settings →
   Personal access tokens → Fine-grained tokens → Generate new token*.
   - Repository access: *Only select repositories* → `recetario`.
   - Permissions: *Contents* → **Read and write**. Nothing else.
   - Expiration: pick a long one (up to a year) and set a reminder to renew.
3. **Set up her phone**: open the app, tap ⚙︎ (Ajustes). Repo and folder are
   already filled in (`jostamht/recetario`, `datos`); paste the token and tap
   *Guardar y probar*.
   - Easier: set it up on your own phone first, tap *Copiar enlace de
     configuración*, and send her that link. Opening it configures her phone.
     The link contains the token, so send it only to her.
4. **Add it to her home screen**: iPhone → Safari → Share → *Agregar a inicio*.
   Android → Chrome → ⋮ → *Agregar a la pantalla principal*.

## Processing pending recipes

Ask Claude (in a session with this repo): *"Procesa las recetas pendientes del
recetario."* It follows [PROCESAR.md](PROCESAR.md). You can also schedule that
as a nightly task.

## Development

No build step. Serve the folder locally, e.g. `python3 -m http.server`, and
open `http://localhost:8000`. When you change app files, bump `CACHE` in
`sw.js` so phones pick up the new version.

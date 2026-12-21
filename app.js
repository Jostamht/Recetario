'use strict';
/*
 * Recetario: la app de recetas de mamá.
 *
 * Las recetas y las fotos se guardan en la carpeta datos/ de este mismo
 * repositorio de GitHub (ver README.md). La app habla directamente con la API de GitHub usando un
 * token que Pablo configura una sola vez en el teléfono.
 *
 *   recetas.json            todas las recetas (texto)
 *   fotos/<id>/<n>.jpg      las fotos de cada receta
 *
 * Las recetas nuevas se guardan con estado "pendiente". El Claude de Pablo las
 * lee después (scripts/recetario.py) y las pasa a texto (estado "lista").
 */

// ---------------------------------------------------------------- utilidades

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ahora = () => new Date().toISOString();

function nuevoId() {
  const d = new Date();
  const fecha = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const azar = Math.random().toString(36).slice(2, 8);
  return `${fecha}-${azar}`;
}

function fechaBonita(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return iso.slice(0, 10);
  }
}

function aviso(texto, ms = 3500) {
  const el = $('#aviso');
  el.textContent = texto;
  el.hidden = false;
  clearTimeout(aviso.t);
  aviso.t = setTimeout(() => { el.hidden = true; }, ms);
}

/** Muestra un diálogo propio. Devuelve true si se elige el botón principal. */
function confirmar(texto, botonSi = 'Sí', botonNo = 'Cancelar') {
  return new Promise((resolve) => {
    const fondo = $('#dialogo');
    fondo.innerHTML = `
      <div class="dialogo" role="dialog" aria-modal="true">
        <p>${esc(texto)}</p>
        <div class="fila-botones">
          <button class="boton secundario" data-r="no">${esc(botonNo)}</button>
          <button class="boton peligro" data-r="si">${esc(botonSi)}</button>
        </div>
      </div>`;
    fondo.hidden = false;
    fondo.onclick = (e) => {
      const r = e.target.closest('[data-r]')?.dataset.r;
      if (!r && e.target !== fondo) return;
      fondo.hidden = true;
      fondo.innerHTML = '';
      resolve(r === 'si');
    };
  });
}

// ---------------------------------------------------------------- configuración

const CONFIG_KEY = 'recetario.config';
// Valores por defecto: las recetas viven en la carpeta datos/ de este mismo repositorio.
const REPO_POR_DEFECTO = 'jostamht/recetario';
const CARPETA_POR_DEFECTO = 'datos';

function getConfig() {
  try {
    const c = JSON.parse(localStorage.getItem(CONFIG_KEY));
    return c && c.repo && c.token ? c : null;
  } catch {
    return null;
  }
}

function setConfig(c) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(c));
}

function rutaDatos(p) {
  const pre = (getConfig()?.carpeta || '').replace(/^\/+|\/+$/g, '');
  return pre ? `${pre}/${p}` : p;
}

/** Enlace de configuración: #config=<base64 de JSON>. Se lee una vez y se borra. */
function leerEnlaceConfig() {
  const m = location.hash.match(/^#config=(.+)$/);
  if (!m) return false;
  try {
    const c = JSON.parse(b64ToUtf8(decodeURIComponent(m[1])));
    if (c.repo && c.token) {
      setConfig({ repo: c.repo, token: c.token, carpeta: c.carpeta || '' });
      localStorage.removeItem(CACHE_KEY);
      aviso('¡Listo! La app está configurada.');
    }
  } catch {
    aviso('El enlace de configuración no es válido.');
  }
  history.replaceState(null, '', location.pathname + '#/');
  return true;
}

function enlaceConfig(c) {
  const base = location.href.split('#')[0];
  return `${base}#config=${encodeURIComponent(utf8ToB64(JSON.stringify(c)))}`;
}

// ---------------------------------------------------------------- base64

function b64ToBytes(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const utf8ToB64 = (str) => bytesToB64(new TextEncoder().encode(str));
const b64ToUtf8 = (b64) => new TextDecoder().decode(b64ToBytes(b64));

// ---------------------------------------------------------------- API de GitHub

async function gh(method, path, body, config = getConfig()) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}`);
    err.status = res.status;
    try { err.detalle = await res.json(); } catch { /* sin cuerpo */ }
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const urlContenido = (p, config = getConfig()) =>
  `/repos/${config.repo}/contents/${p.split('/').map(encodeURIComponent).join('/')}`;

/** Lee un archivo del repositorio. Devuelve { bytes, sha } o null si no existe. */
async function leerArchivo(p) {
  try {
    const j = await gh('GET', urlContenido(p));
    let b64 = j.content;
    if (!b64 && j.sha) {
      // Archivos de más de 1 MB: la API no trae el contenido, hay que pedir el blob.
      b64 = (await gh('GET', `/repos/${getConfig().repo}/git/blobs/${j.sha}`)).content;
    }
    return { bytes: b64ToBytes(b64 || ''), sha: j.sha };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

function escribirArchivo(p, b64, mensaje, sha) {
  return gh('PUT', urlContenido(p), { message: mensaje, content: b64, ...(sha ? { sha } : {}) });
}

function mensajeError(e) {
  if (!navigator.onLine) return 'No hay conexión a internet.';
  if (e?.status === 401) return 'La clave de acceso no funciona. Pídele a Pablo que la revise en Ajustes.';
  if (e?.status === 403) return 'GitHub no dio permiso. Pídele a Pablo que revise los Ajustes.';
  if (e?.status === 404) return 'No se encontró el lugar donde se guardan las recetas. Revisa los Ajustes.';
  return 'Algo salió mal. Inténtalo otra vez en un momento.';
}

// ---------------------------------------------------------------- recetas

const ARCHIVO_RECETAS = 'recetas.json';
const CACHE_KEY = 'recetario.recetas';

const estado = {
  recetas: [],
  cargado: false,
  cargando: false,
  error: null,
  busqueda: '',
  filtro: 'todas',
  bandeja: [], // recetas nuevas que aún no se suben
  subiendo: false,
  nueva: null, // receta que se está creando (fotos en memoria)
};

function leerCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (c?.recetas) {
      estado.recetas = c.recetas;
      estado.cargado = true;
    }
  } catch { /* nada */ }
}

function guardarCache() {
  localStorage.setItem(CACHE_KEY, JSON.stringify({ recetas: estado.recetas }));
}

function parsearRecetas(archivo) {
  if (!archivo) return { version: 1, recetas: [] };
  const data = JSON.parse(new TextDecoder().decode(archivo.bytes) || '{}');
  data.version = data.version || 1;
  data.recetas = Array.isArray(data.recetas) ? data.recetas : [];
  return data;
}

async function cargarRecetas() {
  if (!getConfig() || estado.cargando) return;
  estado.cargando = true;
  try {
    const data = parsearRecetas(await leerArchivo(rutaDatos(ARCHIVO_RECETAS)));
    estado.recetas = data.recetas;
    estado.cargado = true;
    estado.error = null;
    guardarCache();
  } catch (e) {
    estado.error = mensajeError(e);
  } finally {
    estado.cargando = false;
    render();
  }
}

/**
 * Cambia recetas.json de forma segura: lo vuelve a leer, aplica el cambio y lo
 * guarda. Si alguien más (por ejemplo el Claude de Pablo) lo cambió al mismo
 * tiempo, lo intenta de nuevo.
 */
async function cambiarRecetas(cambio, mensaje) {
  for (let intento = 0; intento < 5; intento++) {
    const archivo = await leerArchivo(rutaDatos(ARCHIVO_RECETAS));
    const data = parsearRecetas(archivo);
    cambio(data.recetas);
    try {
      await escribirArchivo(rutaDatos(ARCHIVO_RECETAS), utf8ToB64(`${JSON.stringify(data, null, 2)}\n`), mensaje, archivo?.sha);
      estado.recetas = data.recetas;
      estado.cargado = true;
      guardarCache();
      return;
    } catch (e) {
      if (e.status === 409 || e.status === 422) {
        await sleep(600 * (intento + 1));
        continue;
      }
      throw e;
    }
  }
  throw new Error('No se pudo guardar después de varios intentos');
}

const buscarReceta = (id) => estado.recetas.find((r) => r.id === id);
const tituloDe = (r) => r.titulo?.trim() || 'Receta sin nombre';

function coincide(r, consulta) {
  const palabras = norm(consulta).split(/\s+/).filter(Boolean);
  if (!palabras.length) return true;
  const texto = norm([
    r.titulo,
    r.nota_mama,
    r.categoria,
    ...(r.ingredientes || []).map((i) => `${i.cantidad || ''} ${i.ingrediente || ''}`),
  ].join(' '));
  return palabras.every((p) => texto.includes(p));
}

// ---------------------------------------------------------------- bandeja de salida (IndexedDB)

function abrirDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('recetario', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('bandeja', { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function bandeja(modo, fn) {
  const db = await abrirDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('bandeja', modo);
    const req = fn(tx.objectStore('bandeja'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

const bandejaTodas = () => bandeja('readonly', (s) => s.getAll());
const bandejaGuardar = (item) => bandeja('readwrite', (s) => s.put(item));
const bandejaBorrar = (id) => bandeja('readwrite', (s) => s.delete(id));

async function refrescarBandeja() {
  try {
    estado.bandeja = (await bandejaTodas()) || [];
  } catch {
    estado.bandeja = [];
  }
}

/** Sube las recetas nuevas que estén esperando en el teléfono. */
async function subirBandeja() {
  if (estado.subiendo || !getConfig()) return;
  await refrescarBandeja();
  if (!estado.bandeja.length) return;
  estado.subiendo = true;
  render();
  let error = null;
  try {
    for (const item of estado.bandeja) {
      item.subidas = item.subidas || 0;
      for (let i = item.subidas; i < item.fotos.length; i++) {
        const ruta = rutaDatos(`fotos/${item.id}/${i + 1}.jpg`);
        try {
          await escribirArchivo(ruta, bytesToB64(new Uint8Array(item.fotos[i].datos)), `Foto ${i + 1} de la receta ${item.id}`);
        } catch (e) {
          // 422 = ya existe (se subió en un intento anterior).
          if (e.status !== 422) throw e;
        }
        item.subidas = i + 1;
        await bandejaGuardar(item);
      }
      const receta = {
        id: item.id,
        estado: 'pendiente',
        titulo: item.titulo || '',
        nota_mama: item.nota || '',
        porciones: '',
        tiempo: '',
        ingredientes: [],
        pasos: [],
        notas: '',
        fotos: item.fotos.map((_, i) => `fotos/${item.id}/${i + 1}.jpg`),
        creada: item.creada,
        actualizada: item.creada,
      };
      await cambiarRecetas((rs) => {
        if (!rs.some((r) => r.id === receta.id)) rs.unshift(receta);
      }, `Receta nueva pendiente: ${receta.titulo || receta.id}`);
      await bandejaBorrar(item.id);
    }
  } catch (e) {
    error = e;
  } finally {
    estado.subiendo = false;
    await refrescarBandeja();
    render();
  }
  if (error) aviso(`${mensajeError(error)} Las fotos están guardadas en el teléfono y se subirán después.`, 6000);
}

// ---------------------------------------------------------------- fotos

async function prepararFoto(archivo) {
  const MAX = 2200; // suficiente para leer la letra, sin que pese demasiado
  let img;
  try {
    img = await createImageBitmap(archivo, { imageOrientation: 'from-image' });
  } catch {
    img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = URL.createObjectURL(archivo);
    });
  }
  const w = img.width;
  const h = img.height;
  const escala = Math.min(1, MAX / Math.max(w, h));
  const lienzo = document.createElement('canvas');
  lienzo.width = Math.round(w * escala);
  lienzo.height = Math.round(h * escala);
  lienzo.getContext('2d').drawImage(img, 0, 0, lienzo.width, lienzo.height);
  return new Promise((resolve) => lienzo.toBlob(resolve, 'image/jpeg', 0.85));
}

const urlsFotos = new Map();

/** URL para mostrar una foto guardada en el repositorio (con caché en el teléfono). */
function urlFoto(ruta) {
  if (urlsFotos.has(ruta)) return urlsFotos.get(ruta);
  const promesa = (async () => {
    const completa = rutaDatos(ruta);
    const clave = `https://recetario.fotos/${getConfig().repo}/${completa}`;
    const cache = 'caches' in window ? await caches.open('recetario-fotos') : null;
    const guardada = cache && (await cache.match(clave));
    let blob;
    if (guardada) {
      blob = await guardada.blob();
    } else {
      const archivo = await leerArchivo(completa);
      if (!archivo) throw new Error('Foto no encontrada');
      blob = new Blob([archivo.bytes], { type: 'image/jpeg' });
      if (cache) await cache.put(clave, new Response(blob));
    }
    return URL.createObjectURL(blob);
  })();
  urlsFotos.set(ruta, promesa);
  promesa.catch(() => urlsFotos.delete(ruta));
  return promesa;
}

function cargarFotos() {
  for (const img of $$('img[data-foto]')) {
    const ruta = img.dataset.foto;
    img.removeAttribute('data-foto');
    urlFoto(ruta).then((url) => { img.src = url; img.classList.add('cargada'); }).catch(() => img.classList.add('rota'));
  }
}

// ---------------------------------------------------------------- pantallas

function ruta() {
  const h = location.hash.replace(/^#\/?/, '');
  const partes = h.split('/').filter(Boolean).map(decodeURIComponent);
  return partes;
}

function render() {
  const app = $('#app');
  const [p0, p1, p2] = ruta();
  let html;
  if (p0 === 'ajustes') html = pantallaAjustes();
  else if (!getConfig()) html = pantallaBienvenida();
  else if (p0 === 'nueva') html = pantallaNueva();
  else if (p0 === 'receta' && p2 === 'editar') html = pantallaEditar(p1);
  else if (p0 === 'receta') html = pantallaReceta(p1);
  else html = pantallaLista();
  app.innerHTML = html;
  cargarFotos();
  if (p0 === 'nueva' || p0 === 'receta') window.scrollTo(0, window.scrollY);
}

function pantallaBienvenida() {
  return `
    <section class="vacio">
      <div class="dibujo" aria-hidden="true">📖</div>
      <h1>¡Bienvenida a tu recetario!</h1>
      <p>Antes de empezar hay que conectar la app con el lugar donde se guardan las recetas.
         Pídele a Pablo que te mande el enlace de configuración, o que lo haga en <a href="#/ajustes">Ajustes</a>.</p>
    </section>`;
}

function tarjetaReceta(r) {
  const pendiente = r.estado !== 'lista';
  const foto = r.fotos?.[0];
  const n = (r.ingredientes || []).length;
  return `
    <a class="tarjeta" href="#/receta/${encodeURIComponent(r.id)}">
      <div class="miniatura">${foto ? `<img data-foto="${esc(foto)}" alt="">` : '<span aria-hidden="true">🍲</span>'}</div>
      <div class="tarjeta-texto">
        <strong>${esc(tituloDe(r))}</strong>
        <span class="detalle">${pendiente ? '<span class="etiqueta pendiente">Pendiente</span>' : `${n} ingrediente${n === 1 ? '' : 's'}`}</span>
      </div>
    </a>`;
}

function tarjetaBandeja(item) {
  return `
    <div class="tarjeta en-espera">
      <div class="miniatura"><span aria-hidden="true">⏳</span></div>
      <div class="tarjeta-texto">
        <strong>${esc(item.titulo || 'Receta sin nombre')}</strong>
        <span class="detalle">${estado.subiendo ? 'Subiendo fotos…' : 'Guardada en el teléfono. Se subirá cuando haya internet.'}</span>
      </div>
    </div>`;
}

function pantallaLista() {
  const consulta = estado.busqueda;
  const todas = estado.recetas.filter((r) => coincide(r, consulta));
  const pendientes = todas.filter((r) => r.estado !== 'lista');
  const listas = todas.filter((r) => r.estado === 'lista').sort((a, b) => tituloDe(a).localeCompare(tituloDe(b), 'es'));
  const filtro = estado.filtro;
  const mostrarPendientes = filtro !== 'listas';
  const mostrarListas = filtro !== 'pendientes';

  let cuerpo = '';
  if (!estado.cargado && estado.cargando) {
    cuerpo = '<p class="cargando">Cargando recetas…</p>';
  } else if (!estado.recetas.length && !estado.bandeja.length) {
    cuerpo = `
      <section class="vacio">
        <div class="dibujo" aria-hidden="true">📸</div>
        <h2>Todavía no hay recetas</h2>
        <p>Toca <b>Nueva receta</b> y tómale una foto a una página de tu libro.</p>
      </section>`;
  } else {
    if (estado.bandeja.length && !consulta) {
      cuerpo += `<h2 class="seccion">Subiendo</h2><div class="lista">${estado.bandeja.map(tarjetaBandeja).join('')}</div>`;
    }
    if (mostrarPendientes && pendientes.length) {
      cuerpo += `<h2 class="seccion">Por pasar a texto <span class="cuenta">${pendientes.length}</span></h2>
        <div class="lista">${pendientes.map(tarjetaReceta).join('')}</div>`;
    }
    if (mostrarListas && listas.length) {
      cuerpo += `<h2 class="seccion">Mis recetas <span class="cuenta">${listas.length}</span></h2>
        <div class="lista">${listas.map(tarjetaReceta).join('')}</div>`;
    }
    if (consulta && !todas.length) {
      cuerpo += `<p class="sin-resultados">No encontré recetas con “${esc(consulta)}”.</p>`;
    }
  }

  const chip = (v, t) => `<button class="chip ${filtro === v ? 'activo' : ''}" data-accion="filtro" data-valor="${v}">${t}</button>`;
  return `
    <a class="boton principal grande" href="#/nueva"><span aria-hidden="true">📷</span> Nueva receta</a>
    <div class="buscador">
      <input id="buscar" type="search" placeholder="Buscar por nombre o ingrediente" value="${esc(consulta)}" autocomplete="off" enterkeyhint="search">
    </div>
    <div class="chips">${chip('todas', 'Todas')}${chip('listas', 'Listas')}${chip('pendientes', 'Pendientes')}</div>
    ${estado.error ? `<p class="error">${esc(estado.error)} <button class="enlace" data-accion="recargar">Reintentar</button></p>` : ''}
    ${cuerpo}`;
}

function pantallaNueva() {
  if (!estado.nueva) estado.nueva = { fotos: [], titulo: '', nota: '' };
  const n = estado.nueva;
  const miniaturas = n.fotos.map((f, i) => `
    <figure class="foto-nueva">
      <img src="${f.url}" alt="Foto ${i + 1}">
      <figcaption>Página ${i + 1}</figcaption>
      <button class="quitar" data-accion="quitar-foto" data-i="${i}" aria-label="Quitar foto ${i + 1}">✕</button>
    </figure>`).join('');
  return `
    <a class="volver" href="#/">‹ Volver</a>
    <h1>Nueva receta</h1>
    <p class="ayuda">Tómale una foto a cada página de la receta. Si la receta sigue en otra página, toma otra foto.</p>
    <div class="fotos-nuevas">${miniaturas}</div>
    <div class="fila-botones">
      <label class="boton principal">
        <span aria-hidden="true">📷</span> ${n.fotos.length ? 'Otra foto' : 'Tomar foto'}
        <input type="file" accept="image/*" capture="environment" data-accion="agregar-fotos" hidden>
      </label>
      <label class="boton secundario">
        <span aria-hidden="true">🖼️</span> Galería
        <input type="file" accept="image/*" multiple data-accion="agregar-fotos" hidden>
      </label>
    </div>
    <label class="campo">Nombre de la receta <span class="opcional">(si quieres)</span>
      <input id="nueva-titulo" type="text" value="${esc(n.titulo)}" placeholder="Ej. Pastel de elote">
    </label>
    <label class="campo">Nota para Pablo <span class="opcional">(si quieres)</span>
      <textarea id="nueva-nota" rows="2" placeholder="Ej. La foto 2 es la parte de abajo">${esc(n.nota)}</textarea>
    </label>
    <button class="boton principal grande" data-accion="guardar-nueva" ${n.fotos.length ? '' : 'disabled'}>Guardar receta</button>
    <p class="ayuda centrada">Se guardará como <b>Pendiente</b> hasta que se pase a texto.</p>`;
}

function listaIngredientes(r) {
  const items = r.ingredientes || [];
  if (!items.length) return '';
  let html = '';
  let grupo = null;
  let abierta = false;
  for (const i of items) {
    if ((i.grupo || '') !== (grupo || '')) {
      if (abierta) html += '</ul>';
      grupo = i.grupo || '';
      if (grupo) html += `<h3 class="grupo">${esc(grupo)}</h3>`;
      html += '<ul class="ingredientes">';
      abierta = true;
    } else if (!abierta) {
      html += '<ul class="ingredientes">';
      abierta = true;
    }
    html += `<li>${i.cantidad ? `<span class="cantidad">${esc(i.cantidad)}</span> ` : ''}${esc(i.ingrediente)}</li>`;
  }
  return `${html}</ul>`;
}

function pantallaReceta(id) {
  const r = buscarReceta(id);
  if (!r) {
    return estado.cargando
      ? '<p class="cargando">Cargando…</p>'
      : '<a class="volver" href="#/">‹ Volver</a><p>No encontré esa receta.</p>';
  }
  const pendiente = r.estado !== 'lista';
  const datos = [r.porciones && `🍽️ ${esc(r.porciones)}`, r.tiempo && `⏱️ ${esc(r.tiempo)}`].filter(Boolean);
  const fotos = (r.fotos || []).map((f, i) => `
    <button class="foto-receta" data-accion="ver-foto" data-foto-ruta="${esc(f)}" aria-label="Ver página ${i + 1}">
      <img data-foto="${esc(f)}" alt="Página ${i + 1} de la receta">
    </button>`).join('');
  return `
    <a class="volver" href="#/">‹ Volver</a>
    <article class="receta">
      <h1>${esc(tituloDe(r))}</h1>
      ${pendiente ? `<p class="aviso-pendiente"><span class="etiqueta pendiente">Pendiente</span> Pablo la pasará a texto pronto. Mientras, aquí están tus fotos.</p>` : ''}
      ${datos.length ? `<p class="datos">${datos.join(' &nbsp;·&nbsp; ')}</p>` : ''}
      ${r.ingredientes?.length ? `<h2>Ingredientes</h2>${listaIngredientes(r)}` : ''}
      ${r.pasos?.length ? `<h2>Preparación</h2><ol class="pasos">${r.pasos.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>` : ''}
      ${r.notas ? `<h2>Notas</h2><p class="notas">${esc(r.notas)}</p>` : ''}
      ${fotos ? `<h2>${pendiente ? 'Fotos' : 'Fotos originales'}</h2><div class="fotos-receta">${fotos}</div>` : ''}
    </article>
    <div class="fila-botones">
      <a class="boton secundario" href="#/receta/${encodeURIComponent(r.id)}/editar">✏️ Editar</a>
    </div>`;
}

function filaIngrediente(i = {}) {
  return `
    <div class="fila-ingrediente">
      <input class="ing-cantidad" type="text" value="${esc(i.cantidad)}" placeholder="Cantidad" aria-label="Cantidad">
      <input class="ing-nombre" type="text" value="${esc(i.ingrediente)}" placeholder="Ingrediente" aria-label="Ingrediente">
      <input class="ing-grupo" type="hidden" value="${esc(i.grupo)}">
      <button class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">✕</button>
    </div>`;
}

function filaPaso(p = '') {
  return `
    <div class="fila-paso">
      <textarea class="paso" rows="3" placeholder="Describe el paso" aria-label="Paso">${esc(p)}</textarea>
      <button class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">✕</button>
    </div>`;
}

function pantallaEditar(id) {
  const r = buscarReceta(id);
  if (!r) return '<a class="volver" href="#/">‹ Volver</a><p>No encontré esa receta.</p>';
  const ingredientes = (r.ingredientes?.length ? r.ingredientes : [{}]).map(filaIngrediente).join('');
  const pasos = (r.pasos?.length ? r.pasos : ['']).map(filaPaso).join('');
  return `
    <a class="volver" href="#/receta/${encodeURIComponent(r.id)}">‹ Cancelar</a>
    <h1>Editar receta</h1>
    <form id="editar" data-id="${esc(r.id)}">
      <label class="campo">Nombre <input id="ed-titulo" type="text" value="${esc(r.titulo)}"></label>
      <div class="dos-columnas">
        <label class="campo">Porciones <input id="ed-porciones" type="text" value="${esc(r.porciones)}"></label>
        <label class="campo">Tiempo <input id="ed-tiempo" type="text" value="${esc(r.tiempo)}"></label>
      </div>
      <h2>Ingredientes</h2>
      <div id="ed-ingredientes">${ingredientes}</div>
      <button type="button" class="boton secundario chico" data-accion="agregar-ingrediente">+ Ingrediente</button>
      <h2>Preparación</h2>
      <div id="ed-pasos">${pasos}</div>
      <button type="button" class="boton secundario chico" data-accion="agregar-paso">+ Paso</button>
      <label class="campo">Notas <textarea id="ed-notas" rows="3">${esc(r.notas)}</textarea></label>
      <label class="casilla"><input id="ed-lista" type="checkbox" ${r.estado === 'lista' ? 'checked' : ''}> Ya está pasada a texto</label>
      <button type="submit" class="boton principal grande">Guardar cambios</button>
    </form>
    <button class="boton peligro-suave" data-accion="borrar" data-id="${esc(r.id)}">Borrar receta</button>`;
}

function pantallaAjustes() {
  const c = getConfig() || { repo: REPO_POR_DEFECTO, token: '', carpeta: CARPETA_POR_DEFECTO };
  return `
    <a class="volver" href="#/">‹ Volver</a>
    <h1>Ajustes</h1>
    <p class="ayuda">Esta parte la configura Pablo una sola vez. Las recetas se guardan en GitHub.</p>
    <form id="ajustes">
      <label class="campo">Repositorio de las recetas
        <input id="aj-repo" type="text" value="${esc(c.repo)}" placeholder="usuario/recetario" autocapitalize="off" autocorrect="off" spellcheck="false">
      </label>
      <label class="campo">Carpeta dentro del repositorio <span class="opcional">(vacío = la raíz)</span>
        <input id="aj-carpeta" type="text" value="${esc(c.carpeta)}" placeholder="" autocapitalize="off" autocorrect="off" spellcheck="false">
      </label>
      <label class="campo">Clave de acceso (token de GitHub)
        <input id="aj-token" type="password" value="${esc(c.token)}" placeholder="github_pat_…" autocapitalize="off" autocorrect="off" spellcheck="false">
      </label>
      <button type="submit" class="boton principal grande">Guardar y probar</button>
    </form>
    ${getConfig() ? `
      <button class="boton secundario" data-accion="copiar-enlace">Copiar enlace de configuración</button>
      <p class="ayuda">Abre ese enlace en otro teléfono para configurarlo igual. Contiene la clave: mándalo solo a quien debe tenerla.</p>` : ''}
    <h2>Agregar a la pantalla de inicio</h2>
    <p class="ayuda"><b>iPhone:</b> en Safari, toca el botón Compartir y luego “Agregar a inicio”.<br>
       <b>Android:</b> en Chrome, toca el menú ⋮ y luego “Agregar a la pantalla principal”.</p>`;
}

// ---------------------------------------------------------------- acciones

async function agregarFotos(input) {
  const archivos = [...(input.files || [])];
  input.value = '';
  if (!archivos.length) return;
  aviso('Preparando foto…', 1500);
  for (const archivo of archivos) {
    try {
      const blob = await prepararFoto(archivo);
      estado.nueva.fotos.push({ blob, url: URL.createObjectURL(blob) });
    } catch {
      aviso('No pude abrir esa foto. Prueba con otra.');
    }
  }
  render();
}

async function guardarNueva() {
  const n = estado.nueva;
  if (!n?.fotos.length) return;
  n.titulo = $('#nueva-titulo')?.value.trim() || '';
  n.nota = $('#nueva-nota')?.value.trim() || '';
  const boton = $('[data-accion="guardar-nueva"]');
  if (boton) { boton.disabled = true; boton.textContent = 'Guardando…'; }
  const item = {
    id: nuevoId(),
    titulo: n.titulo,
    nota: n.nota,
    creada: ahora(),
    subidas: 0,
    fotos: await Promise.all(n.fotos.map(async (f) => ({ datos: await f.blob.arrayBuffer() }))),
  };
  try {
    await bandejaGuardar(item);
  } catch {
    aviso('No pude guardar las fotos en el teléfono. Inténtalo otra vez.');
    if (boton) { boton.disabled = false; boton.textContent = 'Guardar receta'; }
    return;
  }
  n.fotos.forEach((f) => URL.revokeObjectURL(f.url));
  estado.nueva = null;
  location.hash = '#/';
  aviso('¡Receta guardada! Quedó como Pendiente.');
  await subirBandeja();
}

function leerFormularioEdicion() {
  const ingredientes = $$('#ed-ingredientes .fila-ingrediente').map((fila) => {
    const i = { cantidad: $('.ing-cantidad', fila).value.trim(), ingrediente: $('.ing-nombre', fila).value.trim() };
    const grupo = $('.ing-grupo', fila).value.trim();
    if (grupo) i.grupo = grupo;
    return i;
  }).filter((i) => i.cantidad || i.ingrediente);
  const pasos = $$('#ed-pasos .paso').map((t) => t.value.trim()).filter(Boolean);
  return {
    titulo: $('#ed-titulo').value.trim(),
    porciones: $('#ed-porciones').value.trim(),
    tiempo: $('#ed-tiempo').value.trim(),
    ingredientes,
    pasos,
    notas: $('#ed-notas').value.trim(),
    estado: $('#ed-lista').checked ? 'lista' : 'pendiente',
  };
}

async function guardarEdicion(form) {
  const id = form.dataset.id;
  const cambios = leerFormularioEdicion();
  const boton = $('button[type="submit"]', form);
  boton.disabled = true;
  boton.textContent = 'Guardando…';
  try {
    await cambiarRecetas((rs) => {
      const r = rs.find((x) => x.id === id);
      if (r) Object.assign(r, cambios, { actualizada: ahora() });
    }, `Editar receta: ${cambios.titulo || id}`);
    aviso('Cambios guardados.');
    location.hash = `#/receta/${encodeURIComponent(id)}`;
  } catch (e) {
    aviso(mensajeError(e));
    boton.disabled = false;
    boton.textContent = 'Guardar cambios';
  }
}

async function borrarReceta(id) {
  const r = buscarReceta(id);
  if (!r) return;
  if (!(await confirmar(`¿Borrar “${tituloDe(r)}”? No se puede deshacer desde la app.`, 'Borrar'))) return;
  try {
    // Las fotos se quedan en el repositorio, por si acaso.
    await cambiarRecetas((rs) => {
      const i = rs.findIndex((x) => x.id === id);
      if (i >= 0) rs.splice(i, 1);
    }, `Borrar receta: ${tituloDe(r)}`);
    aviso('Receta borrada.');
    location.hash = '#/';
  } catch (e) {
    aviso(mensajeError(e));
  }
}

async function guardarAjustes(form) {
  const c = {
    repo: $('#aj-repo', form).value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, ''),
    carpeta: $('#aj-carpeta', form).value.trim(),
    token: $('#aj-token', form).value.trim(),
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo) || !c.token) {
    aviso('Escribe el repositorio como usuario/nombre y la clave de acceso.');
    return;
  }
  const boton = $('button[type="submit"]', form);
  boton.disabled = true;
  boton.textContent = 'Probando…';
  try {
    const repo = await gh('GET', `/repos/${c.repo}`, null, c);
    if (repo.permissions && !repo.permissions.push) throw Object.assign(new Error('sin permiso'), { status: 403 });
    const anterior = getConfig();
    setConfig(c);
    if (!anterior || anterior.repo !== c.repo || anterior.carpeta !== c.carpeta) {
      estado.recetas = [];
      estado.cargado = false;
      localStorage.removeItem(CACHE_KEY);
    }
    aviso('¡Conectado! Todo listo.');
    location.hash = '#/';
    await cargarRecetas();
    subirBandeja();
  } catch (e) {
    aviso(mensajeError(e), 6000);
    boton.disabled = false;
    boton.textContent = 'Guardar y probar';
  }
}

async function copiarEnlace() {
  const enlace = enlaceConfig(getConfig());
  try {
    if (navigator.share) await navigator.share({ title: 'Recetario', url: enlace });
    else {
      await navigator.clipboard.writeText(enlace);
      aviso('Enlace copiado.');
    }
  } catch { /* cancelado */ }
}

function verFoto(rutaFoto) {
  urlFoto(rutaFoto).then((url) => {
    const fondo = $('#dialogo');
    fondo.innerHTML = `<div class="visor"><img src="${url}" alt="Foto de la receta"><button class="boton secundario" data-r="cerrar">Cerrar</button></div>`;
    fondo.hidden = false;
    fondo.onclick = () => { fondo.hidden = true; fondo.innerHTML = ''; };
  });
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-accion]');
  if (!el || el.tagName === 'INPUT') return;
  const accion = el.dataset.accion;
  if (accion === 'filtro') { estado.filtro = el.dataset.valor; render(); }
  else if (accion === 'recargar') cargarRecetas();
  else if (accion === 'quitar-foto') {
    const [f] = estado.nueva.fotos.splice(Number(el.dataset.i), 1);
    if (f) URL.revokeObjectURL(f.url);
    estado.nueva.titulo = $('#nueva-titulo')?.value || '';
    estado.nueva.nota = $('#nueva-nota')?.value || '';
    render();
  } else if (accion === 'guardar-nueva') guardarNueva();
  else if (accion === 'agregar-ingrediente') $('#ed-ingredientes').insertAdjacentHTML('beforeend', filaIngrediente());
  else if (accion === 'agregar-paso') $('#ed-pasos').insertAdjacentHTML('beforeend', filaPaso());
  else if (accion === 'quitar-fila') el.parentElement.remove();
  else if (accion === 'borrar') borrarReceta(el.dataset.id);
  else if (accion === 'copiar-enlace') copiarEnlace();
  else if (accion === 'ver-foto') verFoto(el.dataset.fotoRuta);
});

document.addEventListener('change', (e) => {
  if (e.target.dataset.accion === 'agregar-fotos') {
    if (estado.nueva) {
      estado.nueva.titulo = $('#nueva-titulo')?.value || '';
      estado.nueva.nota = $('#nueva-nota')?.value || '';
    }
    agregarFotos(e.target);
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'buscar') {
    estado.busqueda = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const nuevo = $('#buscar');
    nuevo.focus();
    nuevo.setSelectionRange(pos, pos);
  }
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'editar') guardarEdicion(e.target);
  else if (e.target.id === 'ajustes') guardarAjustes(e.target);
});

window.addEventListener('hashchange', () => {
  if (leerEnlaceConfig()) { cargarRecetas(); return; }
  render();
  window.scrollTo(0, 0);
});

window.addEventListener('online', () => { subirBandeja(); cargarRecetas(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && getConfig()) {
    cargarRecetas();
    subirBandeja();
  }
});

// ---------------------------------------------------------------- inicio

(async function iniciar() {
  leerEnlaceConfig();
  leerCache();
  await refrescarBandeja();
  render();
  if (getConfig()) {
    cargarRecetas();
    subirBandeja();
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

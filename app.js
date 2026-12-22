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

// ---------------------------------------------------------------- clasificación

// Capítulos del recetario (tipo de platillo), en el orden del índice.
// Deben coincidir con CATEGORIAS en scripts/recetario.py.
const CATEGORIAS = [
  'Desayunos', 'Entradas y botanas', 'Sopas y caldos', 'Ensaladas', 'Platos fuertes',
  'Pastas y arroces', 'Guarniciones', 'Salsas y aderezos', 'Panes y masas', 'Postres',
  'Galletas y dulces', 'Bebidas', 'Conservas', 'Otros',
];

const TIEMPOS = [
  { id: 'rapida', nombre: 'Media hora o menos', ok: (m) => m <= 30 },
  { id: 'media', nombre: 'Hasta una hora', ok: (m) => m > 30 && m <= 60 },
  { id: 'larga', nombre: 'Más de una hora', ok: (m) => m > 60 },
];

const DIFICULTADES = ['fácil', 'media', 'difícil'];

// Campos que Claude puede adivinar cuando el libro no los dice.
const CAMPOS_CLASIFICACION = ['categoria', 'tiempo_minutos', 'porciones', 'dificultad', 'ingredientes_clave', 'etiquetas'];

const mayuscula = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const adivinado = (r, campo) => (r.adivinado || []).includes(campo);

function textoMinutos(m) {
  m = Number(m);
  if (!m) return '';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const resto = m % 60;
  return resto ? `${h} h ${resto} min` : `${h} h`;
}

function conteo(valores) {
  const m = new Map();
  for (const v of valores) if (v) m.set(v, (m.get(v) || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'es'));
}

const estado = {
  recetas: [],
  cargado: false,
  cargando: false,
  error: null,
  busqueda: '',
  filtros: {
    categoria: '',
    tiempo: '',
    ingrediente: '',
    dificultad: '',
    etiqueta: '',
    soloPendientes: false,
  },
  verFiltros: false, // en el teléfono los filtros se despliegan al tocar "Filtrar"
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

const textoIngredientes = (r) => norm([
  ...(r.ingredientes_clave || []),
  ...(r.ingredientes || []).map((i) => i.ingrediente || ''),
].join(' | '));

function textoBusqueda(r) {
  return norm([
    r.titulo, r.nota_mama, r.categoria, r.notas,
    ...(r.etiquetas || []),
    ...(r.ingredientes_clave || []),
    ...(r.ingredientes || []).map((i) => `${i.cantidad || ''} ${i.ingrediente || ''}`),
  ].join(' '));
}

function coincide(r) {
  const palabras = norm(estado.busqueda).split(/\s+/).filter(Boolean);
  if (palabras.length) {
    const texto = textoBusqueda(r);
    if (!palabras.every((p) => texto.includes(p))) return false;
  }
  const f = estado.filtros;
  if (f.soloPendientes && r.estado === 'lista') return false;
  if (f.categoria && r.categoria !== f.categoria) return false;
  if (f.tiempo) {
    const t = TIEMPOS.find((x) => x.id === f.tiempo);
    if (!r.tiempo_minutos || !t.ok(Number(r.tiempo_minutos))) return false;
  }
  if (f.dificultad && r.dificultad !== f.dificultad) return false;
  if (f.ingrediente && !textoIngredientes(r).includes(norm(f.ingrediente))) return false;
  if (f.etiqueta && !(r.etiquetas || []).includes(f.etiqueta)) return false;
  return true;
}

function cuentaFiltros() {
  const f = estado.filtros;
  return ['categoria', 'tiempo', 'ingrediente', 'dificultad', 'etiqueta'].filter((k) => f[k]).length + (f.soloPendientes ? 1 : 0);
}

function limpiarFiltros() {
  Object.assign(estado.filtros, { categoria: '', tiempo: '', ingrediente: '', dificultad: '', etiqueta: '', soloPendientes: false });
}

const porTitulo = (a, b) => tituloDe(a).localeCompare(tituloDe(b), 'es');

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
  return h.split('/').filter(Boolean).map(decodeURIComponent);
}

function render() {
  const app = $('#app');
  const [p0, p1, p2] = ruta();
  let html;
  let pantalla;
  if (p0 === 'ajustes') { html = pantallaAjustes(); pantalla = 'ajustes'; }
  else if (!getConfig()) { html = pantallaBienvenida(); pantalla = 'bienvenida'; }
  else if (p0 === 'nueva') { html = pantallaNueva(); pantalla = 'nueva'; }
  else if (p0 === 'receta' && p2 === 'editar') { html = pantallaEditar(p1); pantalla = 'editar'; }
  else if (p0 === 'receta') { html = pantallaReceta(p1); pantalla = 'receta'; }
  else if (p0 === 'capitulo') { html = pantallaCapitulo(p1); pantalla = 'capitulo'; }
  else { html = pantallaLista(); pantalla = 'lista'; }
  document.body.dataset.pantalla = pantalla;
  const botonInstalar = $('#boton-instalar');
  if (botonInstalar) botonInstalar.hidden = !puedeInstalar() || (pantalla === 'lista' && !localStorage.getItem(BANNER_KEY));
  app.innerHTML = html;
  cargarFotos();
  // Mientras ve una receta, que la pantalla no se apague.
  mantenerPantalla(pantalla === 'receta');
}

function pantallaBienvenida() {
  return `
    <section class="hoja bienvenida">
      <h1>Recetario</h1>
      <p>Antes de empezar hay que conectar la app con el lugar donde se guardan las recetas.
         Pídele a Pablo que te mande el enlace de configuración, o que lo haga en <a href="#/ajustes">Ajustes</a>.</p>
    </section>`;
}

const FLECHA = '<span class="flecha" aria-hidden="true">›</span>';

function entradaIndice(r) {
  const sub = [r.tiempo_minutos && textoMinutos(r.tiempo_minutos), (r.ingredientes_clave || []).join(', ')].filter(Boolean).join(' · ');
  return `
    <a class="fila" href="#/receta/${encodeURIComponent(r.id)}">
      <span class="fila-texto">
        <span class="fila-titulo">${esc(tituloDe(r))}</span>
        ${sub ? `<span class="fila-sub">${esc(sub)}</span>` : ''}
      </span>
      ${FLECHA}
    </a>`;
}

function entradaPendiente(r) {
  const foto = r.fotos?.[0];
  return `
    <a class="fila fila-pendiente" href="#/receta/${encodeURIComponent(r.id)}">
      <span class="miniatura">${foto ? `<img data-foto="${esc(foto)}" alt="">` : ''}</span>
      <span class="fila-texto">
        <span class="fila-titulo">${esc(r.titulo?.trim() || 'Sin nombre todavía')}</span>
        <span class="fila-sub">Fotografiada el ${esc(fechaBonita(r.creada))}</span>
      </span>
      ${FLECHA}
    </a>`;
}

function entradaBandeja(item) {
  return `
    <div class="fila fila-pendiente en-espera">
      <span class="miniatura"></span>
      <span class="fila-texto">
        <span class="fila-titulo">${esc(item.titulo || 'Sin nombre todavía')}</span>
        <span class="fila-sub">${estado.subiendo ? 'Subiendo las fotos…' : 'Guardada en el teléfono. Se subirá cuando haya internet.'}</span>
      </span>
    </div>`;
}

function selectFiltro(nombre, etiqueta, todos, opciones) {
  const actual = estado.filtros[nombre];
  return `
    <label class="campo filtro">${etiqueta}
      <select data-filtro="${nombre}">
        <option value="">${todos}</option>
        ${opciones.map(([v, t]) => `<option value="${esc(v)}" ${actual === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}
      </select>
    </label>`;
}

function filtros() {
  const rs = estado.recetas;
  const f = estado.filtros;
  const caps = CATEGORIAS.filter((c) => rs.some((r) => r.categoria === c)).map((c) => [c, c]);
  const ings = conteo(rs.flatMap((r) => (r.ingredientes_clave || []).map((x) => String(x).toLowerCase().trim())))
    .sort((a, b) => a[0].localeCompare(b[0], 'es')).map(([i]) => [i, mayuscula(i)]);
  const etqs = conteo(rs.flatMap((r) => r.etiquetas || [])).map(([e]) => [e, mayuscula(e)]);
  const nPendientes = rs.filter((r) => r.estado !== 'lista').length;
  return `
    ${selectFiltro('tiempo', '¿Cuánto tiempo tienes?', 'No importa', TIEMPOS.map((t) => [t.id, t.nombre]))}
    ${selectFiltro('ingrediente', '¿Con qué ingrediente?', 'Cualquiera', ings)}
    ${selectFiltro('categoria', 'Capítulo', 'Todos', caps)}
    ${selectFiltro('dificultad', 'Dificultad', 'Cualquiera', DIFICULTADES.map((d) => [d, mayuscula(d)]))}
    ${etqs.length ? selectFiltro('etiqueta', 'Ocasión', 'Cualquiera', etqs) : ''}
    ${nPendientes ? `<label class="casilla"><input type="checkbox" data-filtro="soloPendientes" ${f.soloPendientes ? 'checked' : ''}> Solo las que faltan por pasar a texto</label>` : ''}`;
}

function buscador() {
  const nf = cuentaFiltros();
  return `
    <label class="buscar">
      <span class="buscar-etiqueta">Buscar una receta</span>
      <input id="buscar" type="search" placeholder="Por nombre o ingrediente" value="${esc(estado.busqueda)}" autocomplete="off" enterkeyhint="search">
    </label>
    <button class="boton secundario opciones" data-accion="ver-filtros" aria-expanded="${estado.verFiltros}">
      ${estado.verFiltros ? 'Cerrar opciones' : `Buscar por tiempo o ingrediente${nf ? ` (${nf} elegid${nf === 1 ? 'a' : 'as'})` : ''}`}
    </button>
    ${estado.verFiltros ? `<div class="filtros">${filtros()}</div>` : ''}`;
}

function pantallaLista() {
  const total = estado.recetas.length;
  const nListas = estado.recetas.filter((r) => r.estado === 'lista').length;
  const nf = cuentaFiltros();
  const buscando = Boolean(estado.busqueda.trim()) || nf > 0;

  const cabecera = `
    <header class="portada">
      <h1>Mis recetas</h1>
      <p class="resumen">${total ? `${nListas} receta${nListas === 1 ? '' : 's'} guardada${nListas === 1 ? '' : 's'}` : 'Aquí irán las recetas de tu libro'}</p>
    </header>
    <a class="boton principal grande" href="#/nueva">Fotografiar una receta nueva</a>
    ${bannerInstalar()}`;

  if (!estado.cargado && estado.cargando) return `<div class="hoja">${cabecera}<p class="cargando">Cargando recetas…</p></div>`;
  if (!total && !estado.bandeja.length) {
    return `<div class="hoja">${cabecera}
      ${estado.error ? `<p class="error">${esc(estado.error)} <button class="enlace" data-accion="recargar">Reintentar</button></p>` : ''}
      <p class="vacio">Toca <b>Fotografiar una receta nueva</b> y tómale una foto a una página de tu libro.
        Aparecerá aquí en cuanto la guardes.</p></div>`;
  }

  let cuerpo = '';
  if (buscando) {
    const visibles = estado.recetas.filter(coincide);
    const pendientes = visibles.filter((r) => r.estado !== 'lista');
    const listas = visibles.filter((r) => r.estado === 'lista').sort(porTitulo);
    cuerpo = `
      <section class="seccion">
        <h2>${visibles.length ? `Encontré ${visibles.length} receta${visibles.length === 1 ? '' : 's'}` : 'No encontré ninguna receta así'}</h2>
        <div class="lista">${pendientes.map(entradaPendiente).join('')}${listas.map(entradaIndice).join('')}</div>
        <button class="boton secundario grande" data-accion="limpiar-busqueda">Ver todas mis recetas</button>
      </section>`;
  } else {
    const pendientes = estado.recetas.filter((r) => r.estado !== 'lista').sort((a, b) => String(b.creada || '').localeCompare(String(a.creada || '')));
    if (estado.bandeja.length) {
      cuerpo += `<section class="seccion"><h2>Subiendo</h2><div class="lista">${estado.bandeja.map(entradaBandeja).join('')}</div></section>`;
    }
    if (pendientes.length) {
      cuerpo += `<section class="seccion"><h2>Por pasar a texto</h2>
        <p class="ayuda">Ya están guardadas. Pablo las pasará a texto pronto.</p>
        <div class="lista">${pendientes.map(entradaPendiente).join('')}</div></section>`;
    }
    const caps = [...CATEGORIAS, ''].map((c) => ({
      id: c,
      nombre: c || 'Otras recetas',
      n: estado.recetas.filter((r) => r.estado === 'lista' && (CATEGORIAS.includes(r.categoria) ? r.categoria : '') === c).length,
    })).filter((c) => c.n);
    if (caps.length) {
      cuerpo += `<section class="seccion"><h2>Capítulos</h2>
        <div class="lista capitulos">${caps.map((c) => `
          <a class="fila fila-capitulo" href="#/capitulo/${encodeURIComponent(c.id || 'otras')}">
            <span class="fila-texto"><span class="fila-titulo">${esc(c.nombre)}</span>
            <span class="fila-sub">${c.n} receta${c.n === 1 ? '' : 's'}</span></span>${FLECHA}
          </a>`).join('')}</div>
        </section>`;
    }
  }

  return `<div class="hoja">
    ${cabecera}
    ${buscador()}
    ${estado.error ? `<p class="error">${esc(estado.error)} <button class="enlace" data-accion="recargar">Reintentar</button></p>` : ''}
    ${cuerpo}
  </div>`;
}

function pantallaCapitulo(id) {
  const otras = id === 'otras';
  const nombre = otras ? 'Otras recetas' : id;
  const recetas = estado.recetas
    .filter((r) => r.estado === 'lista' && (otras ? !CATEGORIAS.includes(r.categoria) : r.categoria === id))
    .sort(porTitulo);
  return `<div class="hoja">
    ${botonVolver()}
    <h1>${esc(nombre)}</h1>
    <p class="resumen">${recetas.length} receta${recetas.length === 1 ? '' : 's'}</p>
    <div class="lista">${recetas.map(entradaIndice).join('') || '<p class="vacio">No hay recetas en este capítulo.</p>'}</div>
  </div>`;
}

/** Botón grande para regresar a la pantalla anterior. */
function botonVolver(texto = 'Volver') {
  return `<button class="volver" data-accion="volver"><span aria-hidden="true">‹</span> ${texto}</button>`;
}

function pantallaNueva() {
  if (!estado.nueva) estado.nueva = { fotos: [], titulo: '', nota: '' };
  const n = estado.nueva;
  const miniaturas = n.fotos.map((f, i) => `
    <figure class="foto-nueva">
      <img src="${f.url}" alt="Foto ${i + 1}">
      <figcaption>Página ${i + 1} <button class="enlace" data-accion="quitar-foto" data-i="${i}">quitar</button></figcaption>
    </figure>`).join('');
  return `
    <div class="hoja">
      ${botonVolver()}
      <h1>Receta nueva</h1>
      <p>Tómale una foto a cada página de la receta. Si sigue en otra página, toma otra foto.</p>
      ${n.fotos.length ? `<div class="fotos-nuevas">${miniaturas}</div>` : ''}
      <div class="fila-botones">
        <label class="boton principal">
          ${n.fotos.length ? 'Tomar otra foto' : 'Tomar foto'}
          <input type="file" accept="image/*" capture="environment" data-accion="agregar-fotos" hidden>
        </label>
        <label class="boton secundario">
          Elegir de la galería
          <input type="file" accept="image/*" multiple data-accion="agregar-fotos" hidden>
        </label>
      </div>
      <label class="campo">Nombre de la receta <span class="opcional">(si quieres)</span>
        <input id="nueva-titulo" type="text" value="${esc(n.titulo)}" placeholder="Pastel de elote">
      </label>
      <label class="campo">Nota para Pablo <span class="opcional">(si quieres)</span>
        <textarea id="nueva-nota" rows="2" placeholder="La foto 2 es la parte de abajo">${esc(n.nota)}</textarea>
      </label>
      <button class="boton principal grande" data-accion="guardar-nueva" ${n.fotos.length ? '' : 'disabled'}>Guardar receta</button>
      <p class="ayuda">Quedará en “Por pasar a texto” hasta que Pablo la pase.</p>
    </div>`;
}

function listaIngredientes(r) {
  const items = r.ingredientes || [];
  if (!items.length) return '';
  let html = '';
  let grupo = null;
  let abierta = false;
  items.forEach((i, n) => {
    if (!abierta || (i.grupo || '') !== (grupo || '')) {
      if (abierta) html += '</ul>';
      grupo = i.grupo || '';
      if (grupo) html += `<h3 class="grupo">${esc(grupo)}</h3>`;
      html += '<ul class="ingredientes">';
      abierta = true;
    }
    html += `<li><button class="ingrediente" data-accion="marcar-ingrediente" aria-pressed="false" data-n="${n}">
      <span class="check" aria-hidden="true"></span>
      <span>${i.cantidad ? `<span class="cantidad">${esc(i.cantidad)}</span> ` : ''}${esc(i.ingrediente)}</span></button></li>`;
  });
  return `${html}</ul>`;
}

const marcaAprox = (r, campo) => (adivinado(r, campo) ? ' <span class="aprox">aprox.</span>' : '');

function pantallaReceta(id) {
  const r = buscarReceta(id);
  if (!r) {
    return estado.cargando
      ? '<p class="cargando">Cargando…</p>'
      : `<div class="hoja">${botonVolver()}<p>No encontré esa receta.</p></div>`;
  }
  const pendiente = r.estado !== 'lista';
  const hechos = [
    r.tiempo_minutos ? `Tiempo: <b>${textoMinutos(r.tiempo_minutos)}</b>${marcaAprox(r, 'tiempo_minutos')}` : (r.tiempo && `Tiempo: <b>${esc(r.tiempo)}</b>`),
    r.porciones && `Rinde: <b>${esc(r.porciones)}</b>${marcaAprox(r, 'porciones')}`,
    r.dificultad && `Dificultad: <b>${esc(r.dificultad)}</b>${marcaAprox(r, 'dificultad')}`,
  ].filter(Boolean);
  const paginas = (r.fotos || []).map((f, i) => `
    <button class="pagina" data-accion="ver-foto" data-foto-ruta="${esc(f)}" aria-label="Ver la página ${i + 1} en grande">
      <img data-foto="${esc(f)}" alt="Página ${i + 1} de la receta" loading="lazy">
    </button>`).join('');
  const seccionPaginas = paginas
    ? `<section class="paginas"><h2>${(r.fotos || []).length > 1 ? 'Las páginas del libro' : 'La página del libro'}</h2><div class="paginas-fila">${paginas}</div></section>`
    : '';
  const pie = [
    r.etiquetas?.length && `Ocasión: ${esc(r.etiquetas.join(', '))}`,
  ].filter(Boolean);
  const hayAdivinados = CAMPOS_CLASIFICACION.some((c) => adivinado(r, c) && r[c]);
  return `
    <div class="hoja hoja-receta">
      ${botonVolver()}
      <article class="receta">
        <p class="capitulo-receta">${esc(r.categoria || (pendiente ? 'Por pasar a texto' : ''))}</p>
        <h1>${esc(tituloDe(r))}</h1>
        ${hechos.length ? `<ul class="hechos">${hechos.map((h) => `<li class="hecho">${h}</li>`).join('')}</ul>` : ''}
        ${pendiente ? `<p class="nota-pendiente">Esta receta todavía no está pasada a texto. Mientras, aquí está la foto de tu libro.${r.nota_mama ? ` Tu nota: “${esc(r.nota_mama)}”` : ''}</p>${seccionPaginas}` : ''}
        ${r.ingredientes?.length || r.pasos?.length ? `
        <div class="receta-cuerpo">
          ${r.ingredientes?.length ? `<section class="col-ingredientes"><h2>Ingredientes</h2>${listaIngredientes(r)}</section>` : ''}
          <section class="col-pasos">
            ${r.pasos?.length ? `<h2>Preparación</h2><ol class="pasos">${r.pasos.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>` : ''}
            ${r.notas ? `<h2>Notas</h2><p class="notas">${esc(r.notas)}</p>` : ''}
          </section>
        </div>` : ''}
        ${pendiente ? '' : seccionPaginas}
        ${pie.length ? `<p class="pie-receta">${pie.join(' · ')}</p>` : ''}
        <p class="acciones-receta"><a class="boton secundario" href="#/receta/${encodeURIComponent(r.id)}/editar">Corregir o editar esta receta</a></p>
        ${hayAdivinados ? '<p class="ayuda nota-aprox"><span class="aprox">aprox.</span> quiere decir que no venía en el libro y lo calculó Claude. Puedes corregirlo con el botón de arriba.</p>' : ''}
      </article>
      <div class="barra-abajo">${botonVolver()}</div>
    </div>`;
}

function filaIngrediente(i = {}) {
  return `
    <div class="fila-ingrediente">
      <input class="ing-cantidad" type="text" value="${esc(i.cantidad)}" placeholder="Cantidad" aria-label="Cantidad">
      <input class="ing-nombre" type="text" value="${esc(i.ingrediente)}" placeholder="Ingrediente" aria-label="Ingrediente">
      <input class="ing-grupo" type="hidden" value="${esc(i.grupo)}">
      <button type="button" class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">×</button>
    </div>`;
}

function filaPaso(p = '') {
  return `
    <div class="fila-paso">
      <textarea class="paso" rows="3" placeholder="Describe el paso" aria-label="Paso">${esc(p)}</textarea>
      <button type="button" class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">×</button>
    </div>`;
}

function pantallaEditar(id) {
  const r = buscarReceta(id);
  if (!r) return `<div class="hoja">${botonVolver()}<p>No encontré esa receta.</p></div>`;
  const ingredientes = (r.ingredientes?.length ? r.ingredientes : [{}]).map(filaIngrediente).join('');
  const pasos = (r.pasos?.length ? r.pasos : ['']).map(filaPaso).join('');
  const opcionesCat = ['', ...CATEGORIAS].map((c) => `<option value="${esc(c)}" ${r.categoria === c ? 'selected' : ''}>${c ? esc(c) : '—'}</option>`).join('');
  const opcionesDif = ['', ...DIFICULTADES].map((d) => `<option value="${d}" ${r.dificultad === d ? 'selected' : ''}>${d ? mayuscula(d) : '—'}</option>`).join('');
  return `
    <div class="hoja">
      ${botonVolver('Cancelar')}
      <h1>Editar receta</h1>
      <form id="editar" data-id="${esc(r.id)}">
        <label class="campo">Nombre <input id="ed-titulo" type="text" value="${esc(r.titulo)}"></label>
        <div class="dos-columnas">
          <label class="campo">Capítulo <select id="ed-categoria">${opcionesCat}</select></label>
          <label class="campo">Dificultad <select id="ed-dificultad">${opcionesDif}</select></label>
          <label class="campo">Tiempo total, en minutos <input id="ed-minutos" type="number" inputmode="numeric" min="0" step="5" value="${esc(r.tiempo_minutos)}"></label>
          <label class="campo">Porciones <input id="ed-porciones" type="text" value="${esc(r.porciones)}"></label>
        </div>
        <h2>Ingredientes</h2>
        <div id="ed-ingredientes">${ingredientes}</div>
        <button type="button" class="enlace" data-accion="agregar-ingrediente">+ Agregar ingrediente</button>
        <h2>Preparación</h2>
        <div id="ed-pasos">${pasos}</div>
        <button type="button" class="enlace" data-accion="agregar-paso">+ Agregar paso</button>
        <label class="campo">Notas <textarea id="ed-notas" rows="3">${esc(r.notas)}</textarea></label>
        <label class="campo">Ingredientes principales <span class="opcional">(separados por comas; sirven para filtrar)</span>
          <input id="ed-clave" type="text" value="${esc((r.ingredientes_clave || []).join(', '))}" placeholder="pollo, chile poblano">
        </label>
        <label class="campo">Ocasión <span class="opcional">(separadas por comas)</span>
          <input id="ed-etiquetas" type="text" value="${esc((r.etiquetas || []).join(', '))}" placeholder="navidad, sin horno">
        </label>
        <label class="casilla"><input id="ed-lista" type="checkbox" ${r.estado === 'lista' ? 'checked' : ''}> Ya está pasada a texto</label>
        <button type="submit" class="boton principal grande">Guardar cambios</button>
      </form>
      <button class="enlace peligro" data-accion="borrar" data-id="${esc(r.id)}">Borrar esta receta</button>
    </div>`;
}

function pantallaAjustes() {
  const c = getConfig() || { repo: REPO_POR_DEFECTO, token: '', carpeta: CARPETA_POR_DEFECTO };
  return `
    <div class="hoja">
      ${botonVolver()}
      <h1>Ajustes</h1>
      <h2>Tamaño de la letra</h2>
      <div class="opciones-letra" role="group" aria-label="Tamaño de la letra">
        ${[['normal', 'Normal'], ['grande', 'Grande'], ['muy-grande', 'Muy grande']].map(([v, t]) => `
          <button class="boton ${getLetra() === v ? 'principal' : 'secundario'} letra-${v}" data-accion="letra" data-valor="${v}" aria-pressed="${getLetra() === v}">${t}</button>`).join('')}
      </div>
      <h2>Instalar la app</h2>
      ${estaInstalada() ? '<p class="ayuda">Ya estás usando la app instalada.</p>' : `
        <p>Pon el Recetario en la pantalla de inicio para abrirlo como cualquier app.</p>
        <button class="boton principal" data-accion="instalar">Instalar</button>`}
      <h2>Conexión</h2>
      <p class="ayuda">Esta parte la configura Pablo una sola vez. Las recetas se guardan en GitHub.</p>
      <form id="ajustes">
        <label class="campo">Repositorio de las recetas
          <input id="aj-repo" type="text" value="${esc(c.repo)}" placeholder="usuario/recetario" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="campo">Carpeta dentro del repositorio <span class="opcional">(normalmente “datos”)</span>
          <input id="aj-carpeta" type="text" value="${esc(c.carpeta)}" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="campo">Clave de acceso (token de GitHub)
          <input id="aj-token" type="password" value="${esc(c.token)}" placeholder="github_pat_…" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <button type="submit" class="boton principal grande">Guardar y probar</button>
      </form>
      ${getConfig() ? `
        <button class="boton secundario" data-accion="copiar-enlace">Copiar enlace de configuración</button>
        <p class="ayuda">Abre ese enlace en otro teléfono para configurarlo igual. Contiene la clave: mándalo solo a quien debe tenerla.</p>` : ''}
    </div>`;
}

// ---------------------------------------------------------------- instalar la app

let promptInstalar = null; // evento beforeinstallprompt (Chrome / Android)

const esIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const esAndroid = () => /android/i.test(navigator.userAgent);
const estaInstalada = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
/** Se puede ofrecer instalar: hay aviso del navegador, o es un teléfono donde explicamos los pasos. */
const puedeInstalar = () => !estaInstalada() && Boolean(promptInstalar || esIOS() || esAndroid());
const BANNER_KEY = 'recetario.sinBannerInstalar';

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  promptInstalar = e;
  render();
});

window.addEventListener('appinstalled', () => {
  promptInstalar = null;
  aviso('¡Listo! El Recetario ya está en tu pantalla de inicio.', 5000);
  render();
});

function bannerInstalar() {
  if (!puedeInstalar() || localStorage.getItem(BANNER_KEY)) return '';
  return `
    <p class="banner-instalar">
      Puedes tener el Recetario en la pantalla de inicio de tu teléfono, como cualquier app.
      <span class="banner-acciones">
        <button class="enlace fuerte" data-accion="instalar">Instalarlo</button>
        <button class="enlace" data-accion="ocultar-banner">No, gracias</button>
      </span>
    </p>`;
}

const ICONO_COMPARTIR = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 3v12M8 7l4-4 4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>';

function pasosInstalar() {
  if (esIOS()) {
    const enSafari = /safari/i.test(navigator.userAgent) && !/crios|fxios|edgios/i.test(navigator.userAgent);
    return `
      <h2>Instalar en iPhone</h2>
      ${enSafari ? '' : '<p class="ayuda"><b>Primero abre esta página en Safari</b> (el navegador con la brújula azul). Desde otros navegadores no se puede.</p>'}
      <ol class="pasos-instalar">
        <li>Toca el botón <b>Compartir</b> <span class="icono-paso">${ICONO_COMPARTIR}</span> abajo en la pantalla (en iPad, arriba).</li>
        <li>Desliza hacia abajo y toca <b>“Agregar a inicio”</b>.</li>
        <li>Toca <b>“Agregar”</b> arriba a la derecha.</li>
      </ol>
      <p class="ayuda">Aparecerá el ícono del Recetario en tu pantalla de inicio.</p>`;
  }
  return `
    <h2>Instalar en Android</h2>
    <ol class="pasos-instalar">
      <li>En Chrome, toca el menú <b>⋮</b> arriba a la derecha.</li>
      <li>Toca <b>“Instalar app”</b> o <b>“Agregar a la pantalla principal”</b>.</li>
      <li>Toca <b>“Instalar”</b> para confirmar.</li>
    </ol>
    <p class="ayuda">Aparecerá el ícono del Recetario en tu pantalla de inicio.</p>`;
}

async function instalar() {
  if (promptInstalar) {
    const e = promptInstalar;
    promptInstalar = null;
    e.prompt();
    try { await e.userChoice; } catch { /* nada */ }
    render();
    return;
  }
  const fondo = $('#dialogo');
  fondo.innerHTML = `<div class="dialogo dialogo-instalar" role="dialog" aria-modal="true">${pasosInstalar()}
    <button class="boton principal grande" data-r="cerrar">Entendido</button></div>`;
  fondo.hidden = false;
  fondo.onclick = (e) => {
    if (e.target === fondo || e.target.closest('[data-r]')) { fondo.hidden = true; fondo.innerHTML = ''; }
  };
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
  irA('#/');
  aviso('¡Receta guardada! Quedó en “Por pasar a texto”.');
  await subirBandeja();
}

const lista = (texto) => texto.split(',').map((x) => x.trim()).filter(Boolean);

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
    categoria: $('#ed-categoria').value,
    dificultad: $('#ed-dificultad').value,
    tiempo_minutos: Number($('#ed-minutos').value) || null,
    ingredientes_clave: lista($('#ed-clave').value).map((x) => x.toLowerCase()),
    etiquetas: lista($('#ed-etiquetas').value).map((x) => x.toLowerCase()),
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
      if (!r) return;
      // Si mamá corrige un dato que Claude había adivinado, ya no es aproximado.
      const igual = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
      const adivinados = (r.adivinado || []).filter((c) => !(c in cambios) || igual(r[c], cambios[c]));
      Object.assign(r, cambios, { actualizada: ahora() });
      if (adivinados.length) r.adivinado = adivinados;
      else delete r.adivinado;
      for (const c of ['categoria', 'dificultad', 'tiempo_minutos']) if (!r[c]) delete r[c];
    }, `Editar receta: ${cambios.titulo || id}`);
    aviso('Cambios guardados.');
    irA(`#/receta/${encodeURIComponent(id)}`);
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
    historial.length = 1;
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
  if (accion === 'limpiar-filtros') { limpiarFiltros(); renderManteniendoScroll(); }
  else if (accion === 'volver') volver();
  else if (accion === 'limpiar-busqueda') { estado.busqueda = ''; limpiarFiltros(); estado.verFiltros = false; render(); window.scrollTo(0, 0); }
  else if (accion === 'letra') { setLetra(el.dataset.valor); render(); }
  else if (accion === 'ver-filtros') { estado.verFiltros = !estado.verFiltros; renderManteniendoScroll(); }
  else if (accion === 'marcar-ingrediente') {
    const marcado = el.getAttribute('aria-pressed') !== 'true';
    el.setAttribute('aria-pressed', String(marcado));
  } else if (accion === 'instalar') instalar();
  else if (accion === 'ocultar-banner') { localStorage.setItem(BANNER_KEY, '1'); renderManteniendoScroll(); }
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

/** Vuelve a dibujar sin perder la posición. */
function renderManteniendoScroll() {
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
}

document.addEventListener('change', (e) => {
  const filtro = e.target.dataset.filtro;
  if (filtro) {
    estado.filtros[filtro] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    renderManteniendoScroll();
    return;
  }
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

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#dialogo') && !$('#dialogo').hidden) $('#dialogo').click();
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'editar') guardarEdicion(e.target);
  else if (e.target.id === 'ajustes') guardarAjustes(e.target);
});

// Pantallas recorridas dentro de la app, para que "Volver" regrese a la anterior.
const historial = [location.hash || '#/'];

function anotarPantalla() {
  const h = location.hash || '#/';
  if (historial.length > 1 && historial[historial.length - 2] === h) historial.pop();
  else if (historial[historial.length - 1] !== h) historial.push(h);
}

function volver() {
  if (historial.length > 1) history.back();
  else location.hash = '#/';
}

/** Ir a una pantalla volviendo atrás si esa es la anterior (así el botón Atrás no regresa a un formulario). */
function irA(h) {
  if (historial.length > 1 && historial[historial.length - 2] === h) history.back();
  else location.hash = h;
}

// ---------------------------------------------------------------- tamaño de letra y pantalla encendida

const LETRA_KEY = 'recetario.letra';
const LETRAS = { normal: '100%', grande: '115%', 'muy-grande': '130%' };
const getLetra = () => (LETRAS[localStorage.getItem(LETRA_KEY)] ? localStorage.getItem(LETRA_KEY) : 'normal');
function setLetra(v) {
  if (!LETRAS[v]) return;
  localStorage.setItem(LETRA_KEY, v);
  document.documentElement.style.fontSize = LETRAS[v];
}

let bloqueoPantalla = null;
async function mantenerPantalla(encendida) {
  try {
    if (encendida && !bloqueoPantalla && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      bloqueoPantalla = await navigator.wakeLock.request('screen');
      bloqueoPantalla.addEventListener('release', () => { bloqueoPantalla = null; });
    } else if (!encendida && bloqueoPantalla) {
      await bloqueoPantalla.release();
      bloqueoPantalla = null;
    }
  } catch { /* el navegador no lo permite; no pasa nada */ }
}

window.addEventListener('hashchange', () => {
  anotarPantalla();
  if (leerEnlaceConfig()) { cargarRecetas(); return; }
  render();
  window.scrollTo(0, 0);
});

window.addEventListener('online', () => { subirBandeja(); cargarRecetas(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && document.body.dataset.pantalla === 'receta') mantenerPantalla(true);
  if (document.visibilityState === 'visible' && getConfig()) {
    cargarRecetas();
    subirBandeja();
  }
});

// ---------------------------------------------------------------- inicio

(async function iniciar() {
  setLetra(getLetra());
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

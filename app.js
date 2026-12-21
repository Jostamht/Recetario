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

// Tipos de platillo. Deben coincidir con CATEGORIAS en scripts/recetario.py.
const CATEGORIAS = [
  { id: 'Desayunos', emoji: '🍳', color: '#e9a23b' },
  { id: 'Entradas y botanas', emoji: '🥟', color: '#e07b4f' },
  { id: 'Sopas y caldos', emoji: '🍲', color: '#cf5f35' },
  { id: 'Ensaladas', emoji: '🥗', color: '#6f9e4c' },
  { id: 'Platos fuertes', emoji: '🍗', color: '#b5532f' },
  { id: 'Pastas y arroces', emoji: '🍝', color: '#d4952f' },
  { id: 'Guarniciones', emoji: '🥔', color: '#a9844c' },
  { id: 'Salsas y aderezos', emoji: '🌶️', color: '#bf3a2b' },
  { id: 'Panes y masas', emoji: '🥖', color: '#bf8f55' },
  { id: 'Postres', emoji: '🍰', color: '#cf6f8f' },
  { id: 'Galletas y dulces', emoji: '🍪', color: '#9c6b48' },
  { id: 'Bebidas', emoji: '🥤', color: '#3f93a8' },
  { id: 'Conservas', emoji: '🫙', color: '#7f7a3f' },
  { id: 'Otros', emoji: '🍽️', color: '#86766b' },
];
const categoriaDe = (r) => CATEGORIAS.find((c) => c.id === r.categoria) || null;

const TIEMPOS = [
  { id: 'rapida', nombre: 'Rápidas', detalle: '30 min o menos', ok: (m) => m <= 30 },
  { id: 'media', nombre: 'Hasta 1 hora', detalle: '31 a 60 min', ok: (m) => m > 30 && m <= 60 },
  { id: 'larga', nombre: 'Más de 1 hora', detalle: 'con calma', ok: (m) => m > 60 },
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

function puntosDificultad(d) {
  const n = DIFICULTADES.indexOf(d) + 1;
  if (!n) return '';
  return `<span class="dificultad" title="Dificultad ${esc(d)}">${'●'.repeat(n)}<span class="apagado">${'●'.repeat(3 - n)}</span> ${esc(mayuscula(d))}</span>`;
}

function saludo() {
  const h = new Date().getHours();
  if (h < 12) return 'Buenos días';
  if (h < 19) return 'Buenas tardes';
  return 'Buenas noches';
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
    categorias: new Set(),
    tiempo: '',
    ingredientes: new Set(),
    dificultad: '',
    etiquetas: new Set(),
    soloPendientes: false,
  },
  orden: 'az',
  panelFiltros: false, // en el teléfono, el panel de filtros abierto
  todosIngredientes: false,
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
  if (f.categorias.size && !f.categorias.has(r.categoria)) return false;
  if (f.tiempo) {
    const t = TIEMPOS.find((x) => x.id === f.tiempo);
    if (!r.tiempo_minutos || !t.ok(Number(r.tiempo_minutos))) return false;
  }
  if (f.dificultad && r.dificultad !== f.dificultad) return false;
  if (f.ingredientes.size) {
    const ing = textoIngredientes(r);
    for (const i of f.ingredientes) if (!ing.includes(norm(i))) return false;
  }
  for (const e of f.etiquetas) if (!(r.etiquetas || []).includes(e)) return false;
  return true;
}

function cuentaFiltros() {
  const f = estado.filtros;
  return f.categorias.size + f.ingredientes.size + f.etiquetas.size + (f.tiempo ? 1 : 0) + (f.dificultad ? 1 : 0) + (f.soloPendientes ? 1 : 0);
}

function limpiarFiltros() {
  const f = estado.filtros;
  f.categorias.clear(); f.ingredientes.clear(); f.etiquetas.clear();
  f.tiempo = ''; f.dificultad = ''; f.soloPendientes = false;
}

function ordenar(recetas) {
  const copia = [...recetas];
  if (estado.orden === 'recientes') copia.sort((a, b) => String(b.creada || '').localeCompare(String(a.creada || '')));
  else if (estado.orden === 'rapidas') copia.sort((a, b) => (Number(a.tiempo_minutos) || 1e9) - (Number(b.tiempo_minutos) || 1e9));
  else copia.sort((a, b) => tituloDe(a).localeCompare(tituloDe(b), 'es'));
  return copia;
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
  else { html = pantallaLista(); pantalla = 'lista'; }
  document.body.dataset.pantalla = pantalla;
  const botonInstalar = $('#boton-instalar');
  if (botonInstalar) botonInstalar.hidden = !puedeInstalar() || (pantalla === 'lista' && !localStorage.getItem(BANNER_KEY));
  document.body.classList.toggle('panel-abierto', pantalla === 'lista' && estado.panelFiltros);
  app.innerHTML = html;
  cargarFotos();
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
  const cat = categoriaDe(r);
  const pendiente = r.estado !== 'lista';
  const foto = r.fotos?.[0];
  const meta = [];
  if (r.tiempo_minutos) meta.push(`<span>⏱️ ${textoMinutos(r.tiempo_minutos)}</span>`);
  if (r.dificultad) meta.push(puntosDificultad(r.dificultad));
  return `
    <a class="tarjeta-receta ${pendiente ? 'es-pendiente' : ''}" href="#/receta/${encodeURIComponent(r.id)}" style="--color:${cat?.color || '#a8968a'}">
      <div class="tarjeta-imagen">
        ${foto ? `<img data-foto="${esc(foto)}" alt="" loading="lazy">` : ''}
        <span class="tarjeta-emoji" aria-hidden="true">${cat?.emoji || (pendiente ? '📸' : '🍽️')}</span>
        ${pendiente ? '<span class="etiqueta pendiente">Pendiente</span>' : ''}
      </div>
      <div class="tarjeta-cuerpo">
        ${cat ? `<span class="tarjeta-categoria">${esc(cat.id)}</span>` : ''}
        <h3>${esc(tituloDe(r))}</h3>
        <p class="tarjeta-meta">${meta.length ? meta.join('') : (pendiente ? 'Esperando pasar a texto' : '')}</p>
      </div>
    </a>`;
}

function tarjetaBandeja(item) {
  return `
    <div class="tarjeta-receta en-espera" style="--color:#a8968a">
      <div class="tarjeta-imagen"><span class="tarjeta-emoji" aria-hidden="true">⏳</span></div>
      <div class="tarjeta-cuerpo">
        <h3>${esc(item.titulo || 'Receta sin nombre')}</h3>
        <p class="tarjeta-meta">${estado.subiendo ? 'Subiendo fotos…' : 'Guardada en el teléfono. Se subirá cuando haya internet.'}</p>
      </div>
    </div>`;
}

function chipFiltro(accion, valor, texto, activo, n) {
  return `<button class="filtro-chip ${activo ? 'activo' : ''}" data-accion="${accion}" data-valor="${esc(valor)}" aria-pressed="${activo}">
    ${texto}${n != null ? `<span class="n">${n}</span>` : ''}</button>`;
}

function panelFiltros(cantidad) {
  const rs = estado.recetas;
  const f = estado.filtros;
  const cats = CATEGORIAS.map((c) => ({ ...c, n: rs.filter((r) => r.categoria === c.id).length })).filter((c) => c.n);
  const ings = conteo(rs.flatMap((r) => (r.ingredientes_clave || []).map((x) => String(x).toLowerCase().trim())));
  const etqs = conteo(rs.flatMap((r) => r.etiquetas || []));
  const tiempos = TIEMPOS.map((t) => ({ ...t, n: rs.filter((r) => r.tiempo_minutos && t.ok(Number(r.tiempo_minutos))).length }));
  const difs = DIFICULTADES.map((d) => ({ d, n: rs.filter((r) => r.dificultad === d).length }));
  const nPendientes = rs.filter((r) => r.estado !== 'lista').length;
  const ingsVisibles = estado.todosIngredientes ? ings : ings.slice(0, 14);
  const vacio = (t) => `<p class="filtro-vacio">${t}</p>`;
  return `
    <div class="panel-cabecera">
      <h2>Filtrar</h2>
      ${cuentaFiltros() ? '<button class="enlace" data-accion="limpiar-filtros">Quitar filtros</button>' : ''}
      <button class="cerrar-panel" data-accion="cerrar-filtros" aria-label="Cerrar">✕</button>
    </div>
    <div class="panel-contenido">
      <div class="grupo-filtro">
        <h3>Tipo de platillo</h3>
        <div class="filtro-chips">${cats.length ? cats.map((c) => chipFiltro('f-categoria', c.id, `${c.emoji} ${esc(c.id)}`, f.categorias.has(c.id), c.n)).join('') : vacio('Aparecerán cuando haya recetas pasadas a texto.')}</div>
      </div>
      <div class="grupo-filtro">
        <h3>Tiempo</h3>
        <div class="filtro-chips">${tiempos.map((t) => chipFiltro('f-tiempo', t.id, `${t.nombre} <small>${t.detalle}</small>`, f.tiempo === t.id, t.n)).join('')}</div>
      </div>
      <div class="grupo-filtro">
        <h3>Con estos ingredientes</h3>
        <div class="filtro-chips">${ings.length ? ingsVisibles.map(([i, n]) => chipFiltro('f-ingrediente', i, esc(mayuscula(i)), f.ingredientes.has(i), n)).join('') : vacio('Aparecerán cuando haya recetas pasadas a texto.')}</div>
        ${ings.length > 14 ? `<button class="enlace mas" data-accion="todos-ingredientes">${estado.todosIngredientes ? 'Ver menos' : `Ver los ${ings.length}`}</button>` : ''}
      </div>
      <div class="grupo-filtro">
        <h3>Dificultad</h3>
        <div class="filtro-chips">${difs.map(({ d, n }) => chipFiltro('f-dificultad', d, puntosDificultad(d), f.dificultad === d, n)).join('')}</div>
      </div>
      ${etqs.length ? `
      <div class="grupo-filtro">
        <h3>Ocasión y más</h3>
        <div class="filtro-chips">${etqs.map(([e, n]) => chipFiltro('f-etiqueta', e, esc(mayuscula(e)), f.etiquetas.has(e), n)).join('')}</div>
      </div>` : ''}
      ${nPendientes ? `
      <div class="grupo-filtro">
        <h3>Estado</h3>
        <div class="filtro-chips">${chipFiltro('f-pendientes', '1', '📸 Solo pendientes', f.soloPendientes, nPendientes)}</div>
      </div>` : ''}
    </div>
    <div class="panel-pie">
      <button class="boton principal grande" data-accion="cerrar-filtros">Ver ${cantidad} receta${cantidad === 1 ? '' : 's'}</button>
    </div>`;
}

function filtrosActivos() {
  const f = estado.filtros;
  const pills = [];
  const pill = (accion, valor, texto) => `<button class="pill-activo" data-accion="${accion}" data-valor="${esc(valor)}">${texto} <span aria-hidden="true">✕</span><span class="sr">Quitar</span></button>`;
  for (const c of f.categorias) pills.push(pill('f-categoria', c, esc(c)));
  if (f.tiempo) pills.push(pill('f-tiempo', f.tiempo, `⏱️ ${TIEMPOS.find((t) => t.id === f.tiempo).nombre}`));
  for (const i of f.ingredientes) pills.push(pill('f-ingrediente', i, `Con ${esc(i)}`));
  if (f.dificultad) pills.push(pill('f-dificultad', f.dificultad, esc(mayuscula(f.dificultad))));
  for (const e of f.etiquetas) pills.push(pill('f-etiqueta', e, esc(mayuscula(e))));
  if (f.soloPendientes) pills.push(pill('f-pendientes', '1', 'Solo pendientes'));
  return pills.length ? `<div class="filtros-activos">${pills.join('')}<button class="enlace" data-accion="limpiar-filtros">Quitar todos</button></div>` : '';
}

function pantallaLista() {
  const total = estado.recetas.length;
  const visibles = estado.recetas.filter(coincide);
  const pendientes = ordenar(visibles.filter((r) => r.estado !== 'lista'));
  const listas = ordenar(visibles.filter((r) => r.estado === 'lista'));
  const nf = cuentaFiltros();
  const buscando = Boolean(estado.busqueda.trim()) || nf > 0;
  const nListas = estado.recetas.filter((r) => r.estado === 'lista').length;

  const portada = `
    <section class="portada">
      <div>
        <p class="saludo">${saludo()}</p>
        <h1>Las recetas de la casa</h1>
        <p class="portada-sub">${total ? `${nListas} receta${nListas === 1 ? '' : 's'} en el libro${total > nListas ? ` · ${total - nListas} por pasar a texto` : ''}` : 'Tu libro de cocina, siempre a la mano.'}</p>
      </div>
      <a class="boton principal boton-nueva" href="#/nueva"><span aria-hidden="true">📷</span> Nueva receta</a>
    </section>`;

  const banner = bannerInstalar();
  if (!estado.cargado && estado.cargando) return `${portada}${banner}<p class="cargando">Cargando recetas…</p>`;
  if (!total && !estado.bandeja.length) {
    return `${portada}${banner}
      ${estado.error ? `<p class="error">${esc(estado.error)} <button class="enlace" data-accion="recargar">Reintentar</button></p>` : ''}
      <section class="vacio">
        <div class="dibujo" aria-hidden="true">📸</div>
        <h2>Todavía no hay recetas</h2>
        <p>Toca <b>Nueva receta</b> y tómale una foto a una página de tu libro.</p>
      </section>
      <a class="fab" href="#/nueva" aria-label="Nueva receta"><span aria-hidden="true">📷</span> Nueva</a>`;
  }

  const tiposRapidos = CATEGORIAS.filter((c) => estado.recetas.some((r) => r.categoria === c.id))
    .map((c) => chipFiltro('f-categoria', c.id, `${c.emoji} ${esc(c.id)}`, estado.filtros.categorias.has(c.id))).join('');

  let cuerpo = '';
  if (estado.bandeja.length && !buscando) {
    cuerpo += `<h2 class="seccion">Subiendo</h2><div class="rejilla">${estado.bandeja.map(tarjetaBandeja).join('')}</div>`;
  }
  if (pendientes.length) {
    cuerpo += `<h2 class="seccion">Por pasar a texto <span class="cuenta">${pendientes.length}</span></h2>
      <div class="rejilla">${pendientes.map(tarjetaReceta).join('')}</div>`;
  }
  if (listas.length) {
    cuerpo += `<h2 class="seccion">${buscando ? 'Encontradas' : 'Todas las recetas'} <span class="cuenta">${listas.length}</span></h2>
      <div class="rejilla">${listas.map(tarjetaReceta).join('')}</div>`;
  }
  if (buscando && !visibles.length) {
    cuerpo += `<div class="sin-resultados"><div class="dibujo" aria-hidden="true">🔍</div><p>No encontré recetas así.</p>
      ${nf ? '<button class="boton secundario" data-accion="limpiar-filtros">Quitar filtros</button>' : ''}</div>`;
  }

  const opcion = (v, t) => `<option value="${v}" ${estado.orden === v ? 'selected' : ''}>${t}</option>`;
  return `${portada}${banner}
    <div class="disposicion">
      <aside class="filtros ${estado.panelFiltros ? 'abierto' : ''}" aria-label="Filtros">${panelFiltros(visibles.length)}</aside>
      <div class="fondo-panel" data-accion="cerrar-filtros"></div>
      <section class="resultados">
        <div class="herramientas">
          <label class="buscador">
            <span class="lupa" aria-hidden="true">🔍</span>
            <input id="buscar" type="search" placeholder="Buscar recetas…" value="${esc(estado.busqueda)}" autocomplete="off" enterkeyhint="search">
          </label>
          <button class="boton-filtros" data-accion="abrir-filtros">
            <span aria-hidden="true">☰</span> Filtros${nf ? ` <span class="n">${nf}</span>` : ''}
          </button>
          <select id="orden" class="orden" aria-label="Ordenar">
            ${opcion('az', 'A a Z')}${opcion('recientes', 'Más recientes')}${opcion('rapidas', 'Más rápidas')}
          </select>
        </div>
        ${tiposRapidos ? `<div class="tipos-rapidos">${tiposRapidos}</div>` : ''}
        ${filtrosActivos()}
        ${estado.error ? `<p class="error">${esc(estado.error)} <button class="enlace" data-accion="recargar">Reintentar</button></p>` : ''}
        ${cuerpo}
      </section>
    </div>
    <a class="fab" href="#/nueva" aria-label="Nueva receta"><span aria-hidden="true">📷</span> Nueva</a>`;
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
    <div class="hoja">
      <a class="volver" href="#/">‹ Volver</a>
      <h1>Nueva receta</h1>
      <p class="ayuda">Tómale una foto a cada página de la receta. Si la receta sigue en otra página, toma otra foto.</p>
      ${n.fotos.length ? `<div class="fotos-nuevas">${miniaturas}</div>` : `
        <div class="zona-foto" aria-hidden="true"><span>📖</span><p>Aquí aparecerán tus fotos</p></div>`}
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
      <p class="ayuda centrada">Se guardará como <b>Pendiente</b> hasta que se pase a texto.</p>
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
      <span>${i.cantidad ? `<b class="cantidad">${esc(i.cantidad)}</b> ` : ''}${esc(i.ingrediente)}</span></button></li>`;
  });
  return `${html}</ul>`;
}

function datoReceta(icono, etiqueta, valor, esAdivinado) {
  if (!valor) return '';
  return `<div class="dato"><span class="dato-icono" aria-hidden="true">${icono}</span>
    <span class="dato-texto"><small>${etiqueta}</small><b>${valor}${esAdivinado ? ' <span class="aprox" title="Calculado por Claude: no venía en el libro">aprox.</span>' : ''}</b></span></div>`;
}

function pantallaReceta(id) {
  const r = buscarReceta(id);
  if (!r) {
    return estado.cargando
      ? '<p class="cargando">Cargando…</p>'
      : '<a class="volver" href="#/">‹ Volver</a><p>No encontré esa receta.</p>';
  }
  const pendiente = r.estado !== 'lista';
  const cat = categoriaDe(r);
  const foto = r.fotos?.[0];
  const tiempo = r.tiempo_minutos ? textoMinutos(r.tiempo_minutos) : esc(r.tiempo);
  const datos = [
    datoReceta('⏱️', 'Tiempo', tiempo, r.tiempo_minutos && adivinado(r, 'tiempo_minutos')),
    datoReceta('🍽️', 'Porciones', esc(r.porciones), adivinado(r, 'porciones')),
    datoReceta('📊', 'Dificultad', r.dificultad ? esc(mayuscula(r.dificultad)) : '', adivinado(r, 'dificultad')),
  ].join('');
  const etiquetas = (r.etiquetas || []).map((e) => `<span class="pill">${esc(mayuscula(e))}</span>`).join('');
  const fotos = (r.fotos || []).map((f, i) => `
    <button class="foto-receta" data-accion="ver-foto" data-foto-ruta="${esc(f)}" aria-label="Ver página ${i + 1}">
      <img data-foto="${esc(f)}" alt="Página ${i + 1} de la receta" loading="lazy">
    </button>`).join('');
  const hayAdivinados = CAMPOS_CLASIFICACION.some((c) => adivinado(r, c) && r[c]);
  return `
    <a class="volver" href="#/">‹ Todas las recetas</a>
    <article class="receta" style="--color:${cat?.color || '#a8968a'}">
      <header class="receta-cabecera">
        <div class="receta-imagen">
          ${foto ? `<img data-foto="${esc(foto)}" alt="">` : ''}
          <span class="tarjeta-emoji" aria-hidden="true">${cat?.emoji || '🍽️'}</span>
        </div>
        <div class="receta-titulo">
          ${cat ? `<span class="tarjeta-categoria">${esc(cat.id)}${adivinado(r, 'categoria') ? '' : ''}</span>` : ''}
          <h1>${esc(tituloDe(r))}</h1>
          ${pendiente ? '<p class="aviso-pendiente"><span class="etiqueta pendiente">Pendiente</span> Pablo la pasará a texto pronto. Mientras, aquí están tus fotos.</p>' : ''}
          ${datos ? `<div class="datos">${datos}</div>` : ''}
          ${etiquetas ? `<div class="pills">${etiquetas}</div>` : ''}
          <a class="boton secundario chico" href="#/receta/${encodeURIComponent(r.id)}/editar">✏️ Editar</a>
        </div>
      </header>
      ${r.ingredientes?.length || r.pasos?.length ? `
      <div class="receta-cuerpo">
        ${r.ingredientes?.length ? `<section class="col-ingredientes"><h2>Ingredientes</h2>
          <p class="ayuda">Toca un ingrediente para marcarlo mientras cocinas.</p>${listaIngredientes(r)}</section>` : ''}
        <section class="col-pasos">
          ${r.pasos?.length ? `<h2>Preparación</h2><ol class="pasos">${r.pasos.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>` : ''}
          ${r.notas ? `<div class="notas"><h2>Notas</h2><p>${esc(r.notas)}</p></div>` : ''}
        </section>
      </div>` : ''}
      ${fotos ? `<section class="fotos-seccion"><h2>${pendiente ? 'Fotos' : 'Páginas originales'}</h2><div class="fotos-receta">${fotos}</div></section>` : ''}
      ${hayAdivinados ? '<p class="ayuda nota-aprox"><span class="aprox">aprox.</span> = no venía en el libro; lo calculó Claude. Puedes corregirlo en Editar.</p>' : ''}
    </article>`;
}

function filaIngrediente(i = {}) {
  return `
    <div class="fila-ingrediente">
      <input class="ing-cantidad" type="text" value="${esc(i.cantidad)}" placeholder="Cantidad" aria-label="Cantidad">
      <input class="ing-nombre" type="text" value="${esc(i.ingrediente)}" placeholder="Ingrediente" aria-label="Ingrediente">
      <input class="ing-grupo" type="hidden" value="${esc(i.grupo)}">
      <button type="button" class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">✕</button>
    </div>`;
}

function filaPaso(p = '') {
  return `
    <div class="fila-paso">
      <textarea class="paso" rows="3" placeholder="Describe el paso" aria-label="Paso">${esc(p)}</textarea>
      <button type="button" class="quitar-fila" data-accion="quitar-fila" aria-label="Quitar">✕</button>
    </div>`;
}

function pantallaEditar(id) {
  const r = buscarReceta(id);
  if (!r) return '<a class="volver" href="#/">‹ Volver</a><p>No encontré esa receta.</p>';
  const ingredientes = (r.ingredientes?.length ? r.ingredientes : [{}]).map(filaIngrediente).join('');
  const pasos = (r.pasos?.length ? r.pasos : ['']).map(filaPaso).join('');
  const opcionesCat = ['', ...CATEGORIAS.map((c) => c.id)].map((c) => `<option value="${esc(c)}" ${r.categoria === c ? 'selected' : ''}>${c ? `${categoriaDe({ categoria: c }).emoji} ${esc(c)}` : '—'}</option>`).join('');
  const opcionesDif = ['', ...DIFICULTADES].map((d) => `<option value="${d}" ${r.dificultad === d ? 'selected' : ''}>${d ? mayuscula(d) : '—'}</option>`).join('');
  return `
    <div class="hoja">
      <a class="volver" href="#/receta/${encodeURIComponent(r.id)}">‹ Cancelar</a>
      <h1>Editar receta</h1>
      <form id="editar" data-id="${esc(r.id)}">
        <label class="campo">Nombre <input id="ed-titulo" type="text" value="${esc(r.titulo)}"></label>
        <div class="dos-columnas">
          <label class="campo">Tipo de platillo <select id="ed-categoria">${opcionesCat}</select></label>
          <label class="campo">Dificultad <select id="ed-dificultad">${opcionesDif}</select></label>
          <label class="campo">Tiempo total (minutos) <input id="ed-minutos" type="number" inputmode="numeric" min="0" step="5" value="${esc(r.tiempo_minutos)}"></label>
          <label class="campo">Porciones <input id="ed-porciones" type="text" value="${esc(r.porciones)}"></label>
        </div>
        <h2>Ingredientes</h2>
        <div id="ed-ingredientes">${ingredientes}</div>
        <button type="button" class="boton secundario chico" data-accion="agregar-ingrediente">+ Ingrediente</button>
        <h2>Preparación</h2>
        <div id="ed-pasos">${pasos}</div>
        <button type="button" class="boton secundario chico" data-accion="agregar-paso">+ Paso</button>
        <label class="campo">Notas <textarea id="ed-notas" rows="3">${esc(r.notas)}</textarea></label>
        <label class="campo">Ingredientes principales <span class="opcional">(separados por comas, para filtrar)</span>
          <input id="ed-clave" type="text" value="${esc((r.ingredientes_clave || []).join(', '))}" placeholder="Ej. pollo, chile poblano">
        </label>
        <label class="campo">Etiquetas <span class="opcional">(separadas por comas)</span>
          <input id="ed-etiquetas" type="text" value="${esc((r.etiquetas || []).join(', '))}" placeholder="Ej. navidad, sin horno">
        </label>
        <label class="casilla"><input id="ed-lista" type="checkbox" ${r.estado === 'lista' ? 'checked' : ''}> Ya está pasada a texto</label>
        <button type="submit" class="boton principal grande">Guardar cambios</button>
      </form>
      <button class="boton peligro-suave" data-accion="borrar" data-id="${esc(r.id)}">Borrar receta</button>
    </div>`;
}

function pantallaAjustes() {
  const c = getConfig() || { repo: REPO_POR_DEFECTO, token: '', carpeta: CARPETA_POR_DEFECTO };
  return `
    <div class="hoja">
      <a class="volver" href="#/">‹ Volver</a>
      <h1>Ajustes</h1>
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
      <h2>Instalar la app</h2>
      ${estaInstalada() ? '<p class="ayuda">✅ Ya estás usando la app instalada.</p>' : `
        <p class="ayuda">Pon el Recetario en la pantalla de inicio para abrirlo como cualquier app.</p>
        <button class="boton principal" data-accion="instalar">📲 Instalar app</button>`}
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
    <div class="banner-instalar">
      <span class="banner-icono" aria-hidden="true">📲</span>
      <div class="banner-texto">
        <b>Instala el Recetario</b>
        <span>Ábrelo desde tu pantalla de inicio, como cualquier app.</span>
      </div>
      <button class="boton principal chico" data-accion="instalar">Instalar</button>
      <button class="banner-cerrar" data-accion="ocultar-banner" aria-label="No mostrar más">✕</button>
    </div>`;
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
        <li>Desliza hacia abajo y toca <b>“Agregar a inicio”</b> <span class="icono-paso">＋</span>.</li>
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
  location.hash = '#/';
  aviso('¡Receta guardada! Quedó como Pendiente.');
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
  const f = estado.filtros;
  const v = el.dataset.valor;
  const alternar = (set) => (set.has(v) ? set.delete(v) : set.add(v));
  if (accion.startsWith('f-')) {
    if (accion === 'f-categoria') alternar(f.categorias);
    else if (accion === 'f-ingrediente') alternar(f.ingredientes);
    else if (accion === 'f-etiqueta') alternar(f.etiquetas);
    else if (accion === 'f-tiempo') f.tiempo = f.tiempo === v ? '' : v;
    else if (accion === 'f-dificultad') f.dificultad = f.dificultad === v ? '' : v;
    else if (accion === 'f-pendientes') f.soloPendientes = !f.soloPendientes;
    renderManteniendoScroll();
  } else if (accion === 'limpiar-filtros') { limpiarFiltros(); renderManteniendoScroll(); }
  else if (accion === 'abrir-filtros') { estado.panelFiltros = true; render(); }
  else if (accion === 'cerrar-filtros') { estado.panelFiltros = false; render(); }
  else if (accion === 'todos-ingredientes') { estado.todosIngredientes = !estado.todosIngredientes; renderManteniendoScroll(); }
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

/** Vuelve a dibujar sin perder la posición (ni la del panel de filtros). */
function renderManteniendoScroll() {
  const y = window.scrollY;
  const panel = $('.panel-contenido')?.scrollTop || 0;
  render();
  window.scrollTo(0, y);
  const nuevo = $('.panel-contenido');
  if (nuevo) nuevo.scrollTop = panel;
}

document.addEventListener('change', (e) => {
  if (e.target.id === 'orden') { estado.orden = e.target.value; render(); return; }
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
  if (e.key === 'Escape' && estado.panelFiltros) { estado.panelFiltros = false; render(); }
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'editar') guardarEdicion(e.target);
  else if (e.target.id === 'ajustes') guardarAjustes(e.target);
});

window.addEventListener('hashchange', () => {
  estado.panelFiltros = false;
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

'use strict';
/* Gastos cuenta común — PWA sin dependencias (salvo SheetJS local para el .xlsx).
 * Los datos viven en IndexedDB del propio móvil. */

const APP_VERSION = '1.3.0';
const DB_NAME = 'gastos-cuenta-comun';
const DB_VERSION = 1;
const DIAS_AVISO_COPIA = 30;
const PAGADORES = ['Jose', 'Patricia'];

// ---------- Utilidades ----------
const $ = (sel) => document.querySelector(sel);
const fmtEuro = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
const fmtMes = new Intl.DateTimeFormat('es-ES', { month: 'long', year: 'numeric' });
const fmtFechaHora = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });

function hoyISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fechaCorta(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}
function nombreMes(ym) {
  const [y, m] = ym.split('-').map(Number);
  const s = fmtMes.format(new Date(y, m - 1, 1));
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const redondear2 = (n) => Math.round(n * 100) / 100;

/** Acepta "12,5", "12.50", "1.234,56", "1,234.56", "12 €". Devuelve número o NaN. */
function parseImporte(txt) {
  let s = String(txt).replace(/[€\s]/g, '');
  if (!s) return NaN;
  const ultComa = s.lastIndexOf(','), ultPunto = s.lastIndexOf('.');
  if (ultComa > -1 && ultPunto > -1) {
    const dec = ultComa > ultPunto ? ',' : '.';
    const miles = dec === ',' ? '.' : ',';
    s = s.split(miles).join('').replace(dec, '.');
  } else if (ultComa > -1) {
    s = s.replace(',', '.');
  }
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return redondear2(parseFloat(s));
}

function toast(msg, ms = 1600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('visible');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('visible'), ms);
}

// ---------- IndexedDB ----------
let dbPromise = null;
function abrirDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('gastos')) {
        const st = db.createObjectStore('gastos', { keyPath: 'id' });
        st.createIndex('fecha', 'fecha');
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); location.reload(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('La base de datos está bloqueada por otra pestaña.'));
  });
  return dbPromise;
}

/** Ejecuta fn dentro de una transacción y resuelve cuando la transacción se ha CONFIRMADO en disco. */
async function tx(stores, modo, fn) {
  const db = await abrirDB();
  return new Promise((resolve, reject) => {
    let t;
    try { t = db.transaction(stores, modo, { durability: 'strict' }); }
    catch { t = db.transaction(stores, modo); }
    let resultado;
    t.oncomplete = () => resolve(resultado);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transacción abortada'));
    const r = fn(t);
    if (r && 'onsuccess' in r) r.onsuccess = () => { resultado = r.result; };
  });
}

const db = {
  todos: () => tx('gastos', 'readonly', (t) => t.objectStore('gastos').getAll()),
  guardar: (g) => tx('gastos', 'readwrite', (t) => t.objectStore('gastos').put(g)),
  borrar: (id) => tx('gastos', 'readwrite', (t) => t.objectStore('gastos').delete(id)),
  getMeta: (k) => tx('meta', 'readonly', (t) => t.objectStore('meta').get(k)),
  setMeta: (k, v) => tx('meta', 'readwrite', (t) => t.objectStore('meta').put(v, k)),
  /** Inserta en bloque; los ids existentes se sobrescriben (nunca se duplican). Devuelve nº nuevos. */
  async importar(lista) {
    const existentes = new Set((await db.todos()).map((g) => g.id));
    await tx('gastos', 'readwrite', (t) => { const st = t.objectStore('gastos'); lista.forEach((g) => st.put(g)); });
    return lista.filter((g) => !existentes.has(g.id)).length;
  }
};

// ---------- Estado ----------
let gastos = []; // en memoria, ordenados por fecha desc, creado desc
const ordenar = (a, b) => (b.fecha.localeCompare(a.fecha)) || (b.creado - a.creado);

async function recargar() {
  gastos = (await db.todos()).sort(ordenar);
  pintarTodo();
}

// ---------- Pagador (opcional) ----------
function leerPagador() {
  const r = document.querySelector('input[name=pagador]:checked');
  return r && PAGADORES.includes(r.value) ? r.value : '';
}
function ponerPagador(pagador, recuperado) {
  document.querySelectorAll('input[name=pagador]').forEach((r) => { r.checked = r.value === (pagador || ''); });
  $('#recuperado').checked = !!recuperado;
  $('#fila-recuperado').hidden = !pagador;
}
/** Añade o quita los campos pagadoPor/recuperado según haya pagador. */
function conPagador(g, pagador, recuperado) {
  const { pagadoPor, recuperado: _r, ...resto } = g;
  return pagador ? { ...resto, pagadoPor: pagador, recuperado: !!recuperado } : resto;
}

// ---------- Alta ----------
function prepararAlta() {
  const form = $('#form-alta');
  const imp = $('#importe'), con = $('#concepto'), fec = $('#fecha');
  fec.value = hoyISO();
  document.querySelectorAll('input[name=pagador]').forEach((r) => r.addEventListener('change', () => {
    $('#fila-recuperado').hidden = !leerPagador();
  }));

  imp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); con.focus(); }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#error-alta');
    err.textContent = '';
    const importe = parseImporte(imp.value);
    const concepto = con.value.trim().replace(/\s+/g, ' ');
    const fecha = fec.value || hoyISO();
    if (!Number.isFinite(importe) || importe === 0) { err.textContent = 'Escribe un importe válido.'; imp.focus(); return; }
    if (!concepto) { err.textContent = 'Escribe un concepto.'; con.focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) { err.textContent = 'Fecha no válida.'; fec.focus(); return; }

    const original = editandoId && gastos.find((g) => g.id === editandoId);
    const pagador = leerPagador();
    const base = original
      ? { ...original, importe, concepto, fecha } // mismo id y fecha de creación
      : { id: uuid(), importe, concepto, fecha, creado: Date.now() };
    const gasto = conPagador(base, pagador, pagador && $('#recuperado').checked);
    const boton = form.querySelector('button[type=submit]');
    boton.disabled = true;
    try {
      await db.guardar(gasto); // resuelve sólo tras confirmarse la escritura
      gastos = gastos.filter((g) => g.id !== gasto.id);
      gastos.push(gasto); gastos.sort(ordenar);
      salirEdicion();
      imp.focus();
      toast(original ? 'Cambios guardados ✓' : 'Guardado ✓');
      pintarTodo();
    } catch (ex) {
      err.textContent = 'No se pudo guardar: ' + (ex && ex.message || ex);
    } finally {
      boton.disabled = false;
    }
  });
}

// ---------- Edición ----------
let editandoId = null;

function iniciarEdicion(id) {
  const g = gastos.find((x) => x.id === id);
  if (!g) return;
  editandoId = id;
  $('#importe').value = g.importe.toFixed(2).replace('.', ',');
  $('#concepto').value = g.concepto;
  $('#fecha').value = g.fecha;
  ponerPagador(g.pagadoPor, g.recuperado);
  $('#error-alta').textContent = '';
  $('#btn-guardar').textContent = 'Guardar cambios';
  $('#btn-cancelar-edicion').hidden = false;
  $('#aviso-edicion').hidden = false;
  irAVista('vista-alta');
  pintarTodo();
  $('#importe').focus();
}

function salirEdicion() {
  editandoId = null;
  $('#importe').value = ''; $('#concepto').value = ''; $('#fecha').value = hoyISO();
  ponerPagador('', false);
  $('#error-alta').textContent = '';
  $('#btn-guardar').textContent = 'Guardar';
  $('#btn-cancelar-edicion').hidden = true;
  $('#aviso-edicion').hidden = true;
}

function prepararEdicion() {
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.btn-editar');
    if (b) iniciarEdicion(b.dataset.id);
  });
  $('#btn-cancelar-edicion').addEventListener('click', () => { salirEdicion(); pintarTodo(); });
}

// ---------- Dictado ----------
function prepararDictado() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = $('#btn-dictar');
  if (!SR) return; // queda oculto: se usa el micro del teclado
  btn.hidden = false;
  let rec = null;
  btn.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new SR();
    rec.lang = 'es-ES';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    const input = $('#concepto');
    const previo = input.value ? input.value.trim() + ' ' : '';
    btn.classList.add('escuchando');
    rec.onresult = (ev) => {
      let txt = '';
      for (const r of ev.results) txt += r[0].transcript;
      txt = txt.trim();
      input.value = previo + (previo ? txt : txt.charAt(0).toUpperCase() + txt.slice(1));
    };
    rec.onerror = (ev) => { if (ev.error !== 'aborted' && ev.error !== 'no-speech') toast('Dictado no disponible: ' + ev.error, 2500); };
    rec.onend = () => { btn.classList.remove('escuchando'); rec = null; input.focus(); };
    try { rec.start(); } catch { btn.classList.remove('escuchando'); rec = null; }
  });
}

// ---------- Listados ----------
function mesesDisponibles() {
  const set = new Set(gastos.map((g) => g.fecha.slice(0, 7)));
  set.add(hoyISO().slice(0, 7));
  return [...set].sort().reverse();
}

function gastosDelPeriodo() {
  const sel = $('#sel-mes').value;
  return sel === 'todos' ? gastos : gastos.filter((g) => g.fecha.startsWith(sel));
}

function itemGasto(g) {
  const li = document.createElement('li');
  li.innerHTML = `<div class="info"><div class="concepto"></div><div class="fecha"></div></div>
    <div class="importe"></div><button type="button" class="btn-editar" aria-label="Editar">✎</button><button type="button" class="btn-borrar" aria-label="Borrar">🗑</button>`;
  li.querySelector('.btn-editar').dataset.id = g.id;
  if (g.id === editandoId) li.classList.add('editando');
  li.querySelector('.concepto').textContent = g.concepto;
  li.querySelector('.fecha').textContent = fechaCorta(g.fecha);
  li.querySelector('.importe').textContent = fmtEuro.format(g.importe);
  if (g.pagadoPor) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip-pagador' + (g.recuperado ? ' recuperado' : '');
    chip.dataset.id = g.id;
    chip.textContent = `${g.pagadoPor} · ${g.recuperado ? 'recuperado ✓' : 'pendiente'}`;
    chip.setAttribute('aria-label', `Pagado por ${g.pagadoPor}, ${g.recuperado ? 'recuperado' : 'pendiente de recuperar'}. Tocar para cambiar.`);
    li.querySelector('.info').appendChild(chip);
  }
  const b = li.querySelector('.btn-borrar');
  b.dataset.id = g.id;
  return li;
}

function pintarLista(ul, lista) {
  ul.replaceChildren(...lista.map(itemGasto));
}

function pintarSelectorMes() {
  const sel = $('#sel-mes');
  const actual = sel.value || hoyISO().slice(0, 7);
  const opts = mesesDisponibles().map((ym) => new Option(nombreMes(ym), ym));
  opts.push(new Option('Todos', 'todos'));
  sel.replaceChildren(...opts);
  sel.value = [...sel.options].some((o) => o.value === actual) ? actual : hoyISO().slice(0, 7);
}

function pintarTodo() {
  pintarLista($('#lista-ultimos'), gastos.slice(0, 5));
  pintarSelectorMes();
  const periodo = gastosDelPeriodo();
  pintarLista($('#lista-mes'), periodo);
  $('#vacio-mes').hidden = periodo.length > 0;
  $('#total-periodo').textContent = fmtEuro.format(redondear2(periodo.reduce((s, g) => s + g.importe, 0)));
  pintarPendientes(periodo);
  $('#st-num').textContent = String(gastos.length);
  pintarAvisoCopia();
}

function pintarPendientes(periodo) {
  const conPagadorEnPeriodo = periodo.some((g) => g.pagadoPor);
  $('#resumen-pendiente').hidden = !conPagadorEnPeriodo;
  const pendiente = (p) => redondear2(periodo.filter((g) => g.pagadoPor === p && !g.recuperado).reduce((s, g) => s + g.importe, 0));
  $('#pend-jose').textContent = fmtEuro.format(pendiente('Jose'));
  $('#pend-patricia').textContent = fmtEuro.format(pendiente('Patricia'));
}

// Tocar la etiqueta «Jose · pendiente» alterna el estado recuperado
function prepararRecuperado() {
  document.addEventListener('click', async (e) => {
    const chip = e.target.closest('.chip-pagador');
    if (!chip || chip.disabled) return;
    const original = gastos.find((g) => g.id === chip.dataset.id);
    if (!original || !original.pagadoPor) return;
    const gasto = { ...original, recuperado: !original.recuperado };
    chip.disabled = true;
    try {
      await db.guardar(gasto);
      gastos = gastos.map((g) => (g.id === gasto.id ? gasto : g));
      if (editandoId === gasto.id) $('#recuperado').checked = gasto.recuperado;
      pintarTodo();
      toast(gasto.recuperado ? `Recuperado por ${gasto.pagadoPor} ✓` : 'Marcado como pendiente');
    } catch (ex) {
      chip.disabled = false;
      toast('No se pudo guardar: ' + ex.message, 3000);
    }
  });
}

// Borrado con doble confirmación (toque → «¿Borrar?» → toque)
function prepararBorrado() {
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('.btn-borrar');
    if (!b) return;
    if (!b.classList.contains('confirmar')) {
      document.querySelectorAll('.btn-borrar.confirmar').forEach(desarmar);
      b.classList.add('confirmar');
      b.textContent = '¿Borrar?';
      b._t = setTimeout(() => desarmar(b), 3000);
      return;
    }
    clearTimeout(b._t);
    try {
      await db.borrar(b.dataset.id);
      gastos = gastos.filter((g) => g.id !== b.dataset.id);
      if (editandoId === b.dataset.id) salirEdicion();
      pintarTodo();
      toast('Borrado');
    } catch (ex) { toast('No se pudo borrar: ' + ex.message, 3000); }
  });
  function desarmar(b) { clearTimeout(b._t); b.classList.remove('confirmar'); b.textContent = '🗑'; }
}

// ---------- Descargas (Excel / copia) ----------
const esIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const esStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/** Entrega un archivo al usuario. En iPhone usa la hoja de compartir (Guardar en Archivos, Mail…).
 *  Devuelve true si se entregó. */
async function entregarArchivo(blob, nombre) {
  const file = new File([blob], nombre, { type: blob.type });
  if (esIOS && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: nombre }); return true; }
    catch (ex) { if (ex.name === 'AbortError') return false; /* si falla, probamos descarga */ }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nombre;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return true;
}

function serialExcel(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
}

async function exportarExcel() {
  if (typeof XLSX === 'undefined') { toast('No se ha cargado la librería de Excel', 3000); return; }
  const sel = $('#sel-mes').value;
  const lista = [...gastosDelPeriodo()].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.creado - b.creado);
  if (!lista.length) { toast('No hay gastos que exportar', 2500); return; }

  const ws = {};
  const cab = ['Fecha', 'Concepto', 'Importe', 'Pagado por', 'Recuperado'];
  cab.forEach((h, c) => { ws[XLSX.utils.encode_cell({ r: 0, c })] = { t: 's', v: h }; });
  lista.forEach((g, i) => {
    const r = i + 1;
    ws[XLSX.utils.encode_cell({ r, c: 0 })] = { t: 'n', v: serialExcel(g.fecha), z: 'dd/mm/yyyy' };
    ws[XLSX.utils.encode_cell({ r, c: 1 })] = { t: 's', v: g.concepto };
    ws[XLSX.utils.encode_cell({ r, c: 2 })] = { t: 'n', v: g.importe, z: '#,##0.00' };
    if (g.pagadoPor) {
      ws[XLSX.utils.encode_cell({ r, c: 3 })] = { t: 's', v: g.pagadoPor };
      ws[XLSX.utils.encode_cell({ r, c: 4 })] = { t: 's', v: g.recuperado ? 'Sí' : 'No' };
    }
  });
  const rTot = lista.length + 1;
  const total = redondear2(lista.reduce((s, g) => s + g.importe, 0));
  ws[XLSX.utils.encode_cell({ r: rTot, c: 1 })] = { t: 's', v: 'Total' };
  ws[XLSX.utils.encode_cell({ r: rTot, c: 2 })] = { t: 'n', v: total, f: `SUM(C2:C${rTot})`, z: '#,##0.00' };
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rTot, c: 4 } });
  ws['!cols'] = [{ wch: 12 }, { wch: 40 }, { wch: 12 }, { wch: 12 }, { wch: 11 }];

  const wb = XLSX.utils.book_new();
  const nombreHoja = sel === 'todos' ? 'Gastos' : nombreMes(sel).slice(0, 31);
  XLSX.utils.book_append_sheet(wb, ws, nombreHoja);
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const nombre = sel === 'todos' ? `gastos-cuenta-comun-todo-${hoyISO()}.xlsx` : `gastos-cuenta-comun-${sel}.xlsx`;
  if (await entregarArchivo(blob, nombre)) toast('Excel generado ✓');
}

async function copiaSeguridad() {
  const datos = {
    app: 'gastos-cuenta-comun',
    version: 1,
    exportado: new Date().toISOString(),
    gastos: [...gastos].sort((a, b) => a.creado - b.creado)
  };
  const blob = new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' });
  const ok = await entregarArchivo(blob, `copia-gastos-${hoyISO()}.json`);
  if (ok) {
    await db.setMeta('ultimaCopia', Date.now());
    await pintarEstado();
    toast('Copia de seguridad descargada ✓', 2200);
  }
}

function validarGasto(g) {
  return g && typeof g.id === 'string' && g.id &&
    typeof g.importe === 'number' && Number.isFinite(g.importe) &&
    typeof g.concepto === 'string' &&
    typeof g.fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(g.fecha) &&
    typeof g.creado === 'number' && Number.isFinite(g.creado);
}

async function restaurar(file) {
  let datos;
  try { datos = JSON.parse(await file.text()); }
  catch { toast('El archivo no es una copia válida', 3000); return; }
  const lista = Array.isArray(datos) ? datos : datos && datos.gastos;
  if (!Array.isArray(lista)) { toast('El archivo no contiene gastos', 3000); return; }
  const validos = lista.filter(validarGasto).map((g) => conPagador(
    { id: g.id, importe: g.importe, concepto: g.concepto, fecha: g.fecha, creado: g.creado },
    PAGADORES.includes(g.pagadoPor) ? g.pagadoPor : '',
    g.recuperado === true
  ));
  const invalidos = lista.length - validos.length;
  if (!confirm(`Se van a restaurar ${validos.length} gastos` +
    (invalidos ? ` (${invalidos} no válidos se ignorarán)` : '') +
    '. Los que ya existan no se duplicarán. ¿Continuar?')) return;
  try {
    const nuevos = await db.importar(validos);
    await recargar();
    toast(`Restaurado ✓ ${nuevos} nuevos, ${validos.length - nuevos} ya existían`, 3500);
  } catch (ex) { toast('Error al restaurar: ' + ex.message, 3500); }
}

// ---------- Persistencia / estado ----------
async function pedirPersistencia() {
  if (!navigator.storage || !navigator.storage.persist) return null;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return null; }
}

async function pintarEstado() {
  const el = $('#st-persist');
  let p = null;
  try { p = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null; } catch {}
  if (p === true) { el.textContent = 'Sí ✓'; el.className = 'ok'; }
  else if (p === false) { el.textContent = esIOS && esStandalone() ? 'App instalada' : 'No'; el.className = esIOS && esStandalone() ? 'ok' : 'mal'; }
  else { el.textContent = 'No disponible'; el.className = ''; }
  $('#btn-persist').hidden = p !== false || esIOS;

  const ult = await db.getMeta('ultimaCopia');
  $('#st-copia').textContent = ult ? fmtFechaHora.format(new Date(ult)) : 'Nunca';
  ultimaCopia = ult || null;
  pintarAvisoCopia();
}

let ultimaCopia = null;
function pintarAvisoCopia() {
  const aviso = $('#aviso-copia');
  if (!gastos.length) { aviso.hidden = true; return; }
  const dias = ultimaCopia ? Math.floor((Date.now() - ultimaCopia) / 86400000) : null;
  if (dias === null) {
    aviso.hidden = false;
    $('#aviso-copia-texto').textContent = 'Aún no has hecho ninguna copia de seguridad. ';
  } else if (dias > DIAS_AVISO_COPIA) {
    aviso.hidden = false;
    $('#aviso-copia-texto').textContent = `Hace ${dias} días de la última copia de seguridad. `;
  } else aviso.hidden = true;
}

// ---------- Navegación y acciones ----------
function irAVista(id) {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('activa', x.dataset.vista === id));
  document.querySelectorAll('.vista').forEach((v) => v.classList.toggle('activa', v.id === id));
  if (id === 'vista-ajustes') pintarEstado();
  window.scrollTo(0, 0);
}

function prepararNavegacion() {
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => irAVista(b.dataset.vista)));
  $('#sel-mes').addEventListener('change', pintarTodo);

  document.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-accion]');
    if (!a) return;
    const acc = a.dataset.accion;
    try {
      if (acc === 'excel') await exportarExcel();
      else if (acc === 'copia') await copiaSeguridad();
      else if (acc === 'restaurar') $('#input-restaurar').click();
      else if (acc === 'persist') { const ok = await pedirPersistencia(); toast(ok ? 'Almacenamiento persistente ✓' : 'El navegador no lo ha concedido', 2500); pintarEstado(); }
    } catch (ex) { toast('Error: ' + ex.message, 3000); }
  });
  $('#input-restaurar').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) await restaurar(f);
  });
}

// ---------- Arranque ----------
async function iniciar() {
  $('#st-version').textContent = 'Versión ' + APP_VERSION;
  if (esIOS && !esStandalone()) $('#aviso-ios').hidden = false;

  prepararAlta();
  prepararDictado();
  prepararBorrado();
  prepararEdicion();
  prepararRecuperado();
  prepararNavegacion();

  pedirPersistencia().then(pintarEstado);

  try {
    await recargar();
    await pintarEstado();
  } catch (ex) {
    $('#error-alta').textContent = 'No se puede abrir la base de datos: ' + ex.message;
  }

  const reg = await registrarSW();

  // Al volver a primer plano: la fecha por defecto pasa a ser hoy y se busca versión nueva.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      const f = $('#fecha');
      if (!$('#importe').value && !$('#concepto').value && !editandoId) f.value = hoyISO();
      if (reg) reg.update().catch(() => {});
    }
  });
}

// ---------- Actualizaciones ----------
/* Flujo: el SW nuevo se descarga en segundo plano y queda «en espera».
 * Se muestra el aviso; al pulsar «Actualizar» se activa y la página se recarga.
 * Si no se pulsa, la versión nueva entra igualmente la próxima vez que se abra la app en frío. */
async function registrarSW() {
  if (!('serviceWorker' in navigator)) return null;
  let reg;
  try { reg = await navigator.serviceWorker.register('sw.js'); }
  catch (ex) { console.warn('SW no registrado', ex); return null; }

  const avisar = () => { if (reg.waiting && navigator.serviceWorker.controller) $('#aviso-actualizacion').hidden = false; };
  avisar();
  reg.addEventListener('updatefound', () => {
    const nuevo = reg.installing;
    if (nuevo) nuevo.addEventListener('statechange', () => { if (nuevo.state === 'installed') avisar(); });
  });

  let recargando = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (pidioActualizar && !recargando) { recargando = true; location.reload(); }
  });
  $('#btn-actualizar').addEventListener('click', () => {
    const aMedias = $('#importe').value || $('#concepto').value || editandoId;
    if (aMedias && !confirm('Tienes un gasto a medio escribir y se perderá. ¿Actualizar igualmente?')) return;
    if (!reg.waiting) { location.reload(); return; }
    pidioActualizar = true;
    reg.waiting.postMessage('ACTUALIZAR');
  });
  return reg;
}
let pidioActualizar = false;

iniciar();

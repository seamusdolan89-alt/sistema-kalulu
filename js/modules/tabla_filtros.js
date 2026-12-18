/**
 * tabla_filtros.js — Filtro y orden por columna, al estilo Excel, para tablas de informes.
 *
 * Cada columna: { key, label, tipo: 'texto'|'num'|'fecha', val(fila) → valor crudo o null,
 * txt(fila) → texto que se ve en la lista de valores }.
 * Estado (lo guarda la pantalla): { filtros: { key: Set<texto> }, orden: { key, dir: 1|-1 } | null }.
 * Los vacíos ("Nunca", "—") quedan siempre al final al ordenar, como en Excel.
 */
const SGA_TablaFiltros = (() => {
  'use strict';

  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const norm = s => window.SGA_Utils.sinTildes(String(s ?? '')).toLowerCase();
  const vacio = v => v === null || v === undefined || v === '';

  const ETIQUETAS_ORDEN = {
    texto: ['A → Z', 'Z → A'],
    num:   ['De menor a mayor', 'De mayor a menor'],
    fecha: ['De más vieja a más nueva', 'De más nueva a más vieja'],
  };

  function comparar(a, b, dir) {
    if (vacio(a) || vacio(b)) return vacio(a) - vacio(b);
    const r = typeof a === 'number' && typeof b === 'number' ? a - b
      : String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' });
    return r * dir;
  }

  const pasa = (fila, columnas, filtros, salvo) => columnas.every(c =>
    c.key === salvo || !filtros[c.key] || filtros[c.key].has(c.txt(fila)));

  /** Filas filtradas y ordenadas. No modifica el arreglo original. */
  function aplicar(filas, columnas, estado) {
    const res = filas.filter(f => pasa(f, columnas, estado.filtros));
    const col = estado.orden && columnas.find(c => c.key === estado.orden.key);
    if (col) res.sort((a, b) => comparar(col.val(a), col.val(b), estado.orden.dir));
    return res;
  }

  let cerrarAbierto = null;
  const cerrar = () => { if (cerrarAbierto) cerrarAbierto(); };

  /**
   * Menú de una columna, colgado de `ancla`. La lista muestra los valores presentes según los
   * filtros de las OTRAS columnas. alCambiar() se llama cuando cambia el estado.
   */
  function abrirMenu({ ancla, columna, columnas, filas, estado, alCambiar }) {
    cerrar();
    const valores = new Map();   // texto → { val, n }
    filas.filter(f => pasa(f, columnas, estado.filtros, columna.key)).forEach(f => {
      const t = columna.txt(f);
      const v = valores.get(t);
      if (v) v.n++; else valores.set(t, { val: columna.val(f), n: 1 });
    });
    const lista = [...valores.entries()].sort((a, b) => comparar(a[1].val, b[1].val, 1));
    const actual = estado.filtros[columna.key];
    const [asc, desc] = ETIQUETAS_ORDEN[columna.tipo] || ETIQUETAS_ORDEN.texto;
    const marcaOrden = dir => estado.orden?.key === columna.key && estado.orden.dir === dir ? '✓ ' : '';

    const menu = document.createElement('div');
    menu.id = 'sga-filtro-menu';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', `Filtrar ${columna.label}`);
    menu.style.cssText = 'position:fixed;z-index:3000;width:260px;background:#fff;color:#1a2e4a;border:1px solid #c5ced9;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:8px;font-size:13px';
    const item = 'display:block;width:100%;text-align:left;background:none;border:0;padding:5px 6px;cursor:pointer;color:inherit;font:inherit';
    menu.innerHTML = `
      <button type="button" data-f="asc"  style="${item}">${marcaOrden(1)}↑ ${asc}</button>
      <button type="button" data-f="desc" style="${item}">${marcaOrden(-1)}↓ ${desc}</button>
      <hr style="border:0;border-top:1px solid #e0e6ee;margin:6px 0">
      <input type="search" data-f="buscar" placeholder="Buscar..." aria-label="Buscar valores"
             style="width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #c5ced9;border-radius:5px">
      <label style="display:flex;gap:6px;align-items:center;padding:6px 6px 2px;font-weight:600;cursor:pointer">
        <input type="checkbox" data-f="todos" style="width:auto"> (Seleccionar todo)</label>
      <div data-f="lista" style="max-height:220px;overflow:auto;padding:0 6px">
        ${lista.map(([t, v]) => `<label style="display:flex;gap:6px;align-items:center;padding:2px 0;cursor:pointer">
          <input type="checkbox" value="${esc(t)}" ${!actual || actual.has(t) ? 'checked' : ''} style="width:auto;flex:none">
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t)}</span>
          <span style="color:#8090a0">${v.n}</span></label>`).join('')}
      </div>
      <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px">
        <button type="button" data-f="limpiar" class="btn btn-sm">Quitar filtro</button>
        <button type="button" data-f="aplicar" class="btn btn-sm" style="background:#1565c0;color:#fff">Aplicar</button>
      </div>`;
    document.body.appendChild(menu);

    const r = ancla.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8))}px`;

    const q = s => menu.querySelector(`[data-f="${s}"]`);
    const casillas = [...q('lista').querySelectorAll('input')];
    const visibles = () => casillas.filter(c => c.parentElement.style.display !== 'none');
    const refrescarTodos = () => {
      const v = visibles();
      q('todos').checked = v.length > 0 && v.every(c => c.checked);
    };
    refrescarTodos();

    const terminar = () => { cerrar(); alCambiar(); };
    const aplicarSeleccion = () => {
      // Con una búsqueda escrita, como en Excel: queda solo lo que se ve y está tildado.
      const base = q('buscar').value.trim() ? visibles() : casillas;
      const elegidos = base.filter(c => c.checked).map(c => c.value);
      if (!elegidos.length) return;
      if (elegidos.length === casillas.length) delete estado.filtros[columna.key];
      else estado.filtros[columna.key] = new Set(elegidos);
      terminar();
    };

    q('asc').addEventListener('click', () => { estado.orden = { key: columna.key, dir: 1 }; terminar(); });
    q('desc').addEventListener('click', () => { estado.orden = { key: columna.key, dir: -1 }; terminar(); });
    q('limpiar').addEventListener('click', () => { delete estado.filtros[columna.key]; terminar(); });
    q('aplicar').addEventListener('click', aplicarSeleccion);
    q('todos').addEventListener('change', e => visibles().forEach(c => { c.checked = e.target.checked; }));
    q('lista').addEventListener('change', refrescarTodos);
    q('buscar').addEventListener('input', e => {
      const texto = norm(e.target.value.trim());
      casillas.forEach(c => { c.parentElement.style.display = norm(c.value).includes(texto) ? 'flex' : 'none'; });
      refrescarTodos();
    });

    const tecla = e => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); cerrar(); }
      else if (e.key === 'Enter' && menu.contains(e.target) && e.target.tagName !== 'BUTTON') { e.preventDefault(); aplicarSeleccion(); }
    };
    const afuera = e => { if (!menu.contains(e.target)) cerrar(); };
    window.addEventListener('keydown', tecla, true);
    document.addEventListener('mousedown', afuera, true);
    cerrarAbierto = () => {
      window.removeEventListener('keydown', tecla, true);
      document.removeEventListener('mousedown', afuera, true);
      menu.remove();
      cerrarAbierto = null;
    };
    q('buscar').focus();
  }

  return { aplicar, abrirMenu, cerrar };
})();

export default SGA_TablaFiltros;

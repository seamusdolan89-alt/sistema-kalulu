/**
 * codigos_proveedor.js — Código interno de cada proveedor para cada producto propio.
 *
 * Tabla producto_codigo_proveedor, clave (proveedor_id, codigo) → producto_id.
 * Reglas:
 *  - Un producto puede tener un código distinto con cada proveedor que lo vende.
 *  - Cargado desde las pantallas, queda UN código por producto y proveedor (el que se escribe
 *    reemplaza al anterior). El aprendizaje por foto de factura puede sumar otro (aprender()).
 *  - Desvincular NO borra la fila: queda con producto_id NULL. La tabla tiene clave compuesta y
 *    no tiene marcas de borrado; así el desvínculo viaja por el sync normal y no resucita.
 *  - El código es TEXTO: los ceros de adelante importan ("0002" no es "2").
 *  - Nada se vincula solo por el nombre: las sugerencias de la lista las elige el usuario.
 */
import Buscador from './buscador_productos.js?v=4';
import ListaPrecios from './lista_precios_proveedor.js';

const CodigosProveedor = (() => {
  'use strict';

  const db = () => window.SGA_DB;
  const U = () => window.SGA_Utils;
  const ahora = () => new Date().toISOString();
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const limpiar = (codigo) => String(codigo ?? '').trim();

  // ── Motor ───────────────────────────────────────────────────────────────────

  /** Códigos vigentes de un producto con un proveedor (el más nuevo primero). */
  function filasDe(provId, prodId) {
    return db().query(
      `SELECT codigo, unidades_por_precio FROM producto_codigo_proveedor
       WHERE proveedor_id = ? AND producto_id = ? ORDER BY updated_at DESC`,
      [provId, prodId]) || [];
  }

  const codigoDe = (provId, prodId) => (provId && prodId ? filasDe(provId, prodId)[0] || null : null);

  /** Producto que tiene ese código con ese proveedor (sin distinguir mayúsculas). */
  function duenioDe(provId, codigo) {
    return db().query(
      `SELECT pcp.codigo, pcp.producto_id, p.nombre FROM producto_codigo_proveedor pcp
       JOIN productos p ON p.id = pcp.producto_id
       WHERE pcp.proveedor_id = ? AND lower(pcp.codigo) = lower(?) LIMIT 1`,
      [provId, limpiar(codigo)])[0] || null;
  }

  /** Todos los vínculos de un producto, para mostrar en su ficha. */
  function codigosDeProducto(prodId) {
    return db().query(
      `SELECT pcp.proveedor_id, pr.razon_social AS proveedor, pcp.codigo, pcp.unidades_por_precio
       FROM producto_codigo_proveedor pcp
       LEFT JOIN proveedores pr ON pr.id = pcp.proveedor_id
       WHERE pcp.producto_id = ? ORDER BY pr.razon_social COLLATE NOCASE, pcp.codigo`,
      [prodId]) || [];
  }

  function guardarFila(provId, codigo, prodId, unidades) {
    db().run(
      `INSERT OR REPLACE INTO producto_codigo_proveedor
         (proveedor_id, codigo, producto_id, unidades_por_precio, sync_status, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [provId, codigo, prodId, unidades > 0 ? unidades : 1, ahora()]);
  }

  function soltarCodigo(provId, codigo) {
    db().run(
      `UPDATE producto_codigo_proveedor SET producto_id = NULL, sync_status = 'pending', updated_at = ?
       WHERE proveedor_id = ? AND codigo = ?`, [ahora(), provId, codigo]);
  }

  function enviar() { window.SGA_Sync?.pushPending?.(); }

  /** Deja `codigo` como EL código del producto con ese proveedor. Vacío = desvincular. */
  function asignar(provId, prodId, codigo, { unidades } = {}) {
    let nuevo = limpiar(codigo);
    const previas = filasDe(provId, prodId);
    const u = unidades ?? previas[0]?.unidades_por_precio ?? 1;
    // Si el código ya existe con otras mayúsculas, se reusa esa fila (no se duplica)
    const existente = nuevo && db().query(
      `SELECT codigo FROM producto_codigo_proveedor WHERE proveedor_id = ? AND lower(codigo) = lower(?) LIMIT 1`,
      [provId, nuevo])[0];
    if (existente) nuevo = existente.codigo;
    previas.filter(f => f.codigo !== nuevo).forEach(f => soltarCodigo(provId, f.codigo));
    if (nuevo) guardarFila(provId, nuevo, prodId, u);
    enviar();
    return nuevo;
  }

  /** Aprendizaje por compra con foto: suma el vínculo sin tocar los otros códigos del producto. */
  function aprender(provId, codigo, prodId) {
    const c = limpiar(codigo);
    if (!provId || !c || !prodId) return;
    const fila = db().query(
      `SELECT unidades_por_precio FROM producto_codigo_proveedor WHERE proveedor_id = ? AND codigo = ?`, [provId, c])[0];
    guardarFila(provId, c, prodId, fila?.unidades_por_precio ?? 1);
  }

  function setUnidades(provId, prodId, unidades) {
    const fila = codigoDe(provId, prodId);
    if (!fila) return false;
    guardarFila(provId, fila.codigo, prodId, parseFloat(unidades) || 1);
    enviar();
    return true;
  }

  /**
   * Igual que asignar() pero preguntando antes de sacarle el código a otro producto.
   * @returns {boolean} false si el usuario canceló (no se escribió nada).
   */
  function asignarConAviso(provId, prodId, codigo, prodNombre, opts) {
    const duenio = limpiar(codigo) && duenioDe(provId, codigo);
    if (duenio && duenio.producto_id !== prodId && !confirm(
      `El código "${duenio.codigo}" ya está asignado a "${duenio.nombre}" para este proveedor.\n\n` +
      `¿Pasarlo a "${prodNombre}"? "${duenio.nombre}" se queda sin código.`)) return false;
    asignar(provId, prodId, codigo, opts);
    return true;
  }

  /**
   * Productos de un proveedor: los que lo tienen como principal o alternativo, los que alguna
   * vez se le compraron y los que ya tienen un código suyo.
   */
  function productosDelProveedor(provId, extras = []) {
    const marcas = extras.length ? extras.map(() => '?').join(',') : 'NULL';
    return db().query(`
      WITH comprados AS (
        SELECT DISTINCT ci.producto_id AS id FROM compra_items ci
        JOIN compras c ON c.id = ci.compra_id WHERE c.proveedor_id = ?
      ),
      vinculados AS (
        SELECT DISTINCT producto_id AS id FROM producto_codigo_proveedor
        WHERE proveedor_id = ? AND producto_id IS NOT NULL
      )
      SELECT p.id, p.nombre, p.costo,
             (SELECT codigo FROM codigos_barras WHERE producto_id = p.id
               ORDER BY es_principal DESC LIMIT 1) AS codigo_propio,
             CASE WHEN p.proveedor_principal_id = ? THEN 'Principal'
                  WHEN p.proveedor_alternativo_id = ? THEN 'Alternativo'
                  WHEN p.id IN (SELECT id FROM comprados) THEN 'Comprado'
                  ELSE 'Agregado' END AS relacion
      FROM productos p
      WHERE (p.activo = 1 AND (p.proveedor_principal_id = ? OR p.proveedor_alternativo_id = ?
              OR p.id IN (SELECT id FROM comprados) OR p.id IN (${marcas})))
         OR p.id IN (SELECT id FROM vinculados)
      ORDER BY p.nombre COLLATE NOCASE
    `, [provId, provId, provId, provId, provId, provId, ...extras]) || [];
  }

  // ── Lista del proveedor (Excel) como ayuda para elegir ──────────────────────

  const norm = (s) => U().sinTildes(String(s ?? '')).toLowerCase();
  const palabras = (s) => norm(s)
    .replace(/(\d)([a-zñ])/g, '$1 $2').replace(/([a-zñ])(\d)/g, '$1 $2')
    .split(/[^a-z0-9ñ]+/).filter(w => w.length > 1 || /\d/.test(w));

  function numero(v) {
    if (typeof v === 'number') return v;
    let s = String(v ?? '').replace(/[$\s]/g, '');
    if (!s) return null;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  // El código se toma como texto: "0002" con formato de ceros se conserva tal como se ve
  function textoCodigo(crudo, formateado) {
    const f = limpiar(formateado);
    if (typeof crudo !== 'number') return limpiar(crudo);
    return /^0\d+$/.test(f) ? f : String(crudo);
  }

  /**
   * Lee las filas de una planilla (matrices con y sin formato) y ubica solas las columnas.
   * @returns {{items: Array<{codigo, descripcion, precios: Array<{titulo, valor}>}>}}
   */
  function interpretarPlanilla(crudas, formateadas) {
    const esCodigo = (h) => /(^|[\s.])c[oó]d/.test(h) && !/barra/.test(h);
    let cab = -1, iCod = -1, iDesc = -1, titulos = [];
    for (let i = 0; i < Math.min(formateadas.length, 40); i++) {
      const h = (formateadas[i] || []).map(c => limpiar(c).toLowerCase());
      const c = h.findIndex(esCodigo);
      if (c < 0) continue;
      const d = [/nombre/, /descrip/, /art[ií]culo/, /producto/]
        .map(re => h.findIndex((x, j) => j !== c && re.test(x))).find(j => j >= 0);
      if (d === undefined) continue;
      cab = i; iCod = c; iDesc = d; titulos = (formateadas[i] || []).map(limpiar);
      break;
    }
    if (cab < 0) throw new Error('No encontré las columnas de código y descripción en la planilla.');
    const iPrecios = titulos.map((t, j) => (/precio|neto|costo/i.test(t) ? j : -1)).filter(j => j >= 0);
    const items = [];
    for (let i = cab + 1; i < crudas.length; i++) {
      const codigo = textoCodigo(crudas[i]?.[iCod], formateadas[i]?.[iCod]);
      const descripcion = limpiar(formateadas[i]?.[iDesc]);
      if (!codigo || !descripcion) continue;
      items.push({
        codigo, descripcion,
        precios: iPrecios.map(j => ({ titulo: titulos[j], valor: numero(crudas[i][j]) }))
          .filter(p => p.valor != null),
      });
    }
    return { items: items.map(it => ({ ...it, palabras: palabras(it.descripcion) })) };
  }

  async function leerArchivo(file) {
    if (!window.XLSX) throw new Error('Librería XLSX no disponible.');
    const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array', cellNF: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const opc = { header: 1, defval: '', blankrows: false };
    return interpretarPlanilla(
      window.XLSX.utils.sheet_to_json(ws, { ...opc, raw: true }),
      window.XLSX.utils.sheet_to_json(ws, { ...opc, raw: false }));
  }

  /** Sin texto: los más parecidos al nombre del producto. Con texto: los que lo contienen. */
  function sugerir(items, nombreProducto, texto = '', limite = 15) {
    const q = norm(texto).trim();
    if (q) {
      const partes = q.split(/\s+/);
      return items.filter(it => {
        const donde = `${norm(it.codigo)} ${norm(it.descripcion)}`;
        return partes.every(p => donde.includes(p));
      }).slice(0, limite);
    }
    const mias = palabras(nombreProducto);
    return items.map(it => {
      let puntos = 0, nombre = false;   // coincidir solo en el gramaje no sugiere nada
      mias.forEach(m => {
        const letras = !/\d/.test(m) && m.length >= 3;
        if (it.palabras.includes(m)) { puntos += /\d/.test(m) ? 1.5 : 1; nombre = nombre || letras; }
        else if (m.length >= 4 && it.palabras.some(w => w.startsWith(m) || (w.length >= 4 && m.startsWith(w)))) {
          puntos += 0.7;
          nombre = nombre || letras;
        }
      });
      return { it, puntos: nombre ? puntos / Math.sqrt(it.palabras.length || 1) : 0 };
    }).filter(x => x.puntos > 0.4).sort((a, b) => b.puntos - a.puntos).slice(0, limite).map(x => x.it);
  }

  // ── Pantalla (Informes → Códigos de Proveedor) ──────────────────────────────

  const vista = { provId: '', soloFaltan: false, texto: '', extras: [] };
  const listas = new Map();   // provId -> { nombre, items }  (en memoria: no se guarda)

  const proveedores = () => db().query(
    `SELECT id, razon_social FROM proveedores ORDER BY razon_social COLLATE NOCASE`) || [];

  const puedeEditar = () => !!window.SGA_Permisos?.can('can_editar_productos');

  function filasVisibles(todas) {
    const ids = vista.texto.trim()
      ? new Set(Buscador.idsQueCoinciden(vista.texto, { incluirInactivos: true })) : null;
    return todas.filter(f => (!ids || ids.has(f.id)) && (!vista.soloFaltan || !f.pcp));
  }

  function conCodigos(provId) {
    return productosDelProveedor(provId, vista.extras).map(p => {
      const filas = filasDe(provId, p.id);
      return { ...p, pcp: filas[0] || null, otros: filas.slice(1).map(f => f.codigo) };
    });
  }

  function montar(cont, { sucursalId } = {}) {
    if (!vista.provId) {
      cont.innerHTML = `<div class="inf-empty-state"><p>Elegí un proveedor arriba y tocá "Generar".</p></div>`;
      return;
    }
    const prov = proveedores().find(p => p.id === vista.provId);
    const editable = puedeEditar();
    const lista = listas.get(vista.provId);
    cont.innerHTML = `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Códigos de Proveedor — ${esc(prov?.razon_social || '')}</h3>
          <span class="inf-periodo" id="cp-contador"></span>
        </div>
        <div class="inf-export-btns">
          ${lista && editable && window.SGA_Permisos?.can('can_ver_costos')
            ? '<button type="button" class="btn btn-sm btn-primary" id="cp-actualizar">💲 Actualizar costos con esta lista</button>' : ''}
          <label class="btn btn-sm" style="cursor:pointer">↑ Subir lista del proveedor (Excel)
            <input type="file" id="cp-archivo" accept=".xls,.xlsx,.csv" style="display:none"></label>
        </div>
      </div>
      <div style="padding:0 20px 8px;font-size:12px;color:#667" id="cp-lista-info">${lista
        ? `Lista cargada: <strong>${esc(lista.nombre)}</strong> (${lista.items.length} artículos). Usá 🔎 en cada producto para elegir su código.`
        : 'Escribí el código de cada producto (Enter pasa al siguiente). Si tenés la lista del proveedor en Excel, subila para elegirlos de ahí.'}</div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;padding:0 20px 10px">
        <input type="text" id="cp-filtro" class="inf-select" style="min-width:220px" placeholder="Filtrar esta lista…" value="${esc(vista.texto)}">
        <label style="font-size:13px"><input type="checkbox" id="cp-faltan"${vista.soloFaltan ? ' checked' : ''}> Solo los que faltan</label>
        ${editable ? `<div style="position:relative;min-width:280px">
          <input type="text" id="cp-agregar" class="inf-select" style="width:100%" placeholder="+ Agregar otro producto a este proveedor…" autocomplete="off">
          <div id="cp-agregar-dd" style="display:none;position:absolute;z-index:20;left:0;right:0;max-height:260px;overflow-y:auto;background:#fff;border:1px solid #ddd;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.15)"></div>
        </div>` : '<span class="text-muted" style="font-size:12px">Sin permiso para modificar productos: solo lectura.</span>'}
      </div>
      <div id="cp-tabla"></div>`;

    const contador = () => {
      const todas = conCodigos(vista.provId);
      const con = todas.filter(f => f.pcp).length;
      cont.querySelector('#cp-contador').textContent = `${con} de ${todas.length} productos con código`;
    };

    const pintarEstado = (tr) => {
      const filas = filasDe(vista.provId, tr.dataset.id);
      tr.querySelector('.cp-codigo').value = filas[0]?.codigo || '';
      const u = tr.querySelector('.cp-unid');
      u.value = filas[0]?.unidades_por_precio ?? 1;
      u.disabled = !editable || !filas.length;
      tr.querySelector('.cp-otros').textContent = filas.length > 1 ? `también: ${filas.slice(1).map(f => f.codigo).join(', ')}` : '';
      tr.querySelector('.cp-ok').textContent = filas.length ? '✓' : '';
    };
    // Mover un código de un producto a otro cambia dos filas: se refrescan todas
    const refrescar = () => { cont.querySelectorAll('tr[data-id]').forEach(pintarEstado); contador(); };

    const guardarCodigo = (tr, codigo, opts) => {
      const antes = codigoDe(vista.provId, tr.dataset.id)?.codigo || '';
      if (limpiar(codigo) === antes && !opts) return true;
      const hecho = asignarConAviso(vista.provId, tr.dataset.id, codigo, tr.dataset.nombre, opts);
      refrescar();
      return hecho;
    };

    function pintarTabla() {
      const filas = filasVisibles(conCodigos(vista.provId));
      const tabla = cont.querySelector('#cp-tabla');
      tabla.innerHTML = !filas.length
        ? `<div class="inf-empty-state"><p>No hay productos para mostrar.</p></div>`
        : `<div class="inf-table-wrap"><table class="inf-table">
          <thead><tr><th>Mi código</th><th>Descripción</th><th>Relación</th><th class="num">Costo actual</th>
            <th>Código del proveedor</th><th title="Cuántas unidades tuyas cubre el precio del proveedor (1 si es por unidad)">Unid. por precio</th></tr></thead>
          <tbody>${filas.map(f => `
            <tr data-id="${esc(f.id)}" data-nombre="${esc(f.nombre)}">
              <td class="mono">${esc(f.codigo_propio || '—')}</td>
              <td>${esc(f.nombre)}</td>
              <td class="text-muted">${f.relacion}</td>
              <td class="num">${U().formatCurrency(f.costo || 0)}</td>
              <td><div style="display:flex;gap:6px;align-items:center">
                <input type="text" class="cp-codigo inf-select" style="width:170px;min-width:0" autocomplete="off"
                  aria-label="Código del proveedor para ${esc(f.nombre)}"${editable ? '' : ' disabled'}>
                ${lista && editable ? '<button type="button" class="btn btn-sm cp-buscar" title="Elegir de la lista del proveedor" aria-label="Elegir de la lista del proveedor">🔎</button>' : ''}
                <span class="cp-ok" style="color:#15803d;font-weight:700;width:12px"></span>
              </div><div class="cp-otros text-muted" style="font-size:11px"></div></td>
              <td><input type="number" min="0" step="any" class="cp-unid inf-select" style="width:80px;min-width:0"
                  aria-label="Unidades por precio de ${esc(f.nombre)}"></td>
            </tr>`).join('')}
          </tbody></table></div>`;
      tabla.querySelectorAll('tr[data-id]').forEach(tr => {
        pintarEstado(tr);
        const input = tr.querySelector('.cp-codigo');
        input.addEventListener('change', () => guardarCodigo(tr, input.value));
        input.addEventListener('keydown', e => {
          if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          if (!guardarCodigo(tr, input.value)) return;
          const todos = [...tabla.querySelectorAll('.cp-codigo')];
          const sig = todos[todos.indexOf(input) + (e.key === 'ArrowUp' ? -1 : 1)];
          if (sig) { sig.focus(); sig.select(); }
        });
        tr.querySelector('.cp-unid').addEventListener('change', e => {
          setUnidades(vista.provId, tr.dataset.id, e.target.value);
          pintarEstado(tr);
        });
        tr.querySelector('.cp-buscar')?.addEventListener('click', () =>
          elegirDeLista(lista, tr.dataset.nombre, (item) => guardarCodigo(tr, item.codigo, {})));
      });
      contador();
    }

    cont.querySelector('#cp-actualizar')?.addEventListener('click', () => ListaPrecios.montar(cont, {
      provId: vista.provId, provNombre: prov?.razon_social || '', lista,
      volver: () => montar(cont, { sucursalId }),
    }));
    cont.querySelector('#cp-filtro').addEventListener('input', e => { vista.texto = e.target.value; pintarTabla(); });
    cont.querySelector('#cp-faltan').addEventListener('change', e => { vista.soloFaltan = e.target.checked; pintarTabla(); });
    cont.querySelector('#cp-archivo').addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const leida = await leerArchivo(file);
        if (!leida.items.length) throw new Error('La planilla no tiene artículos con código.');
        listas.set(vista.provId, { nombre: file.name, items: leida.items });
        montar(cont, { sucursalId });
      } catch (err) {
        alert(`No se pudo leer la lista: ${err.message}`);
        e.target.value = '';
      }
    });

    const agregar = cont.querySelector('#cp-agregar');
    if (agregar) {
      const dd = cont.querySelector('#cp-agregar-dd');
      const nav = Buscador.attachDropdownKeyboard(agregar, { getItems: () => dd.querySelectorAll('.sri') });
      agregar.addEventListener('input', () => {
        nav.reset();
        const ya = conCodigos(vista.provId).map(f => f.id);
        Buscador.pintarDropdown(dd, Buscador.porTexto(agregar.value, { sucursalId, limite: 12, excluir: ya }), (p) => {
          vista.extras.push(p.id);
          vista.texto = ''; vista.soloFaltan = false;
          montar(cont, { sucursalId });
          const input = [...cont.querySelectorAll('tr[data-id]')].find(tr => tr.dataset.id === p.id)?.querySelector('.cp-codigo');
          input?.scrollIntoView({ block: 'center' });
          input?.focus();
        });
      });
    }
    pintarTabla();
  }

  /** Ventana para elegir el artículo de la lista del proveedor que corresponde a un producto. */
  function elegirDeLista(lista, nombreProducto, alElegir) {
    const overlay = document.createElement('div');
    overlay.id = 'cp-elegir';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    overlay.innerHTML = `
      <div role="dialog" aria-label="Elegir artículo del proveedor" style="background:#fff;border-radius:12px;max-width:680px;width:100%;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.3)">
        <div style="padding:14px 20px;border-bottom:1px solid #eee">
          <div style="font-weight:700">${esc(nombreProducto)}</div>
          <div style="font-size:12px;color:#667">Elegí cuál es en la lista del proveedor. Arriba, los más parecidos.</div>
          <input type="text" id="cp-elegir-q" class="input-full" style="margin-top:8px;width:100%" placeholder="Buscar en la lista por descripción o código…" autocomplete="off">
        </div>
        <div id="cp-elegir-res" style="overflow-y:auto;overscroll-behavior:contain;min-height:120px"></div>
        <div style="padding:10px 20px;border-top:1px solid #eee;display:flex;justify-content:flex-end">
          <button type="button" class="btn btn-sm" id="cp-elegir-cancelar">Cancelar</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const q = overlay.querySelector('#cp-elegir-q');
    const res = overlay.querySelector('#cp-elegir-res');
    let marcado = -1, actuales = [];

    const cerrar = () => { document.removeEventListener('keydown', tecla, true); overlay.remove(); };
    const elegir = (it) => { cerrar(); alElegir(it); };
    const marcar = (n) => {
      const els = res.querySelectorAll('.cp-item');
      marcado = Math.max(0, Math.min(n, els.length - 1));
      els.forEach((el, i) => { el.style.background = i === marcado ? 'var(--color-primary-light, #e0ecff)' : ''; });
      els[marcado]?.scrollIntoView({ block: 'nearest' });
    };
    const tecla = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); marcar(marcado + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); marcar(marcado - 1); }
      else if (e.key === 'Enter' && actuales[marcado]) { e.preventDefault(); e.stopPropagation(); elegir(actuales[marcado]); }
    };
    const pintar = () => {
      marcado = -1;
      actuales = sugerir(lista.items, nombreProducto, q.value);
      res.innerHTML = !actuales.length
        ? '<p style="padding:16px 20px;color:#667">Sin coincidencias. Probá buscando con otras palabras.</p>'
        : actuales.map((it, i) => {
          const duenio = duenioDe(vista.provId, it.codigo);
          return `<div class="cp-item" data-i="${i}" style="display:flex;justify-content:space-between;gap:12px;padding:8px 20px;border-bottom:1px solid #f0f0f0;cursor:pointer">
            <div><div style="font-weight:600">${esc(it.descripcion)}</div>
              <div class="mono" style="font-size:11px;color:#667">${esc(it.codigo)}${duenio
                ? ` <span style="color:#b45309">· ya vinculado a ${esc(duenio.nombre)}</span>` : ''}</div></div>
            <div style="text-align:right;white-space:nowrap;font-size:12px">${it.precios.map(p =>
              `<div><span style="color:#667">${esc(p.titulo)}:</span> ${U().formatCurrency(p.valor)}</div>`).join('')}</div>
          </div>`;
        }).join('');
      res.querySelectorAll('.cp-item').forEach(el => el.addEventListener('click', () => elegir(actuales[+el.dataset.i])));
    };
    document.addEventListener('keydown', tecla, true);
    q.addEventListener('input', pintar);
    overlay.querySelector('#cp-elegir-cancelar').addEventListener('click', cerrar);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) cerrar(); });
    pintar();
    q.focus();
  }

  /** Bloque de la ficha del producto: sus códigos por proveedor. Se guarda al momento. */
  function montarEnFicha(cont, prodId, prodNombre) {
    if (!cont) return;
    const editable = puedeEditar();
    const filas = codigosDeProducto(prodId);
    const libres = proveedores().filter(p => !filas.some(f => f.proveedor_id === p.id));
    cont.innerHTML = `
      <h4 class="ed-subsection-title">🔖 Códigos de cada proveedor</h4>
      <div style="font-size:12px;color:#667;margin-bottom:8px">Se guardan apenas los cambiás.</div>
      ${filas.map(f => `
        <div class="cp-ficha-fila" data-prov="${esc(f.proveedor_id)}" data-codigo="${esc(f.codigo)}" style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
          <span style="flex:1 1 0;min-width:0">${esc(f.proveedor || '(proveedor eliminado)')}</span>
          <input type="text" class="input-full cp-ficha-codigo" value="${esc(f.codigo)}" aria-label="Código en ${esc(f.proveedor || '')}" style="flex:0 0 200px;width:200px"${editable ? '' : ' disabled'}>
          ${editable ? '<button type="button" class="btn btn-sm cp-ficha-quitar" aria-label="Quitar código" title="Quitar código">✕</button>' : ''}
        </div>`).join('') || '<div class="text-muted" style="font-size:13px;margin-bottom:6px">Sin códigos cargados.</div>'}
      ${editable && libres.length ? `
        <div style="display:flex;gap:8px;align-items:center">
          <select class="select-full cp-ficha-prov" aria-label="Proveedor" style="flex:1 1 0;min-width:0">
            <option value="">+ Proveedor…</option>
            ${libres.map(p => `<option value="${esc(p.id)}">${esc(p.razon_social)}</option>`).join('')}
          </select>
          <input type="text" class="input-full cp-ficha-nuevo" placeholder="Su código" aria-label="Código del proveedor nuevo" style="flex:0 0 200px;width:200px">
          <button type="button" class="btn btn-sm cp-ficha-agregar">Agregar</button>
        </div>` : ''}`;
    const repintar = () => montarEnFicha(cont, prodId, prodNombre);
    cont.querySelectorAll('.cp-ficha-fila').forEach(fila => {
      const { prov, codigo } = fila.dataset;
      const input = fila.querySelector('.cp-ficha-codigo');
      input.addEventListener('change', () => {
        const nuevo = limpiar(input.value);
        const duenio = nuevo && duenioDe(prov, nuevo);
        if (duenio && duenio.producto_id !== prodId && !confirm(
          `El código "${duenio.codigo}" ya está asignado a "${duenio.nombre}". ¿Pasarlo a "${prodNombre}"?`)) return repintar();
        // En la ficha se edita ESE vínculo: los otros códigos del mismo proveedor quedan
        if (nuevo.toLowerCase() !== codigo.toLowerCase()) soltarCodigo(prov, codigo);
        if (nuevo) aprender(prov, nuevo, prodId);
        enviar();
        repintar();
      });
      fila.querySelector('.cp-ficha-quitar')?.addEventListener('click', () => { soltarCodigo(prov, codigo); enviar(); repintar(); });
    });
    const agregar = () => {
      const prov = cont.querySelector('.cp-ficha-prov').value;
      const codigo = limpiar(cont.querySelector('.cp-ficha-nuevo').value);
      if (!prov || !codigo) { alert('Elegí el proveedor y escribí su código.'); return; }
      if (asignarConAviso(prov, prodId, codigo, prodNombre)) repintar();
    };
    cont.querySelector('.cp-ficha-agregar')?.addEventListener('click', agregar);
    cont.querySelector('.cp-ficha-nuevo')?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); agregar(); } });
  }

  function barraFiltros(bar) {
    bar.innerHTML = `
      <div class="inf-extra-bar-inner">
        <label for="cp-proveedor">Proveedor</label>
        <select id="cp-proveedor" class="inf-select" style="min-width:260px">
          <option value="">Elegí un proveedor…</option>
          ${proveedores().map(p => `<option value="${esc(p.id)}"${p.id === vista.provId ? ' selected' : ''}>${esc(p.razon_social)}</option>`).join('')}
        </select>
      </div>`;
    bar.querySelector('#cp-proveedor').addEventListener('change', e => {
      vista.provId = e.target.value; vista.extras = []; vista.texto = '';
    });
  }

  return {
    codigoDe, duenioDe, codigosDeProducto, asignar, asignarConAviso, aprender, setUnidades,
    productosDelProveedor, interpretarPlanilla, leerArchivo, sugerir, montar, montarEnFicha, barraFiltros,
  };
})();

window.SGA_CodigosProveedor = CodigosProveedor;
export default CodigosProveedor;

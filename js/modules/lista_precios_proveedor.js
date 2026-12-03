/**
 * lista_precios_proveedor.js — Actualizar costos (y, si se quiere, precios) con la lista del
 * proveedor, usando los códigos ya vinculados (codigos_proveedor.js).
 *
 * Reglas acordadas con el dueño:
 *  - Nada se aplica sin vista previa: costo viejo y nuevo, margen antes y después, y el precio
 *    de venta se cambia solo si el usuario quiere (markup predeterminado: se propone solo).
 *  - IVA: si la lista tiene columna sin IVA se usa esa. Si el precio viene con IVA se divide por
 *    el IVA del producto; sin IVA cargado se asume 21%, se marca y se puede elegir 10,5%.
 *  - costo = precio de lista (sin IVA) / unidades_por_precio.
 *  - Si el producto tiene OTRO proveedor principal, la fila viene destildada.
 *  - Una variación muy grande viene destildada: suele ser un precio por bulto mal vinculado.
 */
const ListaPreciosProveedor = (() => {
  'use strict';

  const VARIACION_SOSPECHOSA = 40;   // %

  const db = () => window.SGA_DB;
  const U = () => window.SGA_Utils;
  const fmt$ = (n) => U().formatCurrency(n);
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const claveIva = (provId) => `lista_prov_con_iva:${provId}`;

  const titulosDePrecio = (items) => [...new Set(items.flatMap(i => i.precios.map(p => p.titulo)))];
  const diceSinIva = (t) => /s\s*\/\s*iva|sin\s+iva|\+\s*iva/i.test(t);
  const diceConIva = (t) => !diceSinIva(t) && /c\s*\/\s*iva|con\s+iva|iva\s+incl|final/i.test(t);

  /** Columna a usar por defecto: la que dice "sin IVA"; si no, la primera que no diga "con IVA". */
  function columnaPorDefecto(titulos) {
    return titulos.find(diceSinIva) || titulos.find(t => !diceConIva(t)) || titulos[0] || '';
  }

  /** ¿Esa columna incluye IVA? Lo dice el título; si no dice nada, lo que se marcó antes. */
  function incluyeIva(provId, titulo) {
    if (diceSinIva(titulo)) return false;
    if (diceConIva(titulo)) return true;
    return db().query(`SELECT value FROM system_config WHERE key = ?`, [claveIva(provId)])[0]?.value === '1';
  }

  function recordarIva(provId, conIva) {
    db().run(`INSERT OR REPLACE INTO system_config (key, value, updated_at, sync_status) VALUES (?, ?, ?, 'pending')`,
      [claveIva(provId), conIva ? '1' : '0', new Date().toISOString()]);
  }

  const margen = (costo, precio) => (precio > 0 ? ((precio - costo) / precio) * 100 : null);

  /** Costo nuevo de una fila según el IVA vigente. */
  function costoNuevo(f, conIva) {
    const iva = conIva ? (parseFloat(f.ivaElegido || f.iva) || 21) : 0;
    return U().roundMoney(f.precioLista / (1 + iva / 100) / f.unidades);
  }

  function precioSugerido(f, nuevo) {
    if (f.markupFijo != null) return U().roundTo10(nuevo * (1 + f.markupFijo / 100));
    if (f.costo > 0 && f.precio > 0) return U().roundTo10(f.precio * (nuevo / f.costo));
    return f.precio;
  }

  /** Recalcula lo que depende del IVA. `reset` vuelve a decidir tilde y precio. */
  function recalcular(f, conIva, reset) {
    f.nuevo = costoNuevo(f, conIva);
    f.variacion = f.costo > 0 ? ((f.nuevo - f.costo) / f.costo) * 100 : null;
    // Elegir un IVA tambien es un cambio (hay que guardarlo aunque el costo quede igual)
    f.cambia = Math.abs(f.nuevo - f.costo) > 0.005 || !!(conIva && f.ivaElegido);
    f.sospechosa = f.variacion != null && Math.abs(f.variacion) > VARIACION_SOSPECHOSA;
    f.sugerido = precioSugerido(f, f.nuevo);
    if (reset) {
      f.aplicar = f.cambia && f.nuevo > 0 && f.activo && !f.otroPrincipal && !f.sospechosa;
      f.precioNuevo = f.markupFijo != null ? f.sugerido : f.precio;
    }
  }

  /** Cruza la lista con los códigos vinculados del proveedor. */
  function calcular(provId, items, { columna, conIva }) {
    const porCodigo = new Map();
    items.forEach(it => {
      const k = String(it.codigo).trim().toLowerCase();
      if (!porCodigo.has(k)) porCodigo.set(k, it);
    });
    const vinculos = db().query(`
      SELECT pcp.codigo, pcp.unidades_por_precio AS unidades, p.id, p.nombre, p.activo, p.costo,
             p.precio_venta AS precio, p.iva, p.markup_fijo AS markupFijo,
             p.unidades_por_paquete_compra AS uppc, p.proveedor_principal_id AS principal,
             pr.razon_social AS principalNombre
      FROM producto_codigo_proveedor pcp
      JOIN productos p ON p.id = pcp.producto_id
      LEFT JOIN proveedores pr ON pr.id = p.proveedor_principal_id
      WHERE pcp.proveedor_id = ?
      ORDER BY p.nombre COLLATE NOCASE, pcp.updated_at DESC`, [provId]) || [];

    const filas = new Map(), sinPrecio = new Map();
    vinculos.forEach(v => {
      if (filas.has(v.id)) return;
      const it = porCodigo.get(String(v.codigo).trim().toLowerCase());
      const precio = it?.precios.find(p => p.titulo === columna)?.valor;
      if (!(precio > 0)) { sinPrecio.set(v.id, v.nombre); return; }
      const f = {
        id: v.id, nombre: v.nombre, activo: !!v.activo, codigo: v.codigo, descripcion: it.descripcion,
        precioLista: precio, unidades: v.unidades > 0 ? v.unidades : 1,
        costo: parseFloat(v.costo) || 0, precio: parseFloat(v.precio) || 0,
        iva: v.iva || '', ivaElegido: '', markupFijo: v.markupFijo ?? null, uppc: parseFloat(v.uppc) || 1,
        otroPrincipal: v.principal && v.principal !== provId ? (v.principalNombre || 'otro proveedor') : null,
      };
      recalcular(f, conIva, true);
      filas.set(v.id, f);
      sinPrecio.delete(v.id);
    });
    filas.forEach((_, id) => sinPrecio.delete(id));
    return { filas: [...filas.values()], sinPrecio: [...sinPrecio.values()] };
  }

  /** Aplica las filas tildadas. @returns lo aplicado (para ofrecer sincronizar familias). */
  function aplicar(provId, filas, { conIva, nombreLista }) {
    const ts = new Date().toISOString();
    const hechas = [];
    filas.filter(f => f.aplicar && f.nuevo > 0).forEach(f => {
      const precioNuevo = U().roundMoney(f.precioNuevo);
      const cambiaPrecio = precioNuevo > 0 && Math.abs(precioNuevo - f.precio) > 0.005;
      const campos = ['costo=?', 'costo_paquete=?'];
      const valores = [f.nuevo, U().roundMoney(f.nuevo * f.uppc)];
      if (cambiaPrecio) { campos.push('precio_venta=?', 'ultima_modificacion_precio=?'); valores.push(precioNuevo, ts); }
      if (conIva && f.ivaElegido) { campos.push('iva=?'); valores.push(f.ivaElegido); }
      db().conOrigenCambio({ origen: 'lista_proveedor', refTipo: 'proveedores', refId: provId,
                             detalle: `Lista ${nombreLista} · código ${f.codigo}` }, () => db().run(
        `UPDATE productos SET ${campos.join(', ')}, sync_status='pending', updated_at=? WHERE id=?`,
        [...valores, ts, f.id]));
      hechas.push({ id: f.id, nombre: f.nombre, costo: f.nuevo, precio: cambiaPrecio ? precioNuevo : f.precio });
    });
    window.SGA_Sync?.pushPending?.();
    return hechas;
  }

  /** Un wizard de familia por familia afectada (y por costo/precio distinto), de a uno. */
  function ofrecerFamilias(hechas, onDone) {
    const Familia = window.SGA_Familia;
    const pendientes = new Map();
    hechas.forEach(h => {
      if (!Familia?.tieneFamilia(h.id)) return;
      const raiz = db().query(`SELECT COALESCE(producto_madre_id, id) AS r FROM productos WHERE id = ?`, [h.id])[0]?.r;
      pendientes.set(`${raiz}|${h.costo}|${h.precio}`, h);
    });
    const cola = [...pendientes.values()];
    const excluir = hechas.map(h => h.id);   // los que ya tomaron su propio precio de la lista
    const siguiente = () => {
      const h = cola.shift();
      if (!h) { onDone(); return; }
      Familia.showHerenciaModal({ prodId: h.id, prodNombre: h.nombre, nuevoCosto: h.costo, nuevoPrecio: h.precio,
                                  excluir, onDone: siguiente });
    };
    siguiente();
  }

  function montar(cont, { provId, provNombre, lista, volver }) {
    const titulos = titulosDePrecio(lista.items);
    const estado = { columna: columnaPorDefecto(titulos), conIva: false, soloCambian: true, datos: null, aviso: '' };
    estado.conIva = incluyeIva(provId, estado.columna);
    const cargar = () => { estado.datos = calcular(provId, lista.items, estado); };

    const textoMargen = (m) => (m == null ? '—' : `${m.toFixed(1)}%`);
    const colorMargen = (m) => (m == null ? '#8090a0' : m < 0 ? '#c62828' : m < 15 ? '#e65100' : '#445566');
    const etiqueta = (texto, fondo, color) =>
      `<span style="display:inline-block;font-size:11px;font-weight:700;background:${fondo};color:${color};border-radius:4px;padding:1px 6px;margin:2px 4px 0 0">${texto}</span>`;

    const celdaIva = (f) => (f.iva
      ? `${esc(String(f.iva).replace('.', ','))}%`
      : `<select class="lp-iva inf-select" style="width:130px;min-width:0" aria-label="IVA de ${esc(f.nombre)}">
           <option value=""${!f.ivaElegido ? ' selected' : ''}>21% (asumido)</option>
           <option value="21"${f.ivaElegido === '21' ? ' selected' : ''}>21%</option>
           <option value="10.5"${f.ivaElegido === '10.5' ? ' selected' : ''}>10,5%</option>
         </select>`);

    const filaHtml = (f) => `
      <tr data-id="${esc(f.id)}"${f.sospechosa ? ' style="background:#fff8e1"' : ''}>
        <td><input type="checkbox" class="lp-chk" aria-label="Actualizar ${esc(f.nombre)}"${f.aplicar ? ' checked' : ''}${f.cambia ? '' : ' disabled'}></td>
        <td>${esc(f.nombre)}<div>${[
          f.otroPrincipal ? etiqueta(`Principal: ${esc(f.otroPrincipal)}`, '#eef2f7', '#445566') : '',
          f.markupFijo != null ? etiqueta(`Markup ${esc(f.markupFijo)}%`, '#ede7f6', '#5e35b1') : '',
          f.sospechosa ? etiqueta('⚠ Variación grande: revisar', '#ffecb3', '#8a4b00') : '',
          f.activo ? '' : etiqueta('Inactivo', '#eeeeee', '#616161'),
        ].join('')}</div></td>
        <td><div style="font-size:12px">${esc(f.descripcion)}</div>
          <div class="mono" style="font-size:11px;color:#667">${esc(f.codigo)} · ${fmt$(f.precioLista)}${f.unidades !== 1 ? ` ÷ ${f.unidades}` : ''}</div></td>
        ${estado.conIva ? `<td>${celdaIva(f)}</td>` : ''}
        <td class="num">${fmt$(f.costo)}</td>
        <td class="num" style="font-weight:700">${fmt$(f.nuevo)}</td>
        <td class="num" style="color:${f.variacion > 0.005 ? '#c62828' : f.variacion < -0.005 ? '#2e7d32' : '#8090a0'}">${
          f.variacion == null ? '—' : `${f.variacion > 0 ? '+' : ''}${f.variacion.toFixed(1)}%`}</td>
        <td class="num">${fmt$(f.precio)}<div style="font-size:11px;color:${colorMargen(margen(f.costo, f.precio))}">margen ${textoMargen(margen(f.costo, f.precio))}</div></td>
        <td class="num"><input type="number" min="0" step="any" class="lp-precio inf-select" style="width:110px;min-width:0;text-align:right"
              aria-label="Precio nuevo de ${esc(f.nombre)}" value="${f.precioNuevo}"${f.cambia ? '' : ' disabled'}>
          ${f.cambia && f.sugerido !== f.precio ? `<div><button type="button" class="lp-sugerido" style="background:none;border:none;color:#1565c0;cursor:pointer;font-size:11px;padding:2px 0">sugerido ${fmt$(f.sugerido)}</button></div>` : ''}</td>
        <td class="num lp-margen" style="font-weight:700"></td>
      </tr>`;

    function pintarMargen(tr, f) {
      const m = margen(f.nuevo, f.precioNuevo);
      const celda = tr.querySelector('.lp-margen');
      celda.style.color = colorMargen(m);
      celda.textContent = textoMargen(m);
    }

    function pintarResumen() {
      const marcadas = estado.datos.filas.filter(f => f.aplicar);
      const precios = marcadas.filter(f => Math.abs(f.precioNuevo - f.precio) > 0.005).length;
      cont.querySelector('#lp-resumen').textContent =
        `${marcadas.length} costos a actualizar · ${precios} precios de venta a cambiar`;
      cont.querySelector('#lp-aplicar').disabled = !marcadas.length;
    }

    function pintar() {
      const { filas, sinPrecio } = estado.datos;
      const cambian = filas.filter(f => f.cambia);
      const visibles = estado.soloCambian ? cambian : filas;
      cont.innerHTML = `
        <div class="inf-report-header">
          <div class="inf-report-title">
            <h3>Actualizar costos — ${esc(provNombre)}</h3>
            <span class="inf-periodo">Lista: ${esc(lista.nombre)}</span>
          </div>
          <div class="inf-export-btns"><button type="button" class="btn btn-sm" id="lp-volver">← Volver a los códigos</button></div>
        </div>
        ${estado.aviso ? `<div id="lp-aviso" role="status" style="margin:0 20px 10px;padding:9px 14px;background:#e8f5e9;border:1px solid #a5d6a7;border-radius:8px;font-size:13px;color:#1b5e20">${esc(estado.aviso)}</div>` : ''}
        <div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;padding:0 20px 8px;font-size:13px">
          <label>Columna de precio
            <select id="lp-columna" class="inf-select">${titulos.map(t => `<option${t === estado.columna ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
          <label><input type="checkbox" id="lp-coniva"${estado.conIva ? ' checked' : ''}> Ese precio incluye IVA</label>
          <label><input type="checkbox" id="lp-solo"${estado.soloCambian ? ' checked' : ''}> Solo los que cambian</label>
        </div>
        <div style="padding:0 20px 8px;font-size:12px;color:#667" id="lp-conteo">
          ${filas.length} productos vinculados figuran en la lista: ${cambian.filter(f => f.variacion > 0).length} suben,
          ${cambian.filter(f => f.variacion < 0).length} bajan, ${filas.length - cambian.length} sin cambios.
          ${sinPrecio.length ? `<details style="display:inline-block;vertical-align:top;margin-left:6px"><summary>${sinPrecio.length} vinculados no están en esta lista</summary>${sinPrecio.map(esc).join('<br>')}</details>` : ''}
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;padding:0 20px 8px">
          <button type="button" class="btn btn-sm" id="lp-usar-sugeridos">Usar precios sugeridos en los marcados</button>
          <button type="button" class="btn btn-sm" id="lp-mantener">Mantener todos los precios actuales</button>
        </div>
        ${!visibles.length ? '<div class="inf-empty-state"><p>No hay costos para cambiar con esta lista.</p></div>' : `
        <div class="inf-table-wrap"><table class="inf-table" id="lp-tabla">
          <thead><tr>
            <th><input type="checkbox" id="lp-todos" aria-label="Marcar o desmarcar todos"></th>
            <th>Producto</th><th>En la lista</th>${estado.conIva ? '<th>IVA</th>' : ''}
            <th class="num">Costo actual</th><th class="num">Costo nuevo</th><th class="num">Var.</th>
            <th class="num">Precio actual</th><th class="num">Precio nuevo</th><th class="num">Margen nuevo</th>
          </tr></thead>
          <tbody>${visibles.map(filaHtml).join('')}</tbody>
        </table></div>`}
        <div style="position:sticky;bottom:0;background:#fff;border-top:1px solid #e0e6ee;padding:10px 20px;display:flex;gap:14px;justify-content:space-between;align-items:center;flex-wrap:wrap">
          <span id="lp-resumen" style="font-size:13px;font-weight:600"></span>
          <button type="button" class="btn btn-primary" id="lp-aplicar">Aplicar cambios</button>
        </div>`;

      const $ = (s) => cont.querySelector(s);
      $('#lp-volver').addEventListener('click', volver);
      $('#lp-columna').addEventListener('change', e => {
        estado.columna = e.target.value; estado.conIva = incluyeIva(provId, estado.columna);
        estado.aviso = ''; cargar(); pintar();
      });
      $('#lp-coniva').addEventListener('change', e => {
        estado.conIva = e.target.checked; recordarIva(provId, estado.conIva);
        estado.aviso = ''; cargar(); pintar();
      });
      $('#lp-solo').addEventListener('change', e => { estado.soloCambian = e.target.checked; pintar(); });
      $('#lp-todos')?.addEventListener('change', e => {
        visibles.filter(f => f.cambia).forEach(f => { f.aplicar = e.target.checked; });
        pintar();
        const t = cont.querySelector('#lp-todos'); if (t) t.checked = e.target.checked;
      });
      $('#lp-usar-sugeridos').addEventListener('click', () => { filas.filter(f => f.aplicar).forEach(f => { f.precioNuevo = f.sugerido; }); pintar(); });
      $('#lp-mantener').addEventListener('click', () => { filas.forEach(f => { f.precioNuevo = f.precio; }); pintar(); });

      const inputs = [...cont.querySelectorAll('.lp-precio:not([disabled])')];
      cont.querySelectorAll('#lp-tabla tbody tr').forEach(tr => {
        const f = filas.find(x => x.id === tr.dataset.id);
        const input = tr.querySelector('.lp-precio');
        const chk = tr.querySelector('.lp-chk');
        pintarMargen(tr, f);
        chk.addEventListener('change', () => { f.aplicar = chk.checked; pintarResumen(); });
        // Tocar el precio es querer actualizar esa fila
        const ponerPrecio = (v) => {
          f.precioNuevo = v > 0 ? v : f.precio;
          f.aplicar = true; chk.checked = true;
          pintarMargen(tr, f); pintarResumen();
        };
        input.addEventListener('input', () => ponerPrecio(parseFloat(input.value)));
        input.addEventListener('keydown', e => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const sig = inputs[inputs.indexOf(input) + 1];
          if (sig) { sig.focus(); sig.select(); }
        });
        tr.querySelector('.lp-sugerido')?.addEventListener('click', () => { input.value = f.sugerido; ponerPrecio(f.sugerido); });
        tr.querySelector('.lp-iva')?.addEventListener('change', e => {
          f.ivaElegido = e.target.value;
          const tocado = f.precioNuevo !== (f.markupFijo != null ? f.sugerido : f.precio);
          const previo = f.precioNuevo, marcada = f.aplicar;
          recalcular(f, estado.conIva, true);
          if (tocado) f.precioNuevo = previo;
          f.aplicar = marcada && f.cambia;
          pintar();
        });
      });

      $('#lp-aplicar').addEventListener('click', () => {
        const marcadas = filas.filter(f => f.aplicar);
        const precios = marcadas.filter(f => Math.abs(f.precioNuevo - f.precio) > 0.005).length;
        const asumidos = estado.conIva ? marcadas.filter(f => !f.iva && !f.ivaElegido).length : 0;
        const grandes = marcadas.filter(f => f.sospechosa).length;
        const bajoCosto = marcadas.filter(f => f.precioNuevo < f.nuevo).length;
        if (!confirm(`¿Actualizar ${marcadas.length} costos y cambiar ${precios} precios de venta?`
          + (asumidos ? `\n\n• ${asumidos} sin IVA cargado: se calculan con 21%.` : '')
          + (grandes ? `\n• ${grandes} con una variación mayor al ${VARIACION_SOSPECHOSA}%.` : '')
          + (bajoCosto ? `\n• ${bajoCosto} quedarían con precio de venta MENOR al costo.` : ''))) return;
        const hechas = aplicar(provId, marcadas, { conIva: estado.conIva, nombreLista: lista.nombre });
        ofrecerFamilias(hechas, () => {
          cargar();
          estado.aviso = `Listo: ${hechas.length} costos actualizados y ${precios} precios de venta cambiados.`;
          pintar();
        });
      });
      pintarResumen();
    }

    cargar();
    pintar();
  }

  return { columnaPorDefecto, incluyeIva, calcular, aplicar, montar };
})();

window.SGA_ListaPrecios = ListaPreciosProveedor;
export default ListaPreciosProveedor;

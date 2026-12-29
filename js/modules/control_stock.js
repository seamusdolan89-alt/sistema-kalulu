/**
 * control_stock.js — pantalla de Control de Stock por tandas.
 *
 *  Contar   (solo POS, que es donde el stock está al día): escanear / buscar / filtrar y cargar lo
 *           contado. Sin el permiso "ver stock del sistema" se cuenta a ciegas.
 *  Revisión (solo admin, POS o Admin-POS): dar OK a lo que coincide y aprobar las diferencias.
 *
 * Las reglas viven en control_stock_motor.js; acá no se escribe SQL sobre sus tablas.
 */
import Motor from './control_stock_motor.js?v=4';
import Buscador from './buscador_productos.js?v=4';
import Grupos from './grupos_sustitutos.js?v=2';
import { analizar, documento } from './control_stock_informe.js?v=2';
import Impresion from './impresion.js';

const ControlStock = (() => {
  'use strict';

  const PAGINA = 100;
  const db = () => window.SGA_DB;
  const ge = id => document.getElementById(id);
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const num = n => (Math.round((Number(n) || 0) * 1000) / 1000).toLocaleString('es-AR', { maximumFractionDigits: 3 });
  const conSigno = n => (n > 0 ? '+' : '') + num(n);
  const plata = n => window.SGA_Utils.formatCurrency(n || 0);
  const fecha = f => f ? new Date(f).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const leerNumero = v => Number(String(v).trim().replace(',', '.'));

  let st = null;

  // ── Datos ────────────────────────────────────────────────────────────────
  function cargarDatos() {
    const productos = db().query(`
      SELECT p.id, p.nombre, p.activo, p.categoria_id, p.proveedor_principal_id, p.precio_venta,
             p.unidad_compra, p.unidades_por_paquete_compra,
             (SELECT codigo FROM codigos_barras WHERE producto_id = p.id ORDER BY es_principal DESC LIMIT 1) AS codigo,
             COALESCE(s.cantidad, 0) AS stock
      FROM productos p
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      ORDER BY sin_tildes(p.nombre)`, [st.suc]);
    st.prods = new Map(productos.map(p => [p.id, p]));

    // Unidades de la lista: un producto suelto, o un grupo encabezado por su referencia.
    const refs = Grupos.mapaDeReferencias();
    const grupos = new Map();
    st.unidadDe = new Map();
    st.unidades = [];
    for (const p of productos) {
      const ref = refs.get(p.id);
      const cabeza = ref && st.prods.has(ref) ? ref : p.id;
      let u = grupos.get(cabeza);
      if (!u) { u = { id: cabeza, miembros: [] }; grupos.set(cabeza, u); }
      if (p.id !== cabeza) u.miembros.push(p);
      st.unidadDe.set(p.id, cabeza);
    }
    for (const p of productos) if (grupos.has(p.id)) st.unidades.push(grupos.get(p.id));

    st.cats = opcionesPorNombre(db().query('SELECT id, nombre FROM categorias'));
    st.provs = opcionesPorNombre(db().query('SELECT id, razon_social AS nombre FROM proveedores'));
    cargarConteos();
  }

  // Puede haber varios registros con el mismo nombre (categorías o proveedores cargados dos veces).
  function opcionesPorNombre(filas) {
    const clave = n => window.SGA_Utils.sinTildes(String(n || '')).trim().replace(/\s+/g, ' ');
    const porId = new Map(), nombres = new Map();
    filas.forEach(f => {
      const k = clave(f.nombre);
      if (!k) return;
      porId.set(f.id, k);
      if (!nombres.has(k)) nombres.set(k, String(f.nombre).trim());
    });
    const usadas = new Set();
    return {
      porId, usadas,
      lista: () => [...usadas].map(k => ({ id: k, nombre: nombres.get(k) }))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' })),
    };
  }

  function cargarConteos() {
    st.tanda = Motor.tandaAbierta(st.suc);
    st.enTanda = new Map((st.tanda ? Motor.itemsDeTanda(st.tanda.id) : []).map(i => [i.producto_id, i]));
    st.pendientes = new Map(Motor.pendientes(st.suc).map(i => [i.producto_id, i]));
    st.recontar = Motor.paraRecontar(st.suc);   // conteos que hay que repetir: salen primero y resaltados
    st.ultimo = Motor.ultimoControl(st.suc);
    st.pausados = Motor.enComprasPausadas(st.suc);
    st.ubicaciones = Motor.ubicaciones(st.suc);
    st.prioridad = null;
  }

  // El orden sugerido se calcula una vez y no se mueve mientras se cuenta.
  function ordenarSugeridos(lista) {
    st.prioridad ||= Motor.prioridades(st.suc);
    const mejor = u => [u.id, ...u.miembros.map(m => m.id)]
      .map(id => st.prioridad.get(id)).filter(Boolean)
      .sort(compararPrioridad)[0] || { nivel: 4, ultimo: '', vendidos: 0 };
    return lista.map(u => [u, mejor(u)]).sort((a, b) => compararPrioridad(a[1], b[1])).map(x => x[0]);
  }
  const compararPrioridad = (a, b) =>
    a.nivel - b.nivel || a.ultimo.localeCompare(b.ultimo) || b.vendidos - a.vendidos;

  function refrescarStock(id) {
    const p = st.prods.get(id);
    if (p) p.stock = Motor.stockActual(id, st.suc);
  }

  // ── Packs y ubicaciones ──────────────────────────────────────────────────
  function detalleDe(item) {
    // Si el admin corrigió la cantidad en Revisión, el detalle viejo ya no la explica.
    if (!item || item.contado_original != null) return [];
    try { return JSON.parse(item.desglose || '[]'); } catch (e) { return []; }
  }
  const porUbicacion = item => detalleDe(item).some(d => d.ubicacion_id);

  /** Lo ya contado repartido en packs + sueltas, con las unidades por pack de hoy. */
  function bultosDe(item, pres) {
    const packs = detalleDe(item).reduce((s, d) => s + (d.por_pack === pres.porPack ? d.packs : 0), 0);
    return { packs, sueltas: Math.round((item.stock_contado - packs * pres.porPack) * 1000) / 1000 };
  }

  function textoDetalle(item) {
    return detalleDe(item).map(d => {
      const cant = !d.por_pack ? num(d.cantidad)
        : [d.packs ? `${num(d.packs)} ${d.unidad} ×${num(d.por_pack)}` : '', d.sueltas ? `${num(d.sueltas)} sueltas` : '']
          .filter(Boolean).join(' + ') || '0';
      return d.nombre ? `${d.nombre}: ${cant}` : cant;
    }).join(' · ');
  }

  // ── Pausar y retomar ─────────────────────────────────────────────────────
  // Lo confirmado ya está en la tanda. Acá se guarda lo que solo vive en la pantalla (filtros,
  // cantidades escritas sin confirmar) al salir por cualquier motivo, y se repone al volver.
  const claveEstado = () => `sga_control_pausa:${st.user.id}:${st.suc}`;
  const VIGENCIA = 12 * 3600000;

  function guardarEstado() {
    const tabla = ge('cs-tabla');
    if (!tabla || st.tab !== 'contar') return;
    const borrador = {};
    const anotar = (id, datos) => { borrador[id] = { ...datos, desde: st.desdeBorrador.get(id) || Date.now() }; };
    tabla.querySelectorAll('tr[data-id]').forEach(tr => {
      const pack = tr.querySelector('.cs-pack'), qty = tr.querySelector('.cs-qty');
      if ([pack, qty].some(i => i && i.value !== i.defaultValue)) anotar(tr.dataset.id, { pack: pack?.value, qty: qty.value });
    });
    const panel = st.panel;
    let abierto = null;
    if (panel?.tipo === 'diferencia') {
      // Se guarda lo que se escribió (antes de "sumar"), para que se vuelva a confirmar entero.
      delete borrador[panel.prodId];
      anotar(panel.prodId, panel.tipeado);
      if (panel.tipeado.ubic) abierto = panel.prodId;
    } else if (panel?.tipo === 'desglose') {
      abierto = panel.prodId;
      const inputs = [...(fila(panel.prodId)?.nextElementSibling.querySelectorAll('input[data-ubic]') || [])];
      const ubic = Object.fromEntries(inputs.filter(i => i.value !== i.defaultValue).map(i => [`${i.dataset.ubic}|${i.dataset.campo}`, i.value]));
      if (Object.keys(ubic).length) anotar(panel.prodId, { ...borrador[panel.prodId], ubic });
    }
    const f = st.filtros;
    sessionStorage.setItem(claveEstado(), JSON.stringify({
      cuando: Date.now(), orden: st.orden, limite: st.limite, activa: st.activa, empleado: st.puedeVer && !st.verSistema,
      expandidos: [...st.expandidos], borrador, abierto, pausado: st.pausado,
      filtros: { ...f, categorias: [...f.categorias], proveedores: [...f.proveedores] },
    }));
  }

  function tomarEstado() {
    const crudo = sessionStorage.getItem(claveEstado());
    sessionStorage.removeItem(claveEstado());
    try {
      const g = JSON.parse(crudo);
      return g && Date.now() - g.cuando < VIGENCIA ? g : null;
    } catch (e) { return null; }
  }

  function reponerBorrador(g) {
    st.activa = st.prods.has(g.activa) ? g.activa : null;
    if (st.prods.has(g.abierto) && st.ubicaciones.length) {
      st.panel = { tipo: 'desglose', prodId: g.abierto };
      st.activa = g.abierto;
    }
    renderTabla();
    for (const [id, d] of Object.entries(g.borrador)) {
      const tr = fila(id);
      if (!tr) continue;
      st.desdeBorrador.set(id, d.desde);
      const pack = tr.querySelector('.cs-pack');
      if (pack && d.pack !== undefined) pack.value = d.pack;
      if (d.qty !== undefined) tr.querySelector('.cs-qty').value = d.qty;
      if (pack) alEscribir({ target: pack });
      if (d.ubic && id === g.abierto) {
        tr.nextElementSibling.querySelectorAll('input[data-ubic]').forEach(i => {
          const v = d.ubic[`${i.dataset.ubic}|${i.dataset.campo}`];
          if (v !== undefined) i.value = v;
        });
        sumarDesglose();
      }
    }
    if (st.activa && fila(st.activa)) enfocar(st.activa);
    if (g.pausado) aviso('Retomaste el conteo donde lo dejaste', 'success');
  }

  function pausar() {
    st.pausado = true;
    window.SGA_Sync?.pushPending?.();
    window.location.hash = '#pos/nueva-venta';
  }

  // ── Filtros ──────────────────────────────────────────────────────────────
  function cumple(p) {
    const f = st.filtros;
    if (f.categorias.size && !f.categorias.has(st.cats.porId.get(p.categoria_id))) return false;
    if (f.proveedores.size && !f.proveedores.has(st.provs.porId.get(p.proveedor_principal_id))) return false;
    if (f.precioMin !== '' && !(p.precio_venta >= Number(f.precioMin))) return false;
    if (f.precioMax !== '' && !(p.precio_venta <= Number(f.precioMax))) return false;
    if (f.ultimo) {
      const u = st.ultimo.get(p.id);
      if (f.ultimo === 'nunca') { if (u) return false; }
      else if (u && Date.now() - new Date(u).getTime() < Number(f.ultimo) * 86400000) return false;
    }
    if (f.soloContados && !st.enTanda.has(p.id)) return false;
    return true;
  }

  function unidadesVisibles() {
    let lista = st.unidades.filter(u => {
      const todos = [st.prods.get(u.id), ...u.miembros];
      return todos.some(p => p.activo) && todos.some(cumple);
    });
    if (st.orden === 'sugeridos') lista = ordenarSugeridos(lista);
    // Lo que quedó para recontar (hubo otro ajuste después de contarlo) va primero, sea cual sea el orden.
    if (st.recontar.size) {
      const marcada = u => [u.id, ...u.miembros.map(m => m.id)].some(id => st.recontar.has(id));
      lista = [...lista.filter(marcada), ...lista.filter(u => !marcada(u))];
    }
    // El producto en el que estamos parados se ve aunque los filtros no lo incluyan.
    const fija = st.activa && st.unidadDe.get(st.activa);
    if (fija) {
      const i = lista.findIndex(u => u.id === fija);
      if (i >= st.limite || i < 0) {
        const u = i >= 0 ? lista.splice(i, 1)[0] : st.unidades.find(x => x.id === fija);
        if (u) lista.unshift(u);
      }
    }
    return lista;
  }

  // ── Render: contar ───────────────────────────────────────────────────────
  function filaProducto(p, unidad, esMiembro) {
    const esRef = !esMiembro && unidad.miembros.length > 0;
    const item = st.enTanda.get(p.id);
    const marcada = st.recontar.has(p.id);
    const otra = !item && !marcada && st.pendientes.get(p.id);
    const pausada = st.pausados.has(p.id);
    const clases = [esMiembro ? 'miembro' : '', esRef ? 'ref' : '', p.id === st.activa ? 'activa' : '',
      pausada ? 'pausada' : '', marcada ? 'recontar' : ''].filter(Boolean).join(' ');
    let dif = '';
    if (item && !marcada) {
      if (item.delta === 0) dif = '<span class="ok">✔ OK</span>';
      else dif = `<span class="mal">${st.verSistema ? conSigno(item.delta) : 'No coincide'}</span>`;
    }
    const pres = Motor.presentacion(p);
    const aria = `aria-label="Stock contado de ${esc(p.nombre)}"`;
    let campo = `<input class="cs-qty" inputmode="decimal" autocomplete="off" ${aria} value="${item && !marcada ? item.stock_contado : ''}">`;
    if (pres) {
      const b = item && !marcada ? bultosDe(item, pres) : null;
      campo = `<span class="cs-bultos"><input class="cs-pack" inputmode="decimal" autocomplete="off" aria-label="${esc(pres.unidad)} cerrados de ${esc(p.nombre)}" value="${b ? b.packs : ''}">
        <small>${esc(pres.unidad)} ×${num(pres.porPack)}</small> +
        <input class="cs-qty" inputmode="decimal" autocomplete="off" ${aria} value="${b ? b.sueltas : ''}"> <small>sueltas</small>
        <b class="cs-eq" data-factor="${pres.porPack}">${item ? `= ${num(item.stock_contado)}` : ''}</b></span>`;
    }
    const sistema = st.verSistema
      ? `<td class="n cs-sistema">${num(p.stock)} <button class="cs-btn" data-acc="refrescar" title="Actualizar stock" aria-label="Actualizar stock" tabindex="-1">⟳</button>${item && item.stock_sistema !== p.stock ? `<br><small class="cs-alcontar">al contar: ${num(item.stock_sistema)}</small>` : ''}</td>`
      : '';
    return `
      <tr data-id="${esc(p.id)}" class="${clases}">
        <td>${esc(p.codigo || '')}</td>
        <td class="cs-desc">${esRef ? `<button class="cs-exp" data-acc="expandir" aria-label="Ver grupo">${st.expandidos.has(unidad.id) ? '−' : '+'}</button>` : ''}<span class="cs-nombre">${esc(p.nombre)}</span>${p.activo ? '' : '<span class="cs-tag">inactivo</span>'}${pausada ? '<span class="cs-tag pausada">en compra pausada</span>' : ''}${otra ? '<span class="cs-tag pend">pendiente de revisión</span>' : ''}${marcada ? '<span class="cs-tag pausada" title="Se contó, pero después hubo otro ajuste: hay que contarlo de nuevo">⚠ recontar: hubo otro ajuste</span>' : ''}${!marcada && st.verSistema && st.orden === 'sugeridos' && st.prioridad?.get(p.id)?.motivo ? `<span class="cs-tag cs-motivo">${st.prioridad.get(p.id).motivo}</span>` : ''}</td>
        ${sistema}
        <td class="n">${campo}</td>
        <td class="n cs-dif">${dif}</td>
        <td class="n">
          <button class="cs-btn pri" data-acc="confirmar" title="Confirmar" aria-label="Confirmar conteo">✔</button>
          <button class="cs-btn" data-acc="desglosar" title="Contar por ubicación (góndola, depósito…)">Desglosar</button>
        </td>
      </tr>${filaPanel(p)}`;
  }

  function filaPanel(p) {
    const panel = st.panel;
    if (!panel || panel.prodId !== p.id) return '';
    const cols = st.verSistema ? 6 : 5;
    if (panel.tipo === 'diferencia') {
      const detalle = st.verSistema
        ? `Sistema: <b>${num(panel.sistema)}</b> · Contaste: <b>${num(panel.contado)}</b> · Diferencia: <b class="mal">${conSigno(panel.contado - panel.sistema)}</b>`
        : `<b class="mal">No coincide con el sistema.</b> Contaste ${num(panel.contado)}.`;
      return `<tr class="cs-panel"><td colspan="${cols}"><div class="cs-panel-fila"><span>${detalle}</span>
        <button class="cs-btn" data-acc="recontar">Volver a contar</button>
        <button class="cs-btn pri" data-acc="aceptar">Confirmar diferencia</button></div></td></tr>`;
    }
    if (!st.ubicaciones.length) {
      return `<tr class="cs-panel"><td colspan="${cols}"><div class="cs-panel-fila">
        ${st.puedeRevisar
          ? `<span>Todavía no hay ubicaciones cargadas.</span>
             <button class="cs-btn pri" data-acc="crear-ubicaciones">Crear Góndola y Depósito</button>`
          : '<span>Todavía no hay ubicaciones cargadas: las crea el administrador.</span>'}
        <button class="cs-btn" data-acc="recontar">Cancelar</button></div></td></tr>`;
    }
    const guardado = detalleDe(st.enTanda.get(p.id));
    const pres = Motor.presentacion(p);
    const input = (u, campo, factor, etiqueta) => {
      const g = guardado.find(x => x.ubicacion_id === u.id);
      const v = !g ? '' : campo === 'cantidad' ? g.cantidad
        : g.por_pack === pres.porPack ? g[campo] : campo === 'sueltas' ? g.cantidad : 0;
      return `<input inputmode="decimal" autocomplete="off" data-ubic="${esc(u.id)}" data-campo="${campo}" data-factor="${factor}" aria-label="${esc(etiqueta)}" value="${v}">`;
    };
    return `<tr class="cs-panel"><td colspan="${cols}"><div class="cs-panel-fila">
      ${st.ubicaciones.map(u => pres
        ? `<span class="cs-ubic"><b>${esc(u.nombre)}</b> ${input(u, 'packs', pres.porPack, `${u.nombre}: ${pres.unidad}`)}
           <small>${esc(pres.unidad)} ×${num(pres.porPack)}</small> + ${input(u, 'sueltas', 1, `${u.nombre}: sueltas`)} <small>sueltas</small></span>`
        : `<label class="cs-ubic">${esc(u.nombre)} ${input(u, 'cantidad', 1, u.nombre)}</label>`).join('')}
      <span>Total: <b id="cs-total">0</b></span>
      <button class="cs-btn pri" data-acc="confirmar-desglose">Confirmar</button>
      <button class="cs-btn" data-acc="recontar">Cancelar</button></div></td></tr>`;
  }

  function filaTotalGrupo(u) {
    const todos = [st.prods.get(u.id), ...u.miembros];
    const contados = todos.filter(p => st.enTanda.has(p.id));
    const contado = contados.reduce((s, p) => s + st.enTanda.get(p.id).stock_contado, 0);
    return `<tr class="miembro"><td></td><td class="cs-desc"><i>Total del grupo (${contados.length} de ${todos.length} contados)</i></td>
      ${st.verSistema ? `<td class="n"><b>${num(todos.reduce((s, p) => s + p.stock, 0))}</b></td>` : ''}
      <td class="n"><b>${contados.length ? num(contado) : ''}</b></td><td></td><td></td></tr>`;
  }

  function renderTabla() {
    const cont = ge('cs-tabla');
    if (!cont) return;
    const lista = unidadesVisibles();
    const filas = lista.slice(0, st.limite).map(u => {
      let html = filaProducto(st.prods.get(u.id), u, false);
      if (u.miembros.length && st.expandidos.has(u.id)) {
        html += u.miembros.map(m => filaProducto(m, u, true)).join('') + filaTotalGrupo(u);
      }
      return html;
    }).join('');
    cont.innerHTML = !lista.length ? '<div class="cs-vacio">No hay productos con esos filtros.</div>' : `
      <table>
        <thead><tr><th>Código</th><th>Descripción</th>${st.verSistema ? '<th class="n">Stock sistema</th>' : ''}
          <th class="n">Stock contado</th><th class="n">${st.verSistema ? 'Diferencia' : 'Estado'}</th><th class="n">Acciones</th></tr></thead>
        <tbody>${filas}</tbody>
      </table>
      ${lista.length > st.limite ? `<div class="cs-vacio"><button class="cs-btn" data-acc="mas">Mostrar más (${lista.length - st.limite} restantes)</button></div>` : ''}`;
    sumarDesglose();
  }

  // Franja de resumen, igual que la del carrito de compras: etiqueta chica y valor.
  const dato = (titulo, valor) => `<div class="cs-dato"><small>${titulo}</small><b>${valor}</b></div>`;

  function renderInfo() {
    const el = ge('cs-info');
    if (!el) return;
    const items = [...st.enTanda.values()];
    el.innerHTML = st.tanda
      ? dato('Tanda', fecha(st.tanda.fecha_inicio)) + dato('Contados', items.length)
        + dato('Con diferencia', items.filter(i => i.delta !== 0).length)
      : dato('Tanda', 'Sin abrir: empieza con el primer conteo');
    ge('cs-acciones').innerHTML = [
      st.puedeVer ? `<button class="cs-hdr" id="cs-modo">${st.verSistema ? 'Modo empleado' : 'Salir de modo empleado'}</button>` : '',
      '<button class="cs-hdr" id="cs-pausar" style="display:none">⏸ Pausar + nueva venta</button>',
      st.tanda ? '<button class="cs-hdr principal" id="cs-terminar">Terminar tanda</button>' : '',
    ].join('');
    ge('cs-modo')?.addEventListener('click', () => {
      st.verSistema = !st.verSistema;
      mostrarTabs();
      cambiarTab('contar');
    });
    ge('cs-terminar')?.addEventListener('click', terminar);
    ge('cs-pausar').addEventListener('click', pausar);
    mostrarPausa();
  }

  // Sin nada contado ni escrito el control no empezó: no hay qué pausar.
  function mostrarPausa() {
    const boton = ge('cs-pausar');
    if (!boton) return;
    const escrito = [...(ge('cs-tabla')?.querySelectorAll('input') || [])].some(i => i.value !== i.defaultValue);
    boton.style.display = st.tanda || escrito ? '' : 'none';
  }

  function multi(nombre, titulo, opciones) {
    const sel = st.filtros[nombre];
    return `<details class="cs-multi" data-multi="${nombre}"><summary>${titulo}${sel.size ? ` (${sel.size})` : ''} ▾</summary><div>
      ${opciones.map(o => `<label><input type="checkbox" value="${esc(o.id)}" ${sel.has(o.id) ? 'checked' : ''}> ${esc(o.nombre)}</label>`).join('') || 'Sin opciones'}
    </div></details>`;
  }

  function renderContar() {
    // Solo las categorías y proveedores que tienen algún producto activo.
    st.cats.usadas.clear();
    st.provs.usadas.clear();
    st.prods.forEach(p => {
      if (!p.activo) return;
      if (st.cats.porId.has(p.categoria_id)) st.cats.usadas.add(st.cats.porId.get(p.categoria_id));
      if (st.provs.porId.has(p.proveedor_principal_id)) st.provs.usadas.add(st.provs.porId.get(p.proveedor_principal_id));
    });
    const cats = st.cats.lista();
    const provs = st.provs.lista();
    const f = st.filtros;
    ge('cs-body').innerHTML = `
      <div class="cs-scanwrap">
        <input type="text" id="cs-scan" placeholder="Escaneá o escribí un producto…" autocomplete="off">
        <div id="cs-dd"></div>
      </div>
      <div class="cs-filtros">
        ${multi('categorias', 'Categoría', cats)}
        ${multi('proveedores', 'Proveedor', provs)}
        <span>Precio</span>
        <input type="number" id="cs-min" placeholder="desde" min="0" value="${esc(f.precioMin)}">
        <input type="number" id="cs-max" placeholder="hasta" min="0" value="${esc(f.precioMax)}">
        <select id="cs-orden" aria-label="Orden">
          <option value="nombre" ${st.orden === 'nombre' ? 'selected' : ''}>Orden: por nombre</option>
          <option value="sugeridos" ${st.orden === 'sugeridos' ? 'selected' : ''}>Orden: sugeridos para contar</option>
        </select>
        <select id="cs-ultimo" aria-label="Último control">
          ${[['', 'Último control: todos'], ['nunca', 'Nunca controlados'], ['7', 'Hace más de 7 días'], ['30', 'Hace más de 30 días'], ['90', 'Hace más de 90 días']]
            .map(([v, t]) => `<option value="${v}" ${f.ultimo === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
        <label style="display:flex;gap:4px;align-items:center;"><input type="checkbox" id="cs-solo" ${f.soloContados ? 'checked' : ''}> Solo los de esta tanda</label>
      </div>
      <div id="cs-tabla"></div>`;

    ge('cs-body').querySelectorAll('[data-multi]').forEach(d => d.addEventListener('change', e => {
      const sel = f[d.dataset.multi];
      if (e.target.checked) sel.add(e.target.value); else sel.delete(e.target.value);
      d.querySelector('summary').textContent =
        `${d.dataset.multi === 'categorias' ? 'Categoría' : 'Proveedor'}${sel.size ? ` (${sel.size})` : ''} ▾`;
      refiltrar();
    }));
    ge('cs-min').addEventListener('input', e => { f.precioMin = e.target.value; refiltrar(); });
    ge('cs-max').addEventListener('input', e => { f.precioMax = e.target.value; refiltrar(); });
    ge('cs-orden').addEventListener('change', e => { st.orden = e.target.value; refiltrar(); });
    ge('cs-ultimo').addEventListener('change', e => { f.ultimo = e.target.value; refiltrar(); });
    ge('cs-solo').addEventListener('change', e => { f.soloContados = e.target.checked; refiltrar(); });

    const scan = ge('cs-scan'), dd = ge('cs-dd');
    const cerrar = () => { dd.style.display = 'none'; dd.innerHTML = ''; };
    const buscar = q => Buscador.porTexto(q, { sucursalId: st.suc, limite: 20 });
    const elegir = p => { cerrar(); scan.value = ''; irA(p.id); };
    const teclado = Buscador.attachDropdownKeyboard(scan, {
      getItems: () => dd.querySelectorAll('.sri'),
      onEscape: () => { cerrar(); scan.value = ''; },
      onEnterSinResaltado: () => {
        const q = scan.value.trim();
        if (!q) return;
        const exacto = Buscador.porCodigo(q, { sucursalId: st.suc });
        const unicos = exacto ? [exacto] : buscar(q);
        if (unicos.length === 1) elegir(unicos[0]);
        else pintarResultados(dd, unicos, elegir);
      },
    });
    scan.addEventListener('input', () => {
      teclado.reset();
      clearTimeout(st.timer);
      const q = scan.value.trim();
      // Un código de barras no abre la lista: lo resuelve el Enter del lector.
      if (q.length < 2 || /^\d{6,}$/.test(q)) return cerrar();
      st.timer = setTimeout(() => pintarResultados(dd, buscar(q), elegir), 150);
    });

    renderTabla();
    scan.focus();
  }

  function refiltrar() { st.limite = PAGINA; st.activa = null; st.panel = null; renderTabla(); }

  // ── Acciones: contar ─────────────────────────────────────────────────────
  const fila = id => [...ge('cs-tabla').querySelectorAll('tr[data-id]')].find(tr => tr.dataset.id === id);

  /** Se para en un producto (escaneo, búsqueda): abre su grupo y deja el cursor en "contado". */
  function irA(id) {
    if (!st.prods.has(id)) return;
    st.activa = id;
    st.panel = null;
    const cabeza = st.unidadDe.get(id);
    if (cabeza !== id) st.expandidos.add(cabeza);
    refrescarStock(id);
    const item = st.enTanda.get(id);
    if (porUbicacion(item) && st.ubicaciones.length) st.panel = { tipo: 'desglose', prodId: id };
    renderTabla();
    enfocar(id);
  }

  function enfocar(id) {
    const tr = fila(id);
    if (!tr) return;
    tr.scrollIntoView({ block: 'center' });
    const panel = tr.nextElementSibling;
    const input = (st.panel?.tipo === 'desglose' && st.panel.prodId === id && panel.querySelector('input[data-ubic]'))
      || tr.querySelector('.cs-pack') || tr.querySelector('.cs-qty');
    input.focus();
    input.select();
  }

  function aviso(msg, tipo = 'error') { window.SGA_Utils.showNotification(msg, tipo); }

  /** Diálogo propio: captura el teclado para que Escape/Enter no lleguen a la pantalla de atrás. */
  function preguntar(texto, opciones) {
    return new Promise(resolve => {
      const m = document.createElement('div');
      m.id = 'cs-modal';
      m.innerHTML = `<div class="cs-caja" role="dialog" aria-modal="true"><div>${texto}</div><div class="cs-botones">
        <button class="cs-btn" data-v="">Cancelar</button>
        ${opciones.map(o => `<button class="cs-btn pri" data-v="${o.v}">${o.t}</button>`).join('')}</div></div>`;
      const fin = v => { document.removeEventListener('keydown', tecla, true); st.cerrarModal = null; m.remove(); resolve(v || null); };
      const tecla = e => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); fin(null); }
        // Enter sobre un botón enfocado lo activa solo; fuera de ellos no hace nada.
        else if (e.key === 'Enter' && !m.contains(document.activeElement)) e.preventDefault();
      };
      document.addEventListener('keydown', tecla, true);
      m.addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) fin(b.dataset.v); });
      document.getElementById('cs-root').appendChild(m);
      m.querySelector('button.pri').focus();
      st.cerrarModal = () => fin(null);
    });
  }

  async function confirmar(id, desglose) {
    const p = st.prods.get(id);
    const tr = fila(id);
    const pres = Motor.presentacion(p);
    const vacio = v => String(v ?? '').trim() === '';
    const valida = v => vacio(v) || leerNumero(v) >= 0;
    const aNumero = v => vacio(v) ? 0 : leerNumero(v);
    const unidades = d => pres ? d.packs * pres.porPack + d.sueltas : d.cantidad;
    let contado = null, bultos = null;
    if (desglose) {
      const incompleta = d => pres
        ? (vacio(d.packs) && vacio(d.sueltas)) || !valida(d.packs) || !valida(d.sueltas)
        : vacio(d.cantidad) || !valida(d.cantidad);
      if (desglose.some(incompleta)) return aviso('Completá todas las ubicaciones (0 si no hay).');
      desglose = desglose.map(d => pres
        ? { ubicacionId: d.ubicacionId, packs: aNumero(d.packs), sueltas: aNumero(d.sueltas) }
        : { ubicacionId: d.ubicacionId, cantidad: aNumero(d.cantidad) });
      contado = desglose.reduce((s, d) => s + unidades(d), 0);
    } else {
      const packs = tr.querySelector('.cs-pack')?.value ?? '';
      const sueltas = tr.querySelector('.cs-qty').value;
      if ((vacio(packs) && vacio(sueltas)) || !valida(packs) || !valida(sueltas)) {
        aviso('Ingresá la cantidad contada.');
        return enfocar(id);
      }
      if (pres) bultos = { packs: aNumero(packs), sueltas: aNumero(sueltas) };
      contado = bultos ? unidades(bultos) : aNumero(sueltas);
    }

    const tipeado = desglose
      ? { ubic: Object.fromEntries(desglose.flatMap(d => ['packs', 'sueltas', 'cantidad']
          .filter(c => d[c] !== undefined).map(c => [`${d.ubicacionId}|${c}`, d[c]]))) }
      : { pack: tr.querySelector('.cs-pack')?.value, qty: tr.querySelector('.cs-qty').value };

    // Ya contado en esta tanda: ¿es otra ubicación (sumar) o una corrección (reemplazar)?
    const previo = st.enTanda.get(id);
    if (previo && previo.estado === 'pendiente' && !st.recontar.has(id)) {   // un recuento siempre reemplaza
      const que = await preguntar(`Ya contaste <b>${num(previo.stock_contado)}</b> de <b>${esc(p.nombre)}</b> en esta tanda.`,
        [{ v: 'sumar', t: `Sumar (${num(previo.stock_contado + contado)})` }, { v: 'reemplazar', t: `Reemplazar por ${num(contado)}` }]);
      if (!que) return enfocar(id);
      if (que === 'sumar') {
        contado += previo.stock_contado;
        // El detalle se suma solo si los dos conteos se hicieron de la misma forma; si no, queda el total.
        if (desglose) {
          const antes = detalleDe(previo);
          desglose = !porUbicacion(previo) ? null : desglose.map(d => {
            const a = antes.find(x => x.ubicacion_id === d.ubicacionId);
            if (!a) return d;
            if (!pres) return { ...d, cantidad: d.cantidad + a.cantidad };
            const igual = a.por_pack === pres.porPack;
            return { ...d, packs: d.packs + (igual ? a.packs : 0), sueltas: d.sueltas + (igual ? a.sueltas : a.cantidad) };
          });
        } else if (bultos) {
          if (porUbicacion(previo)) bultos = null;
          else {
            const a = bultosDe(previo, pres);
            bultos = { packs: bultos.packs + a.packs, sueltas: bultos.sueltas + a.sueltas };
          }
        }
      }
    }

    // Una venta entre la góndola y la compu haría parecer que sobra.
    let vendidoDespues = 0;
    // Si la cantidad quedó escrita durante una pausa, las ventas se miran desde entonces.
    const desde = st.desdeBorrador.get(id);
    const ventas = Motor.ventasRecientes(id, st.suc, desde ? Math.max(15, Math.ceil((Date.now() - desde) / 60000) + 1) : 15);
    if (ventas.unidades > 0) {
      const min = Math.max(1, Math.round((Date.now() - new Date(ventas.ultima).getTime()) / 60000));
      const que = await preguntar(`Se vendieron <b>${num(ventas.unidades)}</b> de <b>${esc(p.nombre)}</b> (la última hace ${min} min). ¿Esa venta fue antes o después de que contaras?`,
        [{ v: 'antes', t: 'Antes de contar' }, { v: 'despues', t: 'Después de contar' }]);
      if (!que) return enfocar(id);
      if (que === 'despues') vendidoDespues = ventas.unidades;
    }

    refrescarStock(id);
    const sistema = p.stock + vendidoDespues;
    const datos = { contado, desglose, bultos, vendidoDespues };
    if (Math.abs(contado - sistema) > 1e-9) {
      st.panel = { tipo: 'diferencia', prodId: id, sistema, contado, datos, tipeado };
      renderTabla();
      const actual = fila(id);
      if (pres) {
        actual.querySelector('.cs-pack').value = bultos ? bultos.packs : '';
        actual.querySelector('.cs-qty').value = bultos ? bultos.sueltas : contado;
        actual.querySelector('.cs-eq').textContent = `= ${num(contado)}`;
      } else actual.querySelector('.cs-qty').value = contado;
      actual.nextElementSibling.querySelector('[data-acc="aceptar"]').focus();
      return;
    }
    guardar(id, datos);
  }

  function guardar(id, datos) {
    try {
      const tanda = Motor.abrirTanda({ sucursalId: st.suc, usuarioId: st.user.id });
      const item = Motor.registrarConteo({ tandaId: tanda.id, productoId: id, sucursalId: st.suc, usuarioId: st.user.id, ...datos });
      aviso(item.delta === 0 ? 'Coincide ✔' : 'Diferencia anotada para revisar', item.delta === 0 ? 'success' : 'warning');
    } catch (e) { return aviso(e.message); }
    window.SGA_Sync?.pushPending?.();
    st.panel = null;
    st.desdeBorrador.delete(id);
    cargarConteos();
    renderInfo();
    renderTabla();
    ge('cs-scan').focus();   // listo para escanear el siguiente
  }

  function recontar(id) {
    st.panel = null;
    st.desdeBorrador.delete(id);
    renderTabla();
    const tr = fila(id);
    tr.querySelectorAll('.cs-pack, .cs-qty').forEach(i => { i.value = ''; });
    const eq = tr.querySelector('.cs-eq');
    if (eq) eq.textContent = '';
    (tr.querySelector('.cs-pack') || tr.querySelector('.cs-qty')).focus();
  }

  function crearUbicaciones(id) {
    // Id fijo: si se crean en las dos compus antes de sincronizar, no quedan duplicadas.
    Motor.guardarUbicacion({ id: `ubic:${st.suc}:gondola`, sucursalId: st.suc, nombre: 'Góndola', orden: 1 });
    Motor.guardarUbicacion({ id: `ubic:${st.suc}:deposito`, sucursalId: st.suc, nombre: 'Depósito', orden: 2 });
    window.SGA_Sync?.pushPending?.();
    cargarConteos();
    renderTabla();
    enfocar(id);
  }

  // En modo empleado no se muestran el stock ni la Revisión.
  function mostrarTabs() {
    const rev = ge('cs-tabs').querySelector('[data-tab="revision"]');
    if (rev) rev.style.display = !window.ADMIN_MODE && st.puedeVer && !st.verSistema ? 'none' : '';
  }

  // El buscador muestra el stock en sus resultados: a ciegas hay que sacarlo.
  function pintarResultados(dd, resultados, elegir) {
    Buscador.pintarDropdown(dd, resultados, elegir, { importe: p => plata(p.precio_venta) });
    if (st.verSistema) return;
    dd.querySelectorAll('.sri-stock-warn, .sri-codigo').forEach(e => {
      if (e.classList.contains('sri-stock-warn') || e.textContent.startsWith('Stock:')) e.remove();
    });
  }

  async function terminar() {
    const items = [...st.enTanda.values()];
    const ok = await preguntar(`¿Terminar la tanda? Contaste <b>${items.length}</b> productos, <b>${items.filter(i => i.delta !== 0).length}</b> con diferencia. Pasa a Revisión.`,
      [{ v: 'si', t: 'Terminar tanda' }]);
    if (!ok) return;
    Motor.terminarTanda(st.tanda.id);
    window.SGA_Sync?.pushPending?.();
    cargarConteos();
    if (st.puedeRevisar && st.verSistema) return cambiarTab('revision');
    renderInfo();
    renderTabla();
  }

  function leerDesglose(panel) {
    const porId = new Map();
    panel.querySelectorAll('input[data-ubic]').forEach(i => {
      const d = porId.get(i.dataset.ubic) || { ubicacionId: i.dataset.ubic };
      d[i.dataset.campo] = i.value;
      porId.set(i.dataset.ubic, d);
    });
    return [...porId.values()];
  }

  function sumarDesglose() {
    const total = ge('cs-total');
    if (!total) return;
    total.textContent = num([...total.closest('tr').querySelectorAll('input[data-ubic]')]
      .reduce((s, i) => s + (leerNumero(i.value) || 0) * Number(i.dataset.factor), 0));
  }

  // ── Revisión ─────────────────────────────────────────────────────────────
  // Dos secciones: primero lo que coincide (se da OK de una vez y se pliega), después las diferencias.
  // Lo ya aprobado de una tanda que sigue en revisión queda a la vista, marcado como resuelto.
  function renderRevision() {
    const pendientes = Motor.pendientes(st.suc);
    const tandas = [...new Set(pendientes.map(i => i.tanda_id))];
    if (st.sinAbierta !== null && !pendientes.length) st.sinAbierta = null;
    const todas = tandas.flatMap(t => Motor.itemsDeTanda(t));
    // Lo ya resuelto no se mezcla con lo pendiente: va plegado en "Resueltas".
    const resueltas = todas.filter(i => i.estado !== 'pendiente');
    const lineas = todas.filter(i => i.estado === 'pendiente');
    const usuarios = new Map(db().query('SELECT id, nombre FROM usuarios').map(u => [u.id, u.nombre]));
    const sin = lineas.filter(i => i.delta === 0);
    const con = lineas.filter(i => i.delta !== 0);
    const pend = lista => lista.filter(i => i.estado === 'pendiente');
    const okas = pend(sin), difs = pend(con);
    const difsAprobables = difs.filter(i => !Motor.necesitaReconteo(i));   // las de recontar no se pueden aprobar

    const netoGrupo = new Map();
    todas.filter(i => i.delta !== 0).forEach(i => {
      const g = st.unidadDe.get(i.producto_id);
      netoGrupo.set(g, (netoGrupo.get(g) || 0) + i.delta);
    });
    const valor = i => i.costo_unitario == null ? null : i.delta * i.costo_unitario;
    const total = con.reduce((s, i) => s + (valor(i) || 0), 0);
    const sinCosto = con.filter(i => valor(i) == null).length;
    const producto = i => st.prods.get(i.producto_id) || { nombre: '(producto eliminado)', codigo: '' };
    const quien = i => `<td>${esc(usuarios.get(i.usuario_id) || '—')}<br><small>${fecha(i.fecha_conteo)}</small></td>`;

    const detalle = i => textoDetalle(i) ? `<small class="cs-detalle">${esc(textoDetalle(i))}</small>` : '';

    const filasSin = sin.map(i => `<tr ${i.estado === 'pendiente' ? `data-item="${esc(i.id)}"` : ''}>
      <td>${esc(producto(i).codigo || '')}</td><td>${esc(producto(i).nombre)}</td>
      <td class="n">${num(i.stock_sistema)}</td><td class="n">${num(i.stock_contado)}${detalle(i)}</td>${quien(i)}
      <td class="n">${i.estado === 'pendiente'
        ? '<button class="cs-btn" data-rev="descartar" title="Para volver a contarlo">Descartar</button>'
        : '<span class="ok">✔ Verificado</span>'}</td></tr>`).join('');

    const filasCon = con.map(i => {
      const g = st.unidadDe.get(i.producto_id);
      const unidad = st.unidades.find(u => u.id === g);
      const abierta = i.estado === 'pendiente';
      const marcas = [];
      const recontar = abierta && Motor.necesitaReconteo(i);
      if (recontar) marcas.push('<span class="cs-tag pausada">hubo otro ajuste: recontar</span>');
      if (abierta && st.pausados.has(i.producto_id)) marcas.push('<span class="cs-tag pausada">en compra pausada</span>');
      if (unidad?.miembros.length) marcas.push(`<span class="cs-tag pend">grupo ${esc(st.prods.get(g).nombre)}: neto ${conSigno(netoGrupo.get(g))}</span>`);
      if (i.contado_original != null) marcas.push(`<span class="cs-tag">editado (decía ${num(i.contado_original)})</span>`);
      return `<tr ${abierta ? `data-item="${esc(i.id)}"` : ''}>
        <td>${esc(producto(i).codigo || '')}</td><td>${esc(producto(i).nombre)} ${marcas.join(' ')}${recontar
          ? '<small class="cs-detalle">Si no lo recontás ahora, queda pendiente y sale primero, resaltado, en el próximo control.</small>' : ''}</td>
        <td class="n">${num(i.stock_sistema)}</td>
        <td class="n">${abierta
          ? `<input class="cs-qty" data-editar inputmode="decimal" value="${i.stock_contado}" aria-label="Stock contado">`
          : num(i.stock_contado)}${detalle(i)}</td>
        <td class="n mal cs-dif">${conSigno(i.delta)}</td>
        <td class="n cs-valor">${valor(i) == null ? 'sin costo' : plata(valor(i))}</td>${quien(i)}
        <td class="n">${!abierta ? '<span class="ok">✔ Ajustado</span>' : recontar
          ? `<button class="cs-btn pri" data-rev="recontar-ahora" title="Contarlo de nuevo ahora, contra el stock de hoy">Recontar ahora</button>
             <button class="cs-btn" data-rev="ver-ajuste" title="Ver qué ajuste se hizo después del conteo">Ver ajuste</button>
             <button class="cs-btn" data-rev="descartar" title="No ajustar: para volver a contar">Descartar</button>`
          : `<button class="cs-btn pri" data-rev="aprobar">Aprobar</button>
             <button class="cs-btn" data-rev="descartar" title="No ajustar: para volver a contar">Descartar</button>`}</td></tr>${panelRevision(i)}`;
    }).join('');

    // Sin nada por confirmar, la sección de coincidencias se pliega sola.
    const verSin = st.sinAbierta ?? okas.length > 0;
    const verRes = !!st.resAbierta;
    const seccionRes = !resueltas.length ? '' : `
      <section class="cs-card" id="cs-sec-res" style="margin-top:12px;">
        <div class="cs-panel-fila">
          <button class="cs-exp" data-rev="plegar-res" aria-expanded="${verRes}" aria-label="Mostrar u ocultar">${verRes ? '−' : '+'}</button>
          <b>Resueltas (${resueltas.length})</b><span>ya aprobadas o verificadas de estas tandas</span>
        </div>
        ${verRes ? `<table style="margin-top:8px;"><thead><tr><th>Código</th><th>Descripción</th><th class="n">Sistema</th><th class="n">Contado</th>
          <th class="n">Diferencia</th><th>Contó</th><th class="n">Estado</th></tr></thead><tbody>${resueltas.map(i => `<tr>
          <td>${esc(producto(i).codigo || '')}</td><td>${esc(producto(i).nombre)}</td>
          <td class="n">${num(i.stock_sistema)}</td><td class="n">${num(i.stock_contado)}</td>
          <td class="n">${i.delta === 0 ? '—' : conSigno(i.delta)}</td>${quien(i)}
          <td class="n"><span class="ok">${i.delta === 0 ? '✔ Verificado' : '✔ Ajustado'}</span></td></tr>`).join('')}</tbody></table>` : ''}
      </section>`;
    const seccionSin = !sin.length ? '' : `
      <section class="cs-card" id="cs-sec-sin" style="margin-bottom:12px;">
        <div class="cs-panel-fila">
          <button class="cs-exp" data-rev="plegar-sin" aria-expanded="${verSin}" aria-label="Mostrar u ocultar">${verSin ? '−' : '+'}</button>
          <b>Sin diferencia (${sin.length})</b>
          ${okas.length ? `<button class="cs-btn pri" style="margin-left:auto;" data-rev="ok-todos">Dar OK a los ${okas.length}</button>`
            : '<span class="ok" style="margin-left:auto;">✔ Todos verificados</span>'}
        </div>
        ${verSin ? `<table style="margin-top:8px;"><thead><tr><th>Código</th><th>Descripción</th><th class="n">Sistema</th><th class="n">Contado</th>
          <th>Contó</th><th class="n">Acciones</th></tr></thead><tbody>${filasSin}</tbody></table>` : ''}
      </section>`;
    const seccionCon = !con.length ? '' : `
      <section class="cs-card" id="cs-sec-con">
        <div class="cs-panel-fila">
          <b>Con diferencia (${con.length})</b>
          <span>a costo: <b class="${total < 0 ? 'mal' : ''}">${plata(total)}</b>${sinCosto ? ` (${sinCosto} sin costo)` : ''}</span>
          ${difsAprobables.length ? `<button class="cs-btn pri" style="margin-left:auto;" data-rev="todas">Aprobar ${difsAprobables.length === 1 ? 'la diferencia' : `las ${difsAprobables.length} diferencias`}</button>` : ''}
        </div>
        <table style="margin-top:8px;"><thead><tr><th>Código</th><th>Descripción</th><th class="n">Sistema</th><th class="n">Contado</th>
          <th class="n">Diferencia</th><th class="n">A costo</th><th>Contó</th><th class="n">Acciones</th></tr></thead><tbody>${filasCon}</tbody></table>
      </section>`;

    ge('cs-acciones').innerHTML = '';
    ge('cs-info').innerHTML = dato('Líneas sin resolver', pendientes.length)
      + (con.length ? dato('Con diferencia', con.length) + dato('A costo', plata(total)) : '');
    // Redibujar no tiene que devolver la lista al principio.
    const bajada = ge('cs-body').querySelector('.cs-revision')?.scrollTop || 0;
    ge('cs-body').innerHTML = `<div class="cs-revision">${!pendientes.length
      ? '<div class="cs-card cs-vacio">No hay conteos pendientes de revisión.</div>'
      : seccionSin + seccionCon + seccionRes}</div>`;
    st.lineas = { okas: okas.map(i => i.id), difs: difsAprobables.map(i => i.id) };
    renderInforme();
    ge('cs-body').querySelector('.cs-revision').scrollTop = bajada;
  }

  // Panel que se abre debajo de una línea "hubo otro ajuste": ver qué pasó, o contarla de nuevo ahí mismo.
  function panelRevision(i) {
    const pn = st.revPanel;
    if (!pn || pn.itemId !== i.id) return '';
    const nombre = (st.prods.get(i.producto_id) || { nombre: '(producto eliminado)' }).nombre;
    const hoy = Motor.stockActual(i.producto_id, i.sucursal_id);
    if (pn.tipo === 'ajuste') {
      const aj = Motor.ajustesPosteriores(i);
      return `<tr class="cs-rev-panel" data-item="${esc(i.id)}"><td colspan="8">
        <div class="cs-panel-fila"><span>Se contó el <b>${fecha(i.fecha_conteo)}</b>: sistema ${num(i.stock_sistema)}, contado ${num(i.stock_contado)} (<b>${conSigno(i.delta)}</b>).
          Después se ajustó el stock de otra forma:</span></div>
        <table style="margin:8px 0;"><thead><tr><th>Cuándo</th><th>Qué</th><th class="n">Cantidad</th><th>Motivo</th><th>Quién</th></tr></thead><tbody>
          ${aj.map(a => `<tr><td>${fecha(a.fecha)}</td><td>${esc(a.etiqueta)}</td><td class="n ${a.delta < 0 ? 'mal' : ''}">${conSigno(a.delta)}</td>
            <td>${esc(a.motivo || '')}</td><td>${esc(a.usuario || '—')}</td></tr>`).join('')
            || '<tr><td colspan="5">No se encontró el ajuste (puede estar todavía sin sincronizar).</td></tr>'}
        </tbody></table>
        <div class="cs-panel-fila"><span>Stock hoy: <b>${num(hoy)}</b>. Aprobar este conteo ajustaría dos veces lo mismo: hay que contarlo de nuevo.</span>
          <button class="cs-btn pri" data-rev="recontar-ahora">Recontar ahora</button>
          <button class="cs-btn" data-rev="cerrar-panel">Cerrar</button></div></td></tr>`;
    }
    return `<tr class="cs-rev-panel" data-item="${esc(i.id)}"><td colspan="8"><div class="cs-panel-fila">
      <span>Contá <b>${esc(nombre)}</b> de nuevo. Stock en el sistema hoy: <b>${num(hoy)}</b>.</span>
      <label>Contado ahora (unidades) <input class="cs-recuento" data-recuento inputmode="decimal" autocomplete="off" aria-label="Stock contado ahora"></label>
      <button class="cs-btn pri" data-rev="confirmar-recuento">Confirmar</button>
      <button class="cs-btn" data-rev="cerrar-panel">Cancelar</button>
      <small class="cs-detalle">Reemplaza el conteo anterior: la diferencia se calcula contra el stock de hoy y después se aprueba como cualquier otra.</small>
    </div></td></tr>`;
  }

  function confirmarRecuento(itemId) {
    const campo = ge('cs-body').querySelector('input[data-recuento]');
    const v = String(campo?.value ?? '').trim();
    if (!v || !(leerNumero(v) >= 0)) { aviso('Ingresá la cantidad contada.'); return campo?.focus(); }
    let it;
    try { it = Motor.recontarAhora({ itemId, contado: v, usuarioId: st.user.id }); }
    catch (e) { return aviso(e.message); }
    st.revPanel = null;
    window.SGA_Sync?.pushPending?.();
    aviso(it.delta === 0 ? 'Coincide ✔ con el sistema' : `Nueva diferencia: ${conSigno(it.delta)}`, it.delta === 0 ? 'success' : 'warning');
    cargarDatos();
    renderRevision();
  }

  // El informe se abre solo al terminar de resolver una tanda (o al elegirlo) y se va con "Cerrar"
  // o al cambiar de pestaña: no tiene que quedar a la vista mientras se revisa otra cosa.
  function renderInforme() {
    const tandas = Motor.tandasConInforme(st.suc);
    if (!tandas.length) return;
    const id = st.informe;
    const caja = document.createElement('div');
    caja.className = 'cs-card';
    caja.id = 'cs-informe';
    caja.style.marginTop = '10px';
    caja.innerHTML = `<div class="cs-panel-fila">
        <b>${id ? 'Informe de la tanda' : 'Informes anteriores'}</b>
        <select id="cs-informe-sel" style="width:auto;">
          <option value="">— elegir —</option>
          ${tandas.map(t => `<option value="${esc(t.id)}" ${t.id === id ? 'selected' : ''}>${fecha(t.fecha_inicio)} · ${t.lineas} productos, ${t.con_dif} con diferencia</option>`).join('')}
        </select>
        ${id ? '<button class="cs-btn pri" data-rev="pdf">↓ PDF</button><button class="cs-btn" style="margin-left:auto;" data-rev="cerrar-informe">✕ Cerrar</button>' : ''}
      </div>
      ${id ? '<iframe id="cs-informe-vista" title="Vista previa del informe" style="width:100%;height:520px;border:1px solid #ddd;margin-top:10px;background:#fff;"></iframe>' : ''}`;
    ge('cs-body').querySelector('.cs-revision').appendChild(caja);
    if (id) ge('cs-informe-vista').srcdoc = documentoInforme(id);
  }

  function documentoInforme(tandaId) {
    const d = analizar({ sucursalId: st.suc, desde: '0000', hasta: '9999', tandaId });
    const t = d.tandas.find(x => x.id === tandaId);
    return documento(d, `Tanda del ${fecha(t?.inicio)}`);
  }

  // Si al resolver ya no queda nada de una tanda, se termina y se muestra su informe.
  function cerrarResueltas(tandaIds) {
    for (const id of tandaIds) {
      if (Motor.itemsDeTanda(id).some(i => i.estado === 'pendiente')) continue;
      if (Motor.tanda(id)?.estado === 'abierta') Motor.terminarTanda(id);
      if (Motor.itemsDeTanda(id).length) st.informe = id;
    }
  }

  function aprobar(ids) {
    const tandas = new Set(ids.map(id => Motor.item(id)?.tanda_id).filter(Boolean));
    const r = Motor.aprobar(ids, st.user.id);
    cerrarResueltas(tandas);
    window.SGA_Sync?.pushPending?.();
    const recontar = r.omitidos.filter(o => o.motivo === 'recontar').length;
    if (r.aprobados.length) aviso(`${r.aprobados.length} aprobado${r.aprobados.length === 1 ? '' : 's'}`, 'success');
    if (recontar) aviso(`${recontar} no se aprobaron: hubo otro ajuste después, hay que recontar.`, 'warning');
    cargarDatos();
    renderRevision();
  }

  async function accionRevision(accion, itemId) {
    if (accion === 'cerrar-informe') { st.informe = null; return renderRevision(); }
    if (accion === 'plegar-res') { st.resAbierta = !st.resAbierta; return renderRevision(); }
    if (accion === 'plegar-sin') {
      st.sinAbierta = !(st.sinAbierta ?? st.lineas.okas.length > 0);
      return renderRevision();
    }
    if (accion === 'aprobar') return aprobar([itemId]);
    if (accion === 'ver-ajuste' || accion === 'recontar-ahora') {
      st.revPanel = { itemId, tipo: accion === 'ver-ajuste' ? 'ajuste' : 'recontar' };
      renderRevision();
      return ge('cs-body').querySelector('input[data-recuento]')?.focus();
    }
    if (accion === 'cerrar-panel') { st.revPanel = null; return renderRevision(); }
    if (accion === 'confirmar-recuento') return confirmarRecuento(itemId);
    if (accion === 'pdf') return (window.SGA_Impresion || Impresion).imprimirHTML(documentoInforme(st.informe));
    if (accion === 'ok-todos') { st.sinAbierta = null; return aprobar(st.lineas.okas); }
    if (accion === 'todas') {
      const ok = await preguntar(`Se va a ajustar el stock de <b>${st.lineas.difs.length}</b> productos. ¿Seguro?`,
        [{ v: 'si', t: 'Aprobar y ajustar' }]);
      return ok ? aprobar(st.lineas.difs) : null;
    }
    if (accion === 'descartar') {
      const ok = await preguntar('¿Descartar este conteo? El stock no se modifica.', [{ v: 'si', t: 'Descartar' }]);
      if (!ok) return;
      const tandaId = Motor.item(itemId)?.tanda_id;
      Motor.descartar(itemId, st.user.id);
      cerrarResueltas([tandaId].filter(Boolean));
      window.SGA_Sync?.pushPending?.();
      cargarDatos();
      renderRevision();
    }
  }

  // ── Eventos ──────────────────────────────────────────────────────────────
  function alClic(e) {
    if (e.target.closest('#cs-modal')) return;
    if (e.target.closest('#cs-volver')) { window.location.hash = '#inicio'; return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) return cambiarTab(tab.dataset.tab);
    const rev = e.target.closest('[data-rev]');
    if (rev) return accionRevision(rev.dataset.rev, rev.closest('tr[data-item]')?.dataset.item);
    const b = e.target.closest('[data-acc]');
    if (!b) return;
    const acc = b.dataset.acc;
    if (acc === 'mas') { st.limite += PAGINA; return renderTabla(); }
    const tr = b.closest('tr');
    const id = tr.dataset.id || tr.previousElementSibling.dataset.id;
    if (acc === 'expandir') {
      if (!st.expandidos.delete(id)) st.expandidos.add(id);
      return renderTabla();
    }
    if (acc === 'refrescar') { refrescarStock(id); st.activa = id; renderTabla(); return enfocar(id); }
    if (acc === 'confirmar') return confirmar(id);
    if (acc === 'crear-ubicaciones') return crearUbicaciones(id);
    if (acc === 'desglosar') { st.panel = { tipo: 'desglose', prodId: id }; st.activa = id; renderTabla(); return enfocar(id); }
    if (acc === 'confirmar-desglose') return confirmar(id, leerDesglose(tr));
    if (acc === 'recontar') return recontar(id);
    if (acc === 'aceptar') return guardar(id, st.panel.datos);
  }

  function alTeclear(e) {
    const t = e.target;
    if (t.matches('input[data-recuento]')) {
      if (e.key === 'Enter') { e.preventDefault(); confirmarRecuento(t.closest('tr').dataset.item); }
      else if (e.key === 'Escape') { e.stopPropagation(); st.revPanel = null; renderRevision(); }
      return;
    }
    if (t.matches('input[data-ubic]')) {
      const panel = t.closest('tr');
      if (e.key === 'Escape') return recontar(panel.previousElementSibling.dataset.id);
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const campos = [...panel.querySelectorAll('input[data-ubic]')];
      const sig = campos[campos.indexOf(t) + 1];
      if (sig) { sig.focus(); sig.select(); }
      else confirmar(panel.previousElementSibling.dataset.id, leerDesglose(panel));
      return;
    }
    if (t.closest('tr.cs-panel') && e.key === 'Escape') return recontar(t.closest('tr').previousElementSibling.dataset.id);
    if (!t.matches('.cs-qty, .cs-pack') || t.matches('[data-editar]') || e.key !== 'Enter') return;
    e.preventDefault();
    const id = t.closest('tr').dataset.id;
    // Si se escaneó otro producto con el cursor parado acá, el código cae en este campo.
    const v = t.value.trim();
    if (/^\d{6,}$/.test(v)) {
      const otro = Buscador.porCodigo(v, { sucursalId: st.suc });
      if (otro) { t.value = t.defaultValue; return irA(otro.id); }
    }
    if (t.matches('.cs-pack')) {
      const sueltas = t.closest('tr').querySelector('.cs-qty');
      sueltas.focus();
      return sueltas.select();
    }
    confirmar(id);
  }

  function alCambiar(e) {
    if (e.target.id === 'cs-informe-sel') { st.informe = e.target.value || null; return renderRevision(); }
    if (!e.target.matches('[data-editar]')) return;
    const tr = e.target.closest('tr');
    try {
      const i = Motor.corregirConteo({ itemId: tr.dataset.item, contado: e.target.value });
      window.SGA_Sync?.pushPending?.();
      // Se actualiza la fila sin redibujar: redibujar se comía el clic en "Aprobar" que sigue.
      tr.querySelector('.cs-dif').textContent = conSigno(i.delta);
      tr.querySelector('.cs-valor').textContent = i.costo_unitario == null ? 'sin costo' : plata(i.delta * i.costo_unitario);
    } catch (err) {
      aviso(err.message);
      e.target.value = Motor.item(tr.dataset.item)?.stock_contado ?? '';
    }
  }

  function alEnfocar(e) {
    if (!e.target.matches('.cs-qty, .cs-pack') || e.target.matches('[data-editar]')) return;
    const tr = e.target.closest('tr');
    const id = tr.dataset.id;
    // La fila se actualiza sola al pararse en ella (ventas hechas mientras tanto).
    refrescarStock(id);
    const celda = tr.querySelector('.cs-sistema');
    if (celda) celda.firstChild.textContent = num(st.prods.get(id).stock) + ' ';
    st.activa = id;
    ge('cs-tabla').querySelectorAll('tr.activa').forEach(x => x.classList.remove('activa'));
    tr.classList.add('activa');
  }

  function alEscribir(e) {
    mostrarPausa();
    if (e.target.matches('input[data-ubic]')) return sumarDesglose();
    const caja = e.target.closest('.cs-bultos');
    if (!caja) return;
    const eq = caja.querySelector('.cs-eq');
    const packs = caja.querySelector('.cs-pack').value, sueltas = caja.querySelector('.cs-qty').value;
    const total = (leerNumero(packs) || 0) * Number(eq.dataset.factor) + (leerNumero(sueltas) || 0);
    eq.textContent = packs.trim() || sueltas.trim() ? `= ${num(total)}` : '';
  }

  function cambiarTab(tab) {
    st.tab = tab;
    st.panel = null;
    st.revPanel = null;
    st.informe = null;
    ge('cs-tabs').querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
    ge('cs-titulo').textContent = `Control de Stock — ${tab === 'contar' ? 'Conteo' : 'Revisión'}`;
    cargarDatos();
    if (tab === 'contar') { renderInfo(); renderContar(); } else renderRevision();
  }

  // ── Ciclo de vida ────────────────────────────────────────────────────────
  function init() {
    const user = window.SGA_Auth.getCurrentUser();
    const root = ge('cs-root');
    st = {
      user, suc: user.sucursal_id || '1', orden: 'nombre', limite: PAGINA, activa: null, panel: null, revPanel: null, recontar: new Set(),
      expandidos: new Set(), timer: null, cerrarModal: null,
      puedeVer: window.SGA_Permisos.can('can_control_stock_ver_sistema'),
      verSistema: window.SGA_Permisos.can('can_control_stock_ver_sistema'),
      informe: null, sinAbierta: null, desdeBorrador: new Map(), pausado: false,
      puedeRevisar: user.rol === 'admin',
      filtros: { categorias: new Set(), proveedores: new Set(), precioMin: '', precioMax: '', ultimo: '', soloContados: false },
    };
    const tabs = [];
    if (!window.ADMIN_MODE) tabs.push(['contar', 'Contar']);
    if (st.puedeRevisar) tabs.push(['revision', 'Revisión']);
    if (!tabs.length) {
      ge('cs-body').innerHTML = '<div class="alert alert-danger">Se cuenta desde el POS del local.</div>';
      root.addEventListener('click', alClic);
      return;
    }
    ge('cs-tabs').innerHTML = tabs.map(([v, t]) => `<button class="cs-hdr" data-tab="${v}">${t}</button>`).join('');
    root.addEventListener('click', alClic);
    root.addEventListener('keydown', alTeclear);
    root.addEventListener('change', alCambiar);
    root.addEventListener('focusin', alEnfocar);
    root.addEventListener('input', alEscribir);
    const g = tabs[0][0] === 'contar' ? tomarEstado() : null;
    if (g) {
      Object.assign(st, { orden: g.orden, limite: g.limite, expandidos: new Set(g.expandidos), verSistema: st.puedeVer && !g.empleado });
      st.filtros = { ...g.filtros, categorias: new Set(g.filtros.categorias), proveedores: new Set(g.filtros.proveedores) };
    }
    mostrarTabs();
    cambiarTab(tabs[0][0]);
    if (g) reponerBorrador(g);
  }

  // Los listeners están en #cs-root (se van con la vista); lo único global es el del diálogo.
  function destroy() {
    st?.cerrarModal?.();
    if (st) guardarEstado();
    clearTimeout(st?.timer);
  }

  return { init, destroy };
})();

export default ControlStock;

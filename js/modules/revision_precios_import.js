/**
 * revision_precios_import.js — Revisión de precios por Excel (Informes → Precios y Etiquetas).
 *
 * El dueño baja el Excel del informe, completa la columna "Nuevo precio" y lo vuelve a subir:
 *   · un número  → ese pasa a ser el precio de venta (queda además como "confirmado hoy");
 *   · "ok"       → el precio actual está bien: solo se marca como revisado hoy (productos.precio_revisado_en).
 *   · vacío      → no se toca.
 * Antes de guardar muestra una vista previa y deja destildar lo que no se quiere.
 *
 * Los productos se encuentran por código de barras (columna "Código" y, si no, los de
 * "Todos los códigos") con el motor único de búsqueda. Expone window.SGA_RevisionPrecios.
 */
import Buscador from './buscador_productos.js?v=4';
import Familia from './familia.js';

const SGA_RevisionPrecios = (() => {
  'use strict';

  const ge = id => document.getElementById(id);
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const peso = n => window.SGA_Utils.formatCurrency(n || 0);
  const norm = s => window.SGA_Utils.sinTildes(String(s ?? '')).toLowerCase().trim();

  /** "3000" | 3000 | "$ 3.000,50" | "3000.5" → número, o null si no es un número. */
  function leerNumero(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let s = String(v ?? '').replace(/[$\s]/g, '');
    if (!s || !/^[\d.,]+$/.test(s)) return null;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
    const n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  /** Filas del Excel → [{fila, codigos, nombre, precioExcel, accion:'precio'|'ok'|'invalido', nuevo, texto}] */
  function interpretar(matriz) {
    const cab = (matriz[0] || []).map(norm);
    const col = (...opciones) => cab.findIndex(c => opciones.includes(c));
    const iCod = col('codigo'), iTodos = col('todos los codigos'), iNom = col('nombre');
    const iAct = col('precio actual'), iNuevo = col('nuevo precio');
    if (iNuevo < 0 || (iCod < 0 && iTodos < 0)) return { error: 'No encontré las columnas "Código" y "Nuevo precio". ¿Es el Excel del informe Precios y Etiquetas?' };

    const filas = [];
    for (let i = 1; i < matriz.length; i++) {
      const r = matriz[i] || [];
      const crudo = r[iNuevo];
      if (crudo == null || String(crudo).trim() === '') continue;
      const codigos = [];
      [iCod >= 0 ? r[iCod] : '', iTodos >= 0 ? r[iTodos] : ''].forEach(v =>
        String(v ?? '').split(/[;,\s]+/).map(c => c.trim()).filter(Boolean).forEach(c => { if (!codigos.includes(c)) codigos.push(c); }));
      const base = { fila: i + 1, codigos, nombre: iNom >= 0 ? String(r[iNom] ?? '') : '',
                     precioExcel: iAct >= 0 ? leerNumero(r[iAct]) : null, texto: String(crudo).trim() };
      if (norm(crudo) === 'ok') { filas.push({ ...base, accion: 'ok' }); continue; }
      const n = leerNumero(crudo);
      if (n !== null && n > 0) filas.push({ ...base, accion: 'precio', nuevo: window.SGA_Utils.roundMoney(n) });
      else filas.push({ ...base, accion: 'invalido' });
    }
    return { filas };
  }

  function buscarProducto(codigos) {
    for (const c of codigos) {
      const p = Buscador.porCodigo(c);
      if (p) return p;
    }
    return null;
  }

  /** Une cada fila con su producto del sistema y arma los avisos. */
  function armarVistaPrevia(filas) {
    return filas.map(f => {
      if (f.accion === 'invalido') return { ...f, aviso: `"${f.texto}" no es ni un número ni "ok"`, marcar: false, problema: true };
      const p = buscarProducto(f.codigos);
      if (!p) return { ...f, aviso: 'No encontré el producto en el sistema', marcar: false, problema: true };
      const actual = parseFloat(p.precio_venta) || 0;
      const avisos = [];
      let marcar = true;
      if (f.precioExcel !== null && Math.abs(f.precioExcel - actual) > 0.005) {
        avisos.push(`el precio cambió desde que bajaste el Excel (era ${peso(f.precioExcel)}, hoy ${peso(actual)})`);
        marcar = false;
      }
      if (f.accion === 'precio' && Math.abs(f.nuevo - actual) < 0.005) avisos.push('ya tiene ese precio: solo se marca como confirmado');
      const costo = parseFloat(p.costo) || 0;
      if (f.accion === 'precio' && costo > 0 && f.nuevo < costo) avisos.push(`queda por debajo del costo (${peso(costo)})`);
      if (f.accion === 'precio' && Familia.tieneFamilia(p.id)) avisos.push('es de una familia: el resto de la familia no se toca');
      return { ...f, producto: p, actual, aviso: avisos.join(' · '), marcar, problema: false };
    });
  }

  /** Guarda lo elegido. Devuelve {precios, oks}. Cada fila lleva `producto` y `accion`. */
  function aplicar(items) {
    const ahora = window.SGA_Utils.formatISODate(new Date());
    let precios = 0, oks = 0;
    window.SGA_DB.conOrigenCambio({ origen: 'revision_excel', detalle: 'Informes → Precios y Etiquetas → revisión por Excel' }, () => {
      for (const it of items) {
        const id = it.producto.id;
        if (it.accion === 'precio' && Math.abs(it.nuevo - it.actual) >= 0.005) {
          window.SGA_DB.run(
            `UPDATE productos SET precio_venta=?, ultima_modificacion_precio=?, precio_revisado_en=?, sync_status='pending', updated_at=? WHERE id=?`,
            [it.nuevo, ahora, ahora, ahora, id]);
          precios++;
        } else {
          window.SGA_DB.run(
            `UPDATE productos SET precio_revisado_en=?, sync_status='pending', updated_at=? WHERE id=?`, [ahora, ahora, id]);
          oks++;
        }
      }
    });
    return { precios, oks };
  }

  /** Marca un producto como "precio revisado y OK" hoy (botón OK del informe). */
  function marcarOk(productoId) {
    const ahora = window.SGA_Utils.formatISODate(new Date());
    window.SGA_DB.run(
      `UPDATE productos SET precio_revisado_en=?, sync_status='pending', updated_at=? WHERE id=?`, [ahora, ahora, productoId]);
    return ahora;
  }

  function vistaHTML(items) {
    const filas = items.map((it, i) => {
      const accion = it.accion === 'ok' ? '<b style="color:#2e7d32">OK (precio bien)</b>'
        : it.accion === 'precio' ? `<b>${peso(it.actual ?? it.precioExcel)} → ${peso(it.nuevo)}</b>` : '—';
      return `<tr style="${it.problema ? 'background:#fdecea' : it.aviso ? 'background:#fff8e1' : ''}">
        <td><input type="checkbox" data-rp-i="${i}" ${it.marcar ? 'checked' : ''} ${it.problema ? 'disabled' : ''} aria-label="Aplicar fila ${it.fila}"></td>
        <td>${esc(it.producto?.nombre || it.nombre)}<div style="font-size:11px;color:#667">fila ${it.fila}</div></td>
        <td>${accion}</td>
        <td style="font-size:12px;color:${it.problema ? '#b71c1c' : '#8a5a00'}">${esc(it.aviso)}</td></tr>`;
    }).join('');
    return `<table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="text-align:left;font-size:11px;text-transform:uppercase;color:#556;background:#f1f4f8">
        <th style="padding:6px"></th><th>Producto</th><th>Qué se hace</th><th>Aviso</th></tr></thead>
      <tbody>${filas}</tbody></table>`;
  }

  /** Abre la ventana: elegir archivo → vista previa → aplicar. alTerminar() se llama si se guardó algo. */
  function abrir({ alTerminar } = {}) {
    if (!window.XLSX) { alert('Librería XLSX no disponible.'); return; }
    ge('sga-revprecios-overlay')?.remove();
    const ov = document.createElement('div');
    ov.id = 'sga-revprecios-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px';
    ov.innerHTML = `<div role="dialog" aria-modal="true" aria-label="Revisión de precios por Excel"
        style="background:#fff;border-radius:10px;width:min(980px,100%);max-height:100%;display:flex;flex-direction:column;overflow:hidden">
      <div style="padding:12px 16px;border-bottom:1px solid #e0e6ee;display:flex;align-items:center;gap:8px">
        <b style="color:#1a2e4a;font-size:15px;margin-right:auto">Revisión de precios por Excel</b>
        <button class="btn btn-sm" id="rp-cerrar">Cerrar</button>
      </div>
      <div id="rp-cuerpo" style="padding:16px;overflow:auto">
        <p style="margin:0 0 10px;font-size:13px;color:#445">Subí el Excel del informe (<b>↓ Excel</b>) con la columna <b>Nuevo precio</b> completa:
          un <b>número</b> cambia el precio de venta; <b>ok</b> deja el precio como está y lo marca como revisado hoy; vacío no toca nada.</p>
        <input type="file" id="rp-archivo" accept=".xlsx,.xls">
      </div>
      <div id="rp-pie" style="padding:10px 16px;border-top:1px solid #e0e6ee;display:none;gap:8px;align-items:center">
        <span id="rp-resumen" style="margin-right:auto;font-size:13px;color:#334"></span>
        <button class="btn btn-sm" id="rp-cancelar">Cancelar</button>
        <button class="btn btn-sm" id="rp-aplicar" style="background:#1565c0;color:#fff">Aplicar</button>
      </div>
    </div>`;
    document.body.appendChild(ov);

    const cerrar = () => { window.removeEventListener('keydown', tecla, true); ov.remove(); };
    const tecla = e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); cerrar(); } };
    window.addEventListener('keydown', tecla, true);
    ge('rp-cerrar').addEventListener('click', cerrar);
    ge('rp-cancelar').addEventListener('click', cerrar);

    let items = [];
    const resumen = () => {
      const marc = items.filter(it => it.marcar && !it.problema);
      const nPrecio = marc.filter(it => it.accion === 'precio' && Math.abs(it.nuevo - it.actual) >= 0.005).length;
      ge('rp-resumen').textContent = `${nPrecio} cambian de precio · ${marc.length - nPrecio} se marcan como revisados · ${items.filter(i => i.problema).length} con problema (no se aplican)`;
      ge('rp-aplicar').disabled = marc.length === 0;
    };

    ge('rp-archivo').addEventListener('change', async e => {
      const archivo = e.target.files?.[0];
      if (!archivo) return;
      let matriz;
      try {
        const wb = window.XLSX.read(await archivo.arrayBuffer(), { type: 'array' });
        matriz = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
      } catch (err) { alert('No pude leer el archivo: ' + err.message); return; }
      const r = interpretar(matriz);
      if (r.error) { alert(r.error); return; }
      if (!r.filas.length) { alert('La columna "Nuevo precio" está vacía: no hay nada para aplicar.'); return; }
      items = armarVistaPrevia(r.filas);
      ge('rp-cuerpo').innerHTML = vistaHTML(items);
      ge('rp-pie').style.display = 'flex';
      ge('rp-cuerpo').querySelectorAll('[data-rp-i]').forEach(chk =>
        chk.addEventListener('change', () => { items[+chk.dataset.rpI].marcar = chk.checked; resumen(); }));
      resumen();
    });

    ge('rp-aplicar').addEventListener('click', () => {
      const elegidos = items.filter(it => it.marcar && !it.problema);
      if (!elegidos.length) return;
      try {
        const r = aplicar(elegidos);
        window.SGA_Utils.showNotification(`${r.precios} precios cambiados · ${r.oks} marcados como revisados`, 'success', 4000);
        cerrar();
        if (typeof alTerminar === 'function') alTerminar();
      } catch (err) { alert('No se pudo guardar: ' + err.message); }
    });
  }

  return { abrir, interpretar, armarVistaPrevia, aplicar, marcarOk };
})();

window.SGA_RevisionPrecios = SGA_RevisionPrecios;
export default SGA_RevisionPrecios;

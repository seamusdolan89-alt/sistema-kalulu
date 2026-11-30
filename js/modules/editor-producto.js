/**
 * editor-producto.js — Full-page Product Editor
 *
 * Replaces the main app shell's aside and header temporarily to render
 * a multi-section product editor. Navigating away restores the shell.
 */

import Familia from './familia.js';
import GruposSustitutos from './grupos_sustitutos.js';

const EditorProducto = (() => {
  'use strict';

  const SECTIONS = [
    { id: 'datos-basicos',  icon: '📋', label: 'Datos Básicos' },
    { id: 'precios',        icon: '💰', label: 'Precios y Costos' },
    { id: 'familia',        icon: '👨‍👩‍👧', label: 'Familia' },
    { id: 'stock',          icon: '📦', label: 'Stock' },
    { id: 'sustitutos',     icon: '🔄', label: 'Sustitutos' },
    { id: 'promociones',    icon: '🏷️', label: 'Promociones' },
    { id: 'vencimientos',   icon: '📅', label: 'Vencimientos' },
    { id: 'transacciones',  icon: '📊', label: 'Transacciones' },
    { id: 'historial-precios', icon: '📈', label: 'Historial de precios' },
    { id: 'imagen',        icon: '🖼️', label: 'Imagen' },
  ];

  const state = {
    productoId: null,
    isNew: false,
    producto: null,
    barcodes: [],
    barcodesDeleted: [],
    stock: [],
    sustitutos: [],
    categorias: [],
    proveedores: [],
    sucursales: [],
    currentSection: 'datos-basicos',
    dirty: false,
    imagenBase64: null,
    imagenDeleted: false,
  };

  const ge = (id) => document.getElementById(id);
  const qs = (sel) => document.querySelector(sel);

  const escapeHtml = (str) =>
    String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // ── INIT ───────────────────────────────────────────────────────────────────

  const init = (params) => {
    const productoId = params && params[0];
    if (!productoId) { window.location.hash = '#productos'; return; }
    if (productoId === 'new') { initNewProduct(); return; }
    loadEditorData(productoId);
  };

  const BLANK_PRODUCTO = {
    id: null, nombre: '', descripcion: '',
    categoria_id: null, categoria_nombre: null,
    proveedor_principal_id: null, proveedor_nombre: null, proveedor_alternativo_id: null,
    unidad_medida: 'unidad',
    costo: 0, costo_paquete: 0, precio_venta: 0, iva: '', markup_fijo: null,
    stock_minimo: 0, stock_alerta: 0,
    cant_pedido: 0, pedido_unidad: 'unidad', pedido_unidades_por_paquete: null,
    activo: 1, es_madre: 0, producto_madre_id: null, precio_independiente: 0,
    unidad_compra: 'Unidad', unidades_por_paquete_compra: 1, unidad_venta: 'Unidad',
    precio_lista_por: 'Unidad', precio_lista_divisor: 1,
    es_oferta: 0, oferta_desde: null, oferta_hasta: null,
    imagen: null, ultima_modificacion_precio: null,
  };

  const initNewProduct = () => {
    state.productoId      = null;
    state.isNew           = true;
    state.producto        = Object.assign({}, BLANK_PRODUCTO);
    state.categorias      = window.SGA_DB.query('SELECT id, nombre FROM categorias ORDER BY nombre');
    state.proveedores     = window.SGA_DB.query('SELECT id, razon_social FROM proveedores WHERE activo = 1 ORDER BY razon_social');
    state.sucursales      = window.SGA_DB.query('SELECT id, nombre FROM sucursales WHERE activa = 1 ORDER BY nombre');
    state.barcodes        = [];
    state.barcodesDeleted = [];
    state.dirty           = false;
    state.imagenBase64    = null;
    state.imagenDeleted   = false;
    setupAppShell();
    renderContent();
    switchSection('datos-basicos');
    attachEvents();
    // Las dos corren solo en 'change'/'input' (ver attachEvents) -- sin este
    // llamado inicial, "Costo por unidad de compra" y "Pedido sugerido"
    // arrancaban siempre visibles por defecto hasta que el usuario tocara el
    // selector de unidad, sin importar el valor real guardado (bug real,
    // 3/10/2026: el dueño vio el campo de costo por unidad de compra con un
    // valor viejo en un producto con unidad_compra='Unidad', donde debería
    // estar oculto).
    updatePresEditorUI();
    updatePedidoUnidadUI();
  };

  const loadEditorData = (productoId) => {
    state.isNew      = false;
    state.productoId = productoId;

    const rows = window.SGA_DB.query(`
      SELECT p.*,
        cat.nombre AS categoria_nombre,
        prov.razon_social AS proveedor_nombre
      FROM productos p
      LEFT JOIN categorias cat ON cat.id = p.categoria_id
      LEFT JOIN proveedores prov ON prov.id = p.proveedor_principal_id
      WHERE p.id = ?
    `, [productoId]);

    if (!rows.length) {
      alert('Producto no encontrado');
      window.location.hash = '#productos';
      return;
    }

    state.producto       = rows[0];
    state.categorias     = window.SGA_DB.query('SELECT id, nombre FROM categorias ORDER BY nombre');
    state.proveedores    = window.SGA_DB.query('SELECT id, razon_social FROM proveedores WHERE activo = 1 ORDER BY razon_social');
    state.sucursales     = window.SGA_DB.query('SELECT id, nombre FROM sucursales WHERE activa = 1 ORDER BY nombre');
    state.barcodes       = window.SGA_DB.query(
      'SELECT id, codigo, es_principal FROM codigos_barras WHERE producto_id = ? ORDER BY es_principal DESC, codigo',
      [productoId]
    );
    state.dirty          = false;
    state.barcodesDeleted = [];
    state.imagenBase64   = null;
    state.imagenDeleted  = false;

    setupAppShell();
    renderContent();
    switchSection('datos-basicos');
    attachEvents();
    updatePresEditorUI();
    updatePedidoUnidadUI();
  };

  // ── APP SHELL ──────────────────────────────────────────────────────────────

  const setupAppShell = () => {
    const p = state.producto;
    const displayNombre = state.isNew ? 'Nuevo Producto' : (p.nombre || '');

    // Header
    const h1 = qs('header h1');
    if (h1) {
      const codigoPrincipal = state.barcodes[0]?.codigo || '';
      const codigoHtml = codigoPrincipal ? ` <span style="font-size:0.65em;font-weight:400;opacity:0.75;letter-spacing:0.02em">${escapeHtml(codigoPrincipal)}</span>` : '';
      h1.innerHTML = `<a href="#productos" class="ed-back-link">← Productos</a> / <span id="ed-header-nombre">${escapeHtml(displayNombre)}</span>${codigoHtml}`;
    }

    // Replace aside
    const aside = qs('aside.sidebar');
    if (aside) {
      aside.classList.add('editor-mode');
      const saveBtnLabel = state.isNew ? '✨ Crear producto' : '💾 Guardar cambios';
      aside.innerHTML = `
        <div class="editor-sidebar-header">
          <div class="editor-product-name" id="ed-aside-nombre">${escapeHtml(displayNombre)}</div>
          <div class="editor-product-cat">${escapeHtml(p.categoria_nombre || 'Sin categoría')}</div>
        </div>
        <nav>
          <ul>
            ${SECTIONS.map(s => `
              <li>
                <a href="#" class="nav-link editor-nav-link" data-section="${s.id}" style="border-left:3px solid transparent">
                  ${s.icon} ${s.label}
                </a>
              </li>
            `).join('')}
          </ul>
        </nav>
        <div class="editor-sidebar-footer">
          <button id="ed-btn-save" class="btn btn-primary" style="width:100%;margin-bottom:8px">${saveBtnLabel}</button>
          <button id="ed-btn-cancel" class="btn btn-outline" style="width:100%">Cancelar</button>
        </div>
      `;
    }
  };

  // ── CONTENT RENDERING ──────────────────────────────────────────────────────

  const renderContent = () => {
    const app = ge('app');
    if (!app) return;
    app.innerHTML = buildEditorHTML();
  };

  const buildEditorHTML = () => {
    const p   = state.producto;
    const cat = state.categorias;
    const prov = state.proveedores;

    const catOptions = cat.map(c =>
      `<option value="${escapeHtml(c.id)}" ${c.id === p.categoria_id ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`
    ).join('');

    const provOptions = (selectedId) => prov.map(pr =>
      `<option value="${escapeHtml(pr.id)}" ${pr.id === selectedId ? 'selected' : ''}>${escapeHtml(pr.razon_social)}</option>`
    ).join('');

    const margenActual = p.precio_venta > 0
      ? ((p.precio_venta - p.costo) / p.precio_venta * 100).toFixed(2)
      : '0.00';
    const markupActual = p.costo > 0
      ? (((p.precio_venta || 0) / p.costo - 1) * 100).toFixed(2)
      : '0.00';

    const tieneHijos = window.SGA_DB.query(
      'SELECT 1 FROM productos WHERE producto_madre_id = ? AND activo = 1 LIMIT 1',
      [p.id]
    ).length > 0;
    const esMadre = p.es_madre === 1 || p.es_madre === '1' || tieneHijos;
    const tieneMadre = !!p.producto_madre_id;

    const unidades = ['unidad', 'kg', 'lt', 'mt', 'caja', 'par'];
    const unidadOptions = unidades.map(u =>
      `<option value="${u}" ${(p.unidad_medida || 'unidad') === u ? 'selected' : ''}>${u}</option>`
    ).join('');

    const stockAlerta = p.stock_minimo || 0;
    const cantPedido  = p.cant_pedido || 0;
    const isActivo    = p.activo === 1 || p.activo === '1';

    const grupoRef = window.SGA_DB.query(
      'SELECT referencia_id FROM producto_sustitutos WHERE producto_id = ? AND referencia_id IS NOT NULL AND referencia_id != ? LIMIT 1',
      [p.id, p.id]
    );
    const esMiembroGrupo = grupoRef.length > 0;
    const referenciaGrupoId = esMiembroGrupo ? grupoRef[0].referencia_id : null;

    const BULK_UNITS  = ['bulto_cerrado', 'pack', 'display', 'bolsa'];
    const BULK_LABEL  = { bulto_cerrado: 'bulto cerrado', pack: 'pack', display: 'display', bolsa: 'bolsa' };
    const BULK_PLURAL = { bulto_cerrado: 'Bultos cerrados', pack: 'Packs', display: 'Displays', bolsa: 'Bolsas' };
    const pedidoUnidad = p.pedido_unidad || 'unidad';
    const isBulkInit   = BULK_UNITS.includes(pedidoUnidad);
    const uppInit      = p.pedido_unidades_por_paquete != null ? p.pedido_unidades_por_paquete : '';
    const showInfoInit = isBulkInit && uppInit !== '' && cantPedido > 0;
    const infoTextInit = showInfoInit
      ? `📦 Pedido sugerido: ${cantPedido} ${BULK_PLURAL[pedidoUnidad]} = ${cantPedido * uppInit} unidades`
      : '';

    return `
<div class="editor-content-area">

  <!-- ── DATOS BÁSICOS ──────────────────────────────────────────── -->
  <div id="section-datos-basicos" class="editor-section">
    <h3 class="ed-section-title">📋 Datos Básicos</h3>

    <div class="form-row">
      <div class="form-group">
        <label for="ed-nombre">Nombre *</label>
        <input type="text" id="ed-nombre" class="input-full" value="${escapeHtml(p.nombre || '')}">
      </div>
      <div class="form-group">
        <label for="ed-descripcion">Descripción</label>
        <input type="text" id="ed-descripcion" class="input-full" value="${escapeHtml(p.descripcion || '')}">
      </div>
    </div>

    <div class="form-group">
      <label>Códigos de barras</label>
      <div id="ed-barcodes-list" class="ed-barcode-tags"></div>
      <div class="ed-barcode-add-row">
        <input type="text" id="ed-barcode-input" class="input-full" placeholder="Escanear o ingresar código..." autocomplete="off">
        <button id="ed-btn-add-barcode" class="btn btn-secondary btn-sm">+ Agregar</button>
      </div>
    </div>

    <div class="form-row">
      <div class="form-group">
        <label for="ed-categoria">Categoría</label>
        <select id="ed-categoria" class="select-full">
          <option value="">-- Sin categoría --</option>
          ${catOptions}
        </select>
      </div>
      <div class="form-group">
        <label for="ed-unidad">Unidad de medida</label>
        <select id="ed-unidad" class="select-full">${unidadOptions}</select>
      </div>
    </div>

    <div class="form-row">
      <div class="form-group">
        <label for="ed-proveedor-principal">Proveedor principal</label>
        <select id="ed-proveedor-principal" class="select-full">
          <option value="">-- Ninguno --</option>
          ${provOptions(p.proveedor_principal_id)}
        </select>
      </div>
      <div class="form-group">
        <label for="ed-proveedor-alternativo">Proveedor alternativo</label>
        <select id="ed-proveedor-alternativo" class="select-full">
          <option value="">-- Ninguno --</option>
          ${provOptions(p.proveedor_alternativo_id)}
        </select>
      </div>
    </div>

    <!-- ── PRESENTACIÓN COMERCIAL ──────────────────────────── -->
    <div class="ed-subsection">
      <h4 class="ed-subsection-title">📦 Presentación comercial</h4>

      <div class="form-row">
        <div class="form-group">
          <label for="ed-unidad-compra">¿Cómo lo compro?</label>
          <select id="ed-unidad-compra" class="select-full">
            ${['Unidad','Kg','Lt','Bulto','Display','Caja','Pack','Bolsa','Docena'].map(u =>
              `<option value="${u}" ${(p.unidad_compra || 'Unidad') === u ? 'selected' : ''}>${u}</option>`
            ).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="ed-unidad-venta">¿Cómo lo vendo?</label>
          <select id="ed-unidad-venta" class="select-full">
            ${['Unidad','Kg','Lt','Por peso','Por fracción'].map(u =>
              `<option value="${u}" ${(p.unidad_venta || 'Unidad') === u ? 'selected' : ''}>${u}</option>`
            ).join('')}
          </select>
        </div>
      </div>

      <div id="ed-uxp-wrap" style="${!['Unidad','Kg','Lt'].includes(p.unidad_compra || 'Unidad') ? '' : 'display:none'}">
        <div class="form-group">
          <label for="ed-unidades-paquete-compra">¿Cuántas unidades trae cada ${escapeHtml(p.unidad_compra || 'paquete')}?</label>
          <input type="number" id="ed-unidades-paquete-compra" class="input-full" min="1" step="1" placeholder="ej: 32" value="${p.unidades_por_paquete_compra != null ? p.unidades_por_paquete_compra : 1}">
        </div>
      </div>

      <div id="ed-pres-preview" class="ed-pres-preview" style="${!['Unidad','Kg','Lt'].includes(p.unidad_compra || 'Unidad') && (p.unidades_por_paquete_compra || 1) > 1 ? '' : 'display:none'}">
        1 ${escapeHtml(p.unidad_compra || 'Unidad')} = ${p.unidades_por_paquete_compra || 1} unidades
      </div>
    </div>

    <div class="form-group">
      <div class="ed-toggle-row">
        <span>Estado</span>
        <label class="ed-toggle-switch">
          <input type="checkbox" id="ed-activo" ${isActivo ? 'checked' : ''}>
          <span class="ed-toggle-slider"></span>
        </label>
        <span id="ed-activo-label">${isActivo ? 'Activo' : 'Inactivo'}</span>
      </div>
    </div>
  </div>

  <!-- ── PRECIOS Y COSTOS ───────────────────────────────────────── -->
  <div id="section-precios" class="editor-section" style="display:none">
    <h3 class="ed-section-title">💰 Precios y Costos</h3>

    <div class="ed-precios-grid">
      <div class="form-group">
        <label for="ed-costo">Costo por unidad de venta</label>
        <div class="ed-input-prefix-wrap">
          <span class="ed-input-affix">$</span>
          <input type="number" id="ed-costo" class="input-full" step="0.01" min="0" data-money="true" value="${p.costo || 0}">
        </div>
      </div>
      <div class="form-group" id="ed-costo-paquete-wrap">
        <label for="ed-costo-paquete">Costo por unidad de compra</label>
        <div class="ed-input-prefix-wrap">
          <span class="ed-input-affix">$</span>
          <input type="number" id="ed-costo-paquete" class="input-full" step="0.01" min="0" data-money="true" value="${p.costo_paquete || 0}">
        </div>
        <small class="ed-text-muted" id="ed-costo-paquete-hint"></small>
      </div>
      <div class="form-group">
        <label for="ed-iva">IVA</label>
        <select id="ed-iva" class="select-full">
          <option value=""     ${!p.iva               ? 'selected' : ''}>—</option>
          <option value="10.5" ${p.iva === '10.5'      ? 'selected' : ''}>10,5%</option>
          <option value="21"   ${p.iva === '21'        ? 'selected' : ''}>21%</option>
        </select>
        <small class="ed-text-muted">Se precarga solo al agregar este producto a una compra Factura A; cada compra confirmada actualiza este valor.</small>
      </div>
      <div class="form-group">
        <label for="ed-precio-venta">Precio de venta</label>
        <div class="ed-input-prefix-wrap">
          <span class="ed-input-affix">$</span>
          <input type="number" id="ed-precio-venta" class="input-full" step="0.01" min="0" data-money="true" value="${p.precio_venta || 0}">
        </div>
      </div>
      <div class="form-group">
        <label for="ed-margen">Margen</label>
        <div class="ed-input-suffix-wrap">
          <input type="number" id="ed-margen" class="input-full" step="0.01" value="${margenActual}">
          <span class="ed-input-affix">%</span>
        </div>
      </div>
      <div class="form-group">
        <label for="ed-markup">Markup</label>
        <div class="ed-input-suffix-wrap">
          <input type="number" id="ed-markup" class="input-full" step="0.01" value="${markupActual}">
          <span class="ed-input-affix">%</span>
        </div>
      </div>
    </div>

    <div style="margin-top:16px;padding:14px;border:1px solid var(--color-border);border-radius:8px">
      <div class="ed-toggle-row" style="margin-bottom:0">
        <span style="font-weight:600;font-size:15px">Markup predeterminado para este producto</span>
        <label class="ed-toggle-switch">
          <input type="checkbox" id="ed-markup-fijo-check" ${p.markup_fijo != null ? 'checked' : ''}>
          <span class="ed-toggle-slider"></span>
        </label>
        <span id="ed-markup-fijo-check-label">${p.markup_fijo != null ? 'Sí' : 'No'}</span>
      </div>
      <small class="ed-text-muted">Tildado: el Markup de arriba queda fijo para este producto — la próxima compra que le cambie el costo recalcula el precio de venta solo (costo × (1 + ese %)), sin pasar por la revisión manual. Destildado: el Markup de arriba es solo para este precio de hoy.</small>
    </div>

    <div style="margin-top:16px;padding:14px;border:1px solid var(--color-border);border-radius:8px">
      <div class="ed-toggle-row" style="margin-bottom:0">
        <span style="font-weight:600;font-size:15px">Producto en oferta</span>
        <label class="ed-toggle-switch">
          <input type="checkbox" id="ed-es-oferta" ${p.es_oferta ? 'checked' : ''}>
          <span class="ed-toggle-slider"></span>
        </label>
        <span id="ed-es-oferta-label">${p.es_oferta ? 'Sí' : 'No'}</span>
      </div>
      <div id="ed-oferta-fechas-wrap" style="${p.es_oferta ? '' : 'display:none'};margin-top:12px">
        <div class="form-row">
          <div class="form-group">
            <label for="ed-oferta-desde">Oferta desde</label>
            <input type="date" id="ed-oferta-desde" class="input-full" value="${p.oferta_desde || ''}">
          </div>
          <div class="form-group">
            <label for="ed-oferta-hasta">Oferta hasta</label>
            <input type="date" id="ed-oferta-hasta" class="input-full" value="${p.oferta_hasta || ''}">
          </div>
        </div>
        <small class="ed-text-muted">Si se cumplen las fechas, la oferta se desactiva automáticamente al cargar el módulo.</small>
      </div>
    </div>

    <div style="margin-top:16px">
      <h4 style="margin:0 0 8px;font-size:14px">Historial de cambios de costo</h4>
      <p class="ed-text-muted ed-text-sm">El historial de costos estará disponible próximamente.</p>
    </div>
  </div>

  <!-- ── FAMILIA ────────────────────────────────────────────────── -->
  <div id="section-familia" class="editor-section" style="display:none">
    <h3 class="ed-section-title">👨‍👩‍👧 Familia</h3>

    <div class="form-group" style="margin-bottom:20px">
      <div class="ed-toggle-row">
        <span style="font-weight:600;font-size:15px">¿Es producto madre?</span>
        <label class="ed-toggle-switch">
          <input type="checkbox" id="ed-es-madre" ${esMadre ? 'checked' : ''}>
          <span class="ed-toggle-slider"></span>
        </label>
        <span id="ed-es-madre-label">${esMadre ? 'Sí' : 'No'}</span>
      </div>
    </div>

    <!-- Panel cuando ES madre -->
    <div id="ed-familia-madre-panel" ${!esMadre ? 'style="display:none"' : ''}>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h4 style="margin:0">Hijos de este producto</h4>
        <button id="ed-btn-agregar-hijo" class="btn btn-secondary btn-sm">+ Agregar hijo</button>
      </div>
      <div id="ed-hijos-list"></div>
    </div>

    <!-- Panel cuando NO es madre -->
    <div id="ed-familia-hijo-panel" ${esMadre ? 'style="display:none"' : ''}>
      <div id="ed-current-madre-info" ${!tieneMadre ? 'style="display:none"' : ''}>
        <div class="alert alert-info" style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;margin-bottom:12px">
          <span>Actualmente es hijo de: <strong id="ed-current-madre-nombre"></strong></span>
          <button id="ed-btn-desvincular-madre" class="btn btn-danger btn-sm">Desvincular</button>
        </div>
      </div>
      <div class="form-group">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
          <label style="margin:0">Buscar madre para este producto</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:#607080;cursor:pointer">
            <input type="checkbox" id="ed-buscar-madre-todos" style="width:14px;height:14px;cursor:pointer;accent-color:#1565c0">
            Buscar en todos los productos
          </label>
        </div>
        <div style="position:relative">
          <input type="text" id="ed-buscar-madre-input" class="input-full" placeholder="Escribir nombre de producto madre..." autocomplete="off">
          <div id="ed-buscar-madre-results" class="ed-search-dropdown" style="display:none"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- ── STOCK ──────────────────────────────────────────────────── -->
  <div id="section-stock" class="editor-section" style="display:none">
    <h3 class="ed-section-title">📦 Stock</h3>

    <table class="table" style="margin-bottom:16px">
      <thead>
        <tr><th>Sucursal</th><th>Cantidad actual</th><th>Ajustar</th></tr>
      </thead>
      <tbody id="ed-stock-tbody"></tbody>
    </table>

    <div class="form-row">
      <div class="form-group" id="ed-stock-alerta-wrap">
        ${esMiembroGrupo
          ? `<label>Stock mínimo</label>
             <div style="padding:8px 12px;background:var(--color-background-secondary);border-radius:6px;font-size:13px;color:var(--color-text-secondary)">
               Este producto pertenece a un grupo de sustitutos.<br>
               El stock mínimo se configura en el <a href="#" class="ed-link-referencia" data-id="${referenciaGrupoId}">producto referencia</a>.
             </div>`
          : `<label for="ed-stock-alerta">Stock mínimo</label>
             <input type="number" id="ed-stock-alerta" class="input-full" step="1" min="0" value="${stockAlerta}">
             <small class="ed-text-muted">Genera orden de compra cuando el stock cae por debajo de este valor</small>`
        }
      </div>
      <div class="form-group">
        <label for="ed-cant-pedido">Pedido sugerido</label>
        <div style="display:flex;gap:8px">
          <input type="number" id="ed-cant-pedido" class="input-full" step="1" min="0" placeholder="ej: 2" value="${cantPedido}" style="flex:1;min-width:0">
          <select id="ed-pedido-unidad" class="select-full" style="flex:0 0 140px;width:140px">
            <option value="unidad"        ${pedidoUnidad === 'unidad'        ? 'selected' : ''}>Unidad</option>
            <option value="kg"            ${pedidoUnidad === 'kg'            ? 'selected' : ''}>Kg</option>
            <option value="bulto_cerrado" ${pedidoUnidad === 'bulto_cerrado' ? 'selected' : ''}>Bulto cerrado</option>
            <option value="pack"          ${pedidoUnidad === 'pack'          ? 'selected' : ''}>Pack</option>
            <option value="display"       ${pedidoUnidad === 'display'       ? 'selected' : ''}>Display</option>
            <option value="bolsa"         ${pedidoUnidad === 'bolsa'         ? 'selected' : ''}>Bolsa</option>
          </select>
        </div>
        <div id="ed-unidades-paquete-wrap" style="display:${isBulkInit ? '' : 'none'};margin-top:8px">
          <label for="ed-pedido-unidades-paquete" style="font-size:12px;color:var(--color-text-secondary);margin-bottom:4px;display:block">¿Cuántas unidades trae cada ${BULK_LABEL[pedidoUnidad] || 'paquete'}?</label>
          <input type="number" id="ed-pedido-unidades-paquete" class="input-full" min="1" step="1" placeholder="ej: 12" value="${uppInit}">
        </div>
        <div id="ed-pedido-info" style="display:${showInfoInit ? '' : 'none'};margin-top:8px;font-size:13px;color:var(--color-text-secondary)">${infoTextInit}</div>
        <small class="ed-text-muted">Cantidad y unidad a pedir al reponer stock</small>
      </div>
    </div>

    <div id="ed-stock-stats" class="ed-text-sm" style="margin-top:14px;padding:10px 14px;background:var(--color-background-secondary);border-radius:6px;color:var(--color-text-secondary)">
      Cargando estadísticas...
    </div>
  </div>

  <!-- ── SUSTITUTOS ─────────────────────────────────────────────── -->
  <div id="section-sustitutos" class="editor-section" style="display:none">
    <h3 class="ed-section-title">🔄 Sustitutos</h3>
    <div id="ed-sustitutos-list"></div>
  </div>

  <!-- ── PROMOCIONES ────────────────────────────────────────────── -->
  <div id="section-promociones" class="editor-section" style="display:none">
    <h3 class="ed-section-title">🏷️ Promociones</h3>
    <div id="ed-promociones-list" style="margin-bottom:12px"></div>
    <div id="ed-promo-add-panel" style="display:none;margin-bottom:10px;display:none">
      <div style="display:flex;gap:8px;align-items:center">
        <select id="ed-promo-select" class="input-full" style="flex:1"></select>
        <input type="number" id="ed-promo-qty" class="input-full" value="1" min="1" step="1"
               style="width:70px;flex:none" title="Cantidad requerida">
        <button class="btn btn-primary btn-sm" id="ed-btn-promo-confirmar">Agregar</button>
        <button class="btn btn-secondary btn-sm" id="ed-btn-promo-cancelar" aria-label="Cancelar" title="Cancelar">✕</button>
      </div>
    </div>
    <button class="btn btn-secondary" id="ed-btn-agregar-promo">+ Agregar a promoción</button>
  </div>

  <!-- ── VENCIMIENTOS ───────────────────────────────────────────── -->
  <div id="section-vencimientos" class="editor-section" style="display:none">
    <h3 class="ed-section-title">📅 Vencimientos</h3>
    <div class="form-group">
      <label class="checkbox-label">
        <input type="checkbox" id="ed-tiene-vencimiento">
        Este producto tiene fecha de vencimiento
      </label>
    </div>
    <div id="ed-vencimientos-panel" style="display:none;margin-top:12px">
      <div id="ed-vencimientos-alerts"></div>
      <table class="table">
        <thead><tr><th>Lote</th><th>Fecha vencimiento</th><th>Cantidad</th><th></th></tr></thead>
        <tbody id="ed-vencimientos-tbody">
          <tr><td colspan="4" class="ed-text-muted" style="text-align:center">Sin lotes registrados</td></tr>
        </tbody>
      </table>
      <button id="ed-btn-agregar-lote" class="btn btn-secondary btn-sm" style="margin-top:8px">+ Agregar lote</button>
    </div>
  </div>

  <!-- ── TRANSACCIONES ──────────────────────────────────────────── -->
  <div id="section-transacciones" class="editor-section" style="display:none">
    <h3 class="ed-section-title">📊 Transacciones</h3>

    <!-- Stock actual + action -->
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px;padding:12px 16px;background:var(--color-background-secondary);border-radius:8px">
      <span style="font-size:14px;color:var(--color-text-secondary)">Stock actual:</span>
      <strong id="ed-tx-stock-actual" style="font-size:18px">—</strong>
      <button id="ed-btn-registrar-movimiento" class="btn btn-secondary btn-sm" style="margin-left:auto">+ Registrar movimiento</button>
    </div>

    <!-- Filters -->
    <div class="form-row" style="margin-bottom:12px;align-items:flex-end">
      <div class="form-group">
        <label>Desde</label>
        <input type="date" id="ed-tx-desde" class="input-full">
      </div>
      <div class="form-group">
        <label>Hasta</label>
        <input type="date" id="ed-tx-hasta" class="input-full">
      </div>
      <div class="form-group">
        <label>Tipo</label>
        <select id="ed-tx-tipo" class="select-full">
          <option value="">Todos</option>
          <option value="venta">Ventas</option>
          <option value="compra">Compras</option>
          <option value="ajuste">Ajustes</option>
          <option value="devolucion">Devoluciones</option>
        </select>
      </div>
      <div id="ed-tx-sucursal-group" class="form-group" style="display:none">
        <label>Sucursal</label>
        <select id="ed-tx-sucursal" class="select-full">
          <option value="">Todas</option>
        </select>
      </div>
      <div class="form-group">
        <button id="ed-btn-tx-filtrar" class="btn btn-secondary btn-sm" style="width:100%">Filtrar</button>
      </div>
    </div>

    <!-- Ledger table -->
    <div style="overflow-x:auto">
      <table class="ed-tx-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>Fecha</th>
            <th>Tipo</th>
            <th>Descripción</th>
            <th style="text-align:right;color:#388E3C">Debe (+)</th>
            <th style="text-align:right;color:#d32f2f">Haber (-)</th>
            <th style="text-align:right">Saldo</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="ed-tx-tbody"></tbody>
      </table>
    </div>
  </div>

  <!-- ── HISTORIAL DE PRECIOS ──────────────────────────────────── -->
  <div id="section-historial-precios" class="editor-section" style="display:none">
    <h3 class="ed-section-title">📈 Historial de precios</h3>
    <p class="ed-text-muted" style="margin:0 0 12px;font-size:13px">
      Cada cambio de costo o de precio de venta de este producto, venga de donde venga
      (editor, compra, familia, informes, importación). Solo se agregan registros: no se editan ni se borran.
    </p>
    <div class="form-row" style="margin-bottom:12px;align-items:flex-end">
      <div class="form-group">
        <label>Mostrar</label>
        <select id="ed-hp-filtro" class="select-full">
          <option value="">Todos los cambios</option>
          <option value="costo">Solo cambios de costo</option>
          <option value="precio">Solo cambios de precio de venta</option>
        </select>
      </div>
    </div>
    <div style="overflow-x:auto">
      <table class="ed-tx-table">
        <thead>
          <tr>
            <th>Fecha</th>
            <th>Origen</th>
            <th style="text-align:right">Costo</th>
            <th style="text-align:right">Precio de venta</th>
            <th style="text-align:right">Margen</th>
            <th>Usuario</th>
            <th>Detalle</th>
          </tr>
        </thead>
        <tbody id="ed-hp-tbody"></tbody>
      </table>
    </div>
  </div>

  <!-- ── IMAGEN ─────────────────────────────────────────────────── -->
  <div id="section-imagen" class="editor-section" style="display:none">
    <h3 class="ed-section-title">🖼️ Imagen</h3>
    <div id="ed-imagen-preview" class="ed-imagen-box">
      ${p.imagen ? `<img src="${p.imagen}" alt="Imagen del producto" style="width:100%;height:100%;object-fit:cover">` : '<span class="ed-text-muted">Sin imagen</span>'}
    </div>
    <div style="display:flex;gap:8px;margin-top:12px">
      <input type="file" id="ed-imagen-file" accept="image/*" style="display:none">
      <button id="ed-btn-imagen-upload" class="btn btn-secondary btn-sm">📁 Cargar imagen</button>
      <button id="ed-btn-imagen-delete" class="btn btn-danger btn-sm" ${!p.imagen ? 'style="display:none"' : ''}>🗑️ Eliminar</button>
    </div>
  </div>

</div>

<style>
.editor-content-area { max-width: 820px; }
.ed-subsection {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--color-border);
}
.ed-subsection-title {
  font-size: 14px; font-weight: 600; color: var(--color-text-secondary);
  margin: 0 0 14px;
}
.ed-pres-preview {
  margin-top: 8px;
  padding: 7px 12px;
  background: var(--color-primary-light, #e3f2fd);
  border-radius: var(--radius-sm, 4px);
  font-size: 13px;
  color: var(--color-primary, #1565C0);
}
.ed-section-title {
  font-size: 18px; font-weight: 600; margin: 0 0 20px;
  padding-bottom: 12px; border-bottom: 2px solid var(--color-border);
  color: var(--color-text);
}
.ed-barcode-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; min-height: 28px; }
.ed-barcode-tag {
  display: inline-flex; align-items: center; gap: 4px;
  background: #e8f4fd; border: 1px solid #b8daff; border-radius: 14px;
  padding: 3px 10px; font-size: 13px;
}
.ed-barcode-tag.principal { background: #d4edda; border-color: #c3e6cb; }
.ed-barcode-tag button {
  background: none; border: none; cursor: pointer;
  color: #6c757d; font-size: 15px; padding: 0 0 0 4px; line-height: 1;
}
.ed-barcode-add-row { display: flex; gap: 8px; align-items: center; }
.ed-barcode-add-row input { flex: 1; }
.ed-toggle-row { display: flex; align-items: center; gap: 12px; }
.ed-toggle-switch { position: relative; display: inline-block; width: 44px; height: 24px; flex-shrink: 0; }
.ed-toggle-switch input { opacity: 0; width: 0; height: 0; }
.ed-toggle-slider {
  position: absolute; cursor: pointer; inset: 0;
  background: #ccc; transition: .3s; border-radius: 24px;
}
.ed-toggle-slider:before {
  position: absolute; content: ""; height: 18px; width: 18px;
  left: 3px; bottom: 3px; background: white; transition: .3s; border-radius: 50%;
}
.ed-toggle-switch input:checked + .ed-toggle-slider { background: var(--color-success); }
.ed-toggle-switch input:checked + .ed-toggle-slider:before { transform: translateX(20px); }
.ed-precios-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px;
}
.ed-input-prefix-wrap,
.ed-input-suffix-wrap {
  display: flex; align-items: stretch;
  border: 1px solid var(--color-border, #ddd); border-radius: 6px; overflow: hidden; background: white;
}
.ed-input-prefix-wrap .input-full,
.ed-input-suffix-wrap .input-full {
  border: none; border-radius: 0; flex: 1; min-width: 0;
  background: transparent; box-shadow: none;
}
.ed-input-prefix-wrap .input-full:focus,
.ed-input-suffix-wrap .input-full:focus { outline: none; box-shadow: none; }
.ed-input-prefix-wrap:focus-within,
.ed-input-suffix-wrap:focus-within { border-color: var(--color-primary, #2196F3); }
.ed-input-affix {
  padding: 0 8px; background: var(--color-background-secondary, #f5f5f5);
  border-right: 1px solid var(--color-border, #ddd);
  color: var(--color-text-secondary); font-size: 13px;
  display: flex; align-items: center; white-space: nowrap; flex-shrink: 0;
}
.ed-input-suffix-wrap .ed-input-affix { border-right: none; border-left: 1px solid var(--color-border, #ddd); }
.ed-sust-row {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 12px; border: 1px solid var(--color-border);
  border-radius: 6px; margin-bottom: 6px;
}
.ed-sust-info { font-size: 13px; }
.ed-sust-code { color: var(--color-text-secondary); font-size: 12px; margin-left: 6px; }
.ed-ref-panel {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-md); padding: 12px 14px; margin-bottom: 14px;
  font-size: 13px;
}
.ed-tabs-bar { display: flex; border-bottom: 2px solid var(--color-border); margin-bottom: 12px; }
.ed-tab-btn {
  background: none; border: none; padding: 8px 18px; cursor: pointer;
  font-size: 14px; color: var(--color-text-secondary);
  border-bottom: 2px solid transparent; margin-bottom: -2px;
}
.ed-tab-btn.active { color: var(--color-primary); border-bottom-color: var(--color-primary); font-weight: 600; }
.ed-imagen-box {
  width: 180px; height: 180px; border: 2px dashed var(--color-border);
  border-radius: 8px; display: flex; align-items: center;
  justify-content: center; overflow: hidden; background: var(--color-background-secondary);
}
.ed-text-muted { color: var(--color-text-secondary); }
.ed-text-sm { font-size: 13px; }
.ed-search-dropdown {
  position: absolute; left: 0; right: 0; top: calc(100% + 2px);
  background: white; border: 1px solid var(--color-border);
  border-radius: 6px; box-shadow: var(--shadow-md);
  z-index: 500; max-height: 220px; overflow-y: auto;
}
.ed-search-result-item {
  padding: 9px 14px; cursor: pointer; font-size: 14px;
  border-bottom: 1px solid var(--color-border);
}
.ed-search-result-item:last-child { border-bottom: none; }
.ed-search-result-item:hover { background: var(--color-primary-light); color: var(--color-primary); }
.ed-sust-hl { background: var(--color-primary-light); color: var(--color-primary); }
.ed-familia-modal-box {
  position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%);
  background: white; border-radius: 10px; padding: 24px;
  z-index: 2001; min-width: 380px; max-width: 480px; width: 90%;
  box-shadow: 0 8px 32px rgba(0,0,0,0.25);
  /* Con muchos renglones (detalle de una compra) se scrollea la ventana, no la pantalla de atrás */
  box-sizing: border-box; max-height: 90vh; overflow-y: auto; overscroll-behavior: contain;
}
.ed-familia-overlay {
  position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 2000;
}
.fam-hijo-result-item {
  padding: 9px 14px; cursor: pointer; font-size: 14px;
  border-bottom: 1px solid var(--color-border);
}
.fam-hijo-result-item:last-child { border-bottom: none; }
.fam-hijo-result-item:hover { background: var(--color-primary-light); }
.ed-toast {
  position: fixed; bottom: 24px; right: 24px;
  background: var(--color-success); color: white;
  padding: 12px 20px; border-radius: 8px; font-size: 14px;
  z-index: 9999; box-shadow: var(--shadow-md);
  animation: ed-slidein 0.25s ease;
}
@keyframes ed-slidein { from { transform: translateY(16px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
.ed-tx-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.ed-tx-table th {
  background: var(--color-background-secondary); padding: 8px 10px;
  text-align: left; font-weight: 600; font-size: 12px;
  border-bottom: 2px solid var(--color-border); white-space: nowrap;
}
.ed-tx-table td { padding: 7px 10px; border-bottom: 1px solid var(--color-border); vertical-align: middle; }
.ed-tx-table tr:hover td { background: var(--color-primary-light, #e3f2fd); }
</style>
`;
  };

  // ── SECTION SWITCHING ──────────────────────────────────────────────────────

  const switchSection = (sectionId) => {
    state.currentSection = sectionId;

    SECTIONS.forEach(s => {
      const el = ge('section-' + s.id);
      if (el) el.style.display = s.id === sectionId ? '' : 'none';
    });

    document.querySelectorAll('.editor-nav-link').forEach(a => {
      const isActive = a.dataset.section === sectionId;
      a.classList.toggle('active', isActive);
      a.style.borderLeftColor = isActive ? 'var(--color-primary)' : 'transparent';
      a.style.color = isActive ? 'var(--color-primary)' : '';
      a.style.backgroundColor = isActive ? 'var(--color-primary-light)' : '';
      a.style.fontWeight = isActive ? '600' : '';
    });

    if (sectionId === 'stock')          { renderStock(); renderStockStats(); }
    if (sectionId === 'sustitutos')     renderSustitutos();
    if (sectionId === 'familia')        renderFamilia();
    if (sectionId === 'transacciones')  renderTransacciones();
    if (sectionId === 'historial-precios') renderHistorialPrecios();
    if (sectionId === 'promociones')    renderPromociones();
    if (sectionId === 'datos-basicos')  renderBarcodes();
  };

  // ── SECTION RENDERERS ──────────────────────────────────────────────────────

  const renderBarcodes = () => {
    const list = ge('ed-barcodes-list');
    if (!list) return;
    list.innerHTML = state.barcodes.map(bc => `
      <span class="ed-barcode-tag ${bc.es_principal ? 'principal' : ''}" data-id="${escapeHtml(bc.id)}">
        ${escapeHtml(bc.codigo)}${bc.es_principal ? ' ★' : ''}
        <button class="ed-remove-barcode" data-id="${escapeHtml(bc.id)}" aria-label="Eliminar código de barras" title="Eliminar">×</button>
      </span>
    `).join('');

    list.querySelectorAll('.ed-remove-barcode').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        if (id && !String(id).startsWith('new-')) state.barcodesDeleted.push(id);
        state.barcodes = state.barcodes.filter(b => b.id !== id);
        markDirty();
        renderBarcodes();
      });
    });
  };

  const renderStock = () => {
    const tbody = ge('ed-stock-tbody');
    if (!tbody) return;

    const stockRows = window.SGA_DB.query(`
      SELECT s.id AS sucursal_id, s.nombre AS sucursal_nombre,
        ROUND(COALESCE(st.cantidad, 0), 3) AS cantidad
      FROM sucursales s
      LEFT JOIN stock st ON st.producto_id = ? AND st.sucursal_id = s.id
      WHERE s.activa = 1
      ORDER BY s.nombre
    `, [state.productoId]);

    tbody.innerHTML = stockRows.map(row => `
      <tr>
        <td>${escapeHtml(row.sucursal_nombre)}</td>
        <td>${row.cantidad}</td>
        <td>
          <div style="display:flex;gap:6px;align-items:center">
            <input type="number" class="ed-stock-input"
              data-sucursal="${escapeHtml(row.sucursal_id)}"
              value="${row.cantidad}"
              style="width:80px;padding:4px 8px;border:1px solid var(--color-border);border-radius:4px"
              step="0.01">
            <button class="btn btn-secondary btn-sm ed-btn-save-stock"
              data-sucursal="${escapeHtml(row.sucursal_id)}">Guardar</button>
          </div>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('.ed-btn-save-stock').forEach(btn => {
      btn.addEventListener('click', () => {
        const sucursalId = btn.dataset.sucursal;
        const input = tbody.querySelector(`.ed-stock-input[data-sucursal="${sucursalId}"]`);
        const cantidad = parseFloat(input && input.value) || 0;
        saveStockImmediate(sucursalId, cantidad);
        renderStock();
      });
    });
  };

  const renderStockStats = () => {
    const statsDiv = ge('ed-stock-stats');
    if (!statsDiv) return;
    try {
      const res = window.SGA_DB.query(`
        SELECT COALESCE(SUM(vi.cantidad), 0) AS total_cant
        FROM venta_items vi
        JOIN ventas v ON v.id = vi.venta_id
        WHERE vi.producto_id = ? AND v.fecha >= date('now', '-6 months')
      `, [state.productoId]);
      const total = res.length ? (parseFloat(res[0].total_cant) || 0) : 0;
      if (total === 0) {
        statsDiv.textContent = 'Sin datos de ventas en los últimos 6 meses.';
        return;
      }
      const promedio = (total / 6).toFixed(1);
      statsDiv.innerHTML =
        `📊 Promedio mensual: <strong>${promedio} unidades</strong>` +
        `&nbsp;&nbsp;|&nbsp;&nbsp;⚠️ Quiebres: <span title="Requiere historial de movimientos de stock">Sin historial</span>`;
    } catch (e) {
      statsDiv.textContent = 'Sin datos suficientes.';
    }
  };

  const saveStockImmediate = (sucursalId, cantidad) => {
    if (state.isNew) { showToast('Creá el producto primero para guardar stock'); return; }
    // "Poner el stock en N": se registra como un movimiento por la diferencia
    window.SGA_DB.setStockAbsoluto({
      productoId: state.productoId, sucursalId, cantidad,
      tipo: 'ajuste_conteo', motivo: 'Editado desde la ficha del producto',
    });
    showToast('Stock actualizado');
  };

  // REGLA: este archivo NO escribe `producto_sustitutos` a mano. Quitar, cambiar referencia,
  // agregar miembros, etc. van por GruposSustitutos (grupos_sustitutos.js), que garantiza
  // una fila por producto, sin cadenas ni ciclos y con la referencia con fila propia.
  const renderSustitutos = () => {
    const list = ge('ed-sustitutos-list');
    if (!list) return;
    const sucursal_id = window.SGA_Auth.getCurrentUser()?.sucursal_id || '1';

    // Find current referencia for this product
    const refRow = window.SGA_DB.query(`
      SELECT ps.referencia_id, p.nombre AS ref_nombre, cb.codigo AS ref_codigo
      FROM producto_sustitutos ps
      JOIN productos p ON p.id = ps.referencia_id
      LEFT JOIN codigos_barras cb ON cb.producto_id = ps.referencia_id AND cb.es_principal = 1
      WHERE ps.producto_id = ? AND ps.referencia_id IS NOT NULL
      LIMIT 1
    `, [state.productoId]);
    const referenciaId   = refRow.length ? refRow[0].referencia_id : null;
    const referenciaInfo = refRow.length ? refRow[0] : null;

    // Check if THIS product is itself a referencia for other products
    const esReferencia = window.SGA_DB.query(
      `SELECT COUNT(*) AS cnt FROM producto_sustitutos WHERE referencia_id = ? AND producto_id != ?`,
      [state.productoId, state.productoId]
    )[0]?.cnt > 0;

    let html = '';

    // Explanation
    html += `<p class="ed-text-muted" style="margin-bottom:14px">El stock disponible es la suma del stock de todos los miembros del grupo. Al reponer, se pedirá el producto de referencia.</p>`;

    // Referencia info panel
    if (referenciaInfo) {
      html += `
        <div class="ed-ref-panel">
          <div>
            <span style="font-size:11px;color:var(--color-text-secondary);display:block;margin-bottom:2px">Producto de referencia del grupo</span>
            <strong>${escapeHtml(referenciaInfo.ref_nombre)}</strong>
            ${referenciaInfo.ref_codigo ? `<span class="ed-sust-code">${escapeHtml(referenciaInfo.ref_codigo)}</span>` : ''}
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0">
            ${esReferencia && referenciaId === state.productoId
              /* Es LA referencia del grupo: se cambia a otro miembro y recien despues se la puede quitar. */
              ? `<button class="btn btn-sm btn-secondary" id="ed-btn-cambiar-ref-miembro">Cambiar referencia</button>
                 <button class="btn btn-sm btn-danger" id="ed-btn-quitar-grupo" disabled
                   title="Es la referencia del grupo: primero cambiá la referencia a otro producto y después quitalo">Quitar del grupo</button>`
              : `<button class="btn btn-sm btn-secondary" id="ed-btn-cambiar-ref">Cambiar</button>
                 <button class="btn btn-sm btn-danger"    id="ed-btn-quitar-grupo">Quitar del grupo</button>`}
          </div>
        </div>`;
    } else {
      html += `
        <div class="ed-ref-panel" style="color:var(--color-text-secondary)">
          ${esReferencia
            ? `Este producto es la referencia de otros productos (no pertenece a ningún otro grupo).
               <button class="btn btn-sm btn-secondary" id="ed-btn-cambiar-ref-miembro" style="margin-left:8px">Cambiar referencia</button>`
            : 'Sin grupo de sustitutos asignado.'}
        </div>`;
    }

    // Referencia search (hidden by default when referencia already set)
    html += `
      <div class="form-group" id="ed-ref-search-wrap" style="${referenciaInfo ? 'display:none' : ''}margin-bottom:14px">
        <label style="font-size:13px;font-weight:600;margin-bottom:4px;display:block">
          ${referenciaInfo ? 'Cambiar referencia del grupo' : 'Asignar producto de referencia'}
        </label>
        <div style="position:relative">
          <input type="text" id="ed-ref-search" class="input-full"
                 placeholder="🔍 Buscar producto de referencia..." autocomplete="off">
          <div id="ed-ref-dropdown" class="ed-search-dropdown" style="display:none"></div>
        </div>
        <small class="ed-text-muted">El producto de referencia es el que se pedirá al proveedor.</small>
      </div>`;

    // Group members table (only when in a group)
    if (referenciaId) {
      const members = window.SGA_DB.query(`
        SELECT ps.producto_id, p.nombre,
          cb.codigo AS codigo_barras,
          ROUND(COALESCE(st.cantidad, 0), 3) AS stock
        FROM producto_sustitutos ps
        JOIN productos p ON p.id = ps.producto_id
        LEFT JOIN codigos_barras cb ON cb.producto_id = ps.producto_id AND cb.es_principal = 1
        LEFT JOIN stock st ON st.producto_id = ps.producto_id AND st.sucursal_id = ?
        WHERE ps.referencia_id = ?
        ORDER BY p.nombre
      `, [sucursal_id, referenciaId]);

      html += `<h5 style="font-size:13px;font-weight:600;margin:14px 0 8px">Miembros del grupo (${members.length})</h5>`;

      if (members.length) {
        html += `
          <div style="border:1px solid var(--color-border);border-radius:var(--radius-md);overflow:hidden;margin-bottom:14px">
            <table style="width:100%;border-collapse:collapse;font-size:13px">
              <thead><tr style="background:var(--color-surface)">
                <th style="padding:7px 10px;text-align:left;font-weight:600">Nombre</th>
                <th style="padding:7px 10px;text-align:left;font-weight:600">Código</th>
                <th style="padding:7px 10px;text-align:right;font-weight:600">Stock</th>
              </tr></thead>
              <tbody>
        `;
        members.forEach(m => {
          const isRef = m.producto_id === referenciaId;
          html += `
            <tr style="border-top:1px solid var(--color-border)${isRef ? ';background:var(--color-surface)' : ''}">
              <td style="padding:7px 10px">
                ${escapeHtml(m.nombre)}
                ${isRef ? '<span style="font-size:10px;background:#e8f5e9;color:#2e7d32;padding:1px 6px;border-radius:8px;margin-left:5px;font-weight:600">REF</span>' : ''}
              </td>
              <td style="padding:7px 10px;color:var(--color-text-secondary)">${escapeHtml(m.codigo_barras || '—')}</td>
              <td style="padding:7px 10px;text-align:right">${m.stock}</td>
            </tr>`;
        });
        html += `</tbody></table></div>`;
      } else {
        html += `<p class="ed-text-muted" style="margin-bottom:14px">No hay miembros en este grupo aún.</p>`;
      }

    }

    // Add member search. Va siempre: si este producto no tiene grupo todavia (o es referencia
    // "implicita" de otros), agregar un miembro lo arma con ESTE producto como referencia.
    html += `
      <div class="form-group">
        <label style="font-size:13px;font-weight:600;margin-bottom:4px;display:block">${(referenciaId || esReferencia)
          ? 'Agregar miembro al grupo'
          : 'Agregar productos que apunten a este (queda como referencia del grupo)'}</label>
        <div style="position:relative">
          <input type="text" id="ed-sustituto-search" class="input-full"
                 placeholder="🔍 Buscar por nombre o escanear código..." autocomplete="off">
          <div id="ed-sustituto-dropdown" class="ed-search-dropdown" style="display:none"></div>
        </div>
        <small class="ed-text-muted">Escribí el nombre o escaneá un código (Enter para seleccionar)</small>
      </div>`;

    // If this product IS the referencia for other products, show those members
    if (esReferencia && referenciaId !== state.productoId) {
      const miembros = window.SGA_DB.query(`
        SELECT ps.producto_id, p.nombre,
          cb.codigo AS codigo_barras,
          ROUND(COALESCE(st.cantidad, 0), 3) AS stock
        FROM producto_sustitutos ps
        JOIN productos p ON p.id = ps.producto_id
        LEFT JOIN codigos_barras cb ON cb.producto_id = ps.producto_id AND cb.es_principal = 1
        LEFT JOIN stock st ON st.producto_id = ps.producto_id AND st.sucursal_id = ?
        WHERE ps.referencia_id = ? AND ps.producto_id != ?
        ORDER BY p.nombre
      `, [sucursal_id, state.productoId, state.productoId]);

      html += `
        <div style="margin-top:${referenciaId ? '20px' : '0'}">
          <div style="padding:8px 12px;background:#e8f5e9;border-radius:var(--radius-md);margin-bottom:12px;font-size:13px;color:#2e7d32;font-weight:600">
            Este producto es la referencia de un grupo. Los siguientes productos apuntan a él para reposición:
          </div>
          <div style="border:1px solid var(--color-border);border-radius:var(--radius-md);overflow:hidden">
            <table style="width:100%;border-collapse:collapse;font-size:13px">
              <thead><tr style="background:var(--color-surface)">
                <th style="padding:7px 10px;text-align:left;font-weight:600">Nombre</th>
                <th style="padding:7px 10px;text-align:left;font-weight:600">Código</th>
                <th style="padding:7px 10px;text-align:right;font-weight:600">Stock</th>
              </tr></thead>
              <tbody>
      `;
      miembros.forEach(m => {
        html += `<tr style="border-top:1px solid var(--color-border)">
          <td style="padding:7px 10px">${escapeHtml(m.nombre)}</td>
          <td style="padding:7px 10px;color:var(--color-text-secondary)">${escapeHtml(m.codigo_barras || '—')}</td>
          <td style="padding:7px 10px;text-align:right">${m.stock}</td>
        </tr>`;
      });
      html += `</tbody></table></div></div>`;
    }

    list.innerHTML = html;

    // ── Wire events ──────────────────────────────────────────────────────────

    // Cambiar referencia
    ge('ed-btn-cambiar-ref')?.addEventListener('click', () => {
      const wrap = ge('ed-ref-search-wrap');
      if (wrap) {
        wrap.style.display = '';
        const lbl = wrap.querySelector('label');
        if (lbl) lbl.textContent = 'Cambiar referencia del grupo';
        ge('ed-ref-search')?.focus();
      }
    });

    // Cambiar la referencia del grupo a OTRO MIEMBRO (este producto es la referencia). El actual
    // sigue en el grupo; despues de cambiarla se lo puede quitar como a cualquier miembro.
    ge('ed-btn-cambiar-ref-miembro')?.addEventListener('click', async () => {
      const ok = await GruposSustitutos.pedirNuevaReferencia(
        state.productoId, state.producto?.nombre || 'Este producto', 'cambiar');
      if (!ok) return;
      renderSustitutos();
      showToast('Referencia del grupo actualizada');
    });

    // Quitar del grupo (todas las escrituras de grupos pasan por el motor: grupos_sustitutos.js)
    ge('ed-btn-quitar-grupo')?.addEventListener('click', () => {
      if (!confirm('¿Quitar este producto del grupo de sustitutos? Su stock deja de sumarse al del grupo.')) return;
      const r = GruposSustitutos.quitarDelGrupo(state.productoId);
      if (!r.ok) {
        alert('Este producto es la referencia del grupo: primero cambiá la referencia a otro producto y después quitalo.');
        return;
      }
      renderSustitutos();
      showToast('Producto quitado del grupo');
    });

    // Referencia search input
    const refSearch = ge('ed-ref-search');
    if (refSearch) {
      let refHl = -1;

      const scrollRefHl = (idx) => {
        const dd = ge('ed-ref-dropdown');
        if (!dd) return;
        const items = dd.querySelectorAll('.ed-search-result-item[data-id]');
        refHl = Math.max(-1, Math.min(idx, items.length - 1));
        items.forEach((el, i) => el.classList.toggle('ed-sust-hl', i === refHl));
        if (refHl >= 0 && items[refHl]) items[refHl].scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };

      refSearch.addEventListener('input', () => {
        refHl = -1;
        renderRefDropdown(refSearch.value.trim());
      });

      refSearch.addEventListener('keydown', (e) => {
        const dd = ge('ed-ref-dropdown');
        if (e.key === 'Escape') {
          refSearch.value = '';
          if (dd) dd.style.display = 'none';
          refHl = -1;
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          scrollRefHl(refHl + 1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          scrollRefHl(refHl - 1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (refHl >= 0 && dd) {
            const items = dd.querySelectorAll('.ed-search-result-item[data-id]');
            if (items[refHl]) {
              const idElegido = items[refHl].dataset.id;
              refHl = -1;
              setReferencia(idElegido).then(ok => {
                if (!ok) return;
                refSearch.value = '';
                const wrap = ge('ed-ref-search-wrap');
                if (wrap) wrap.style.display = 'none';
                dd.style.display = 'none';
              });
            }
          }
        }
      });

      document.addEventListener('click', function closeRefDd(e) {
        if (!refSearch.isConnected) { document.removeEventListener('click', closeRefDd); return; }
        if (!refSearch.contains(e.target)) {
          const dd = ge('ed-ref-dropdown');
          if (dd) dd.style.display = 'none';
        }
      });
    }

    // Member (sustituto) search input
    const sustSearch = ge('ed-sustituto-search');
    if (sustSearch) {
      let sustHl = -1;

      const scrollSustHl = (idx) => {
        const dd = ge('ed-sustituto-dropdown');
        if (!dd) return;
        const items = dd.querySelectorAll('.ed-search-result-item[data-id]');
        sustHl = Math.max(-1, Math.min(idx, items.length - 1));
        items.forEach((el, i) => el.classList.toggle('ed-sust-hl', i === sustHl));
        if (sustHl >= 0 && items[sustHl]) items[sustHl].scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };

      sustSearch.addEventListener('input', () => {
        sustHl = -1;
        renderSustitutoDropdown(sustSearch.value.trim());
      });

      sustSearch.addEventListener('keydown', (e) => {
        const dd = ge('ed-sustituto-dropdown');
        if (e.key === 'Escape') {
          sustSearch.value = '';
          if (dd) dd.style.display = 'none';
          sustHl = -1;
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          scrollSustHl(sustHl + 1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          scrollSustHl(sustHl - 1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (sustHl >= 0 && dd) {
            const items = dd.querySelectorAll('.ed-search-result-item[data-id]');
            if (items[sustHl]) {
              const refRow = window.SGA_DB.query(
                'SELECT referencia_id FROM producto_sustitutos WHERE producto_id = ? AND referencia_id IS NOT NULL LIMIT 1',
                [state.productoId]
              );
              addMiembroGrupo(items[sustHl].dataset.id, refRow.length ? refRow[0].referencia_id : null);
              sustSearch.value = '';
              dd.style.display = 'none';
              sustHl = -1;
            }
            return;
          }
          // Fallback: barcode scan
          const q = sustSearch.value.trim();
          if (/^\d{6,}$/.test(q)) {
            const hit = window.SGA_DB.query(
              'SELECT p.id FROM productos p JOIN codigos_barras cb ON cb.producto_id = p.id WHERE cb.codigo = ? AND p.activo = 1 AND p.id != ? LIMIT 1',
              [q, state.productoId]
            );
            if (hit.length) {
              addMiembroGrupo(hit[0].id, referenciaId);
              sustSearch.value = '';
              if (dd) dd.style.display = 'none';
            }
          }
        }
      });
      document.addEventListener('click', function closeSustDd(e) {
        if (!sustSearch.isConnected) { document.removeEventListener('click', closeSustDd); return; }
        if (!sustSearch.contains(e.target)) {
          const dd = ge('ed-sustituto-dropdown');
          if (dd) dd.style.display = 'none';
        }
      });
    }
  };

  // Asigna a este producto (P) el producto R como referencia. Es el unico camino del editor para
  // "cambiar la referencia"; escribe SOLO por el motor (grupos_sustitutos.js) y siempre muestra
  // antes que productos van a cambiar de referencia (vista previa exacta). Devuelve (promesa)
  // true si se aplico algun cambio, false si el usuario cancelo.
  //
  // Casos:
  //  1. R ya es parte del grupo de P (P es su referencia): no es "unir" sino cambiar la referencia
  //     del grupo -> "¿R pasa a ser la referencia?".
  //  2. P es referencia de otros productos: una referencia no puede apuntar a otro, asi que se
  //     elige: unir el grupo de P al de R, agregar R al grupo de P, o cancelar.
  //  3. R ya es miembro de OTRO grupo: se ofrece usar la referencia real de ese grupo.
  const nombreProducto = (id) =>
    window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [id])[0]?.nombre || 'ese producto';

  const setReferencia = async (newRefId) => {
    const G = GruposSustitutos;
    const P = state.productoId;
    const nomP = state.producto?.nombre || nombreProducto(P);
    const seguidoresP = G.seguidoresDe(P);

    let operacion;
    // 1) R ya esta en el MISMO grupo que P (sea P la referencia formal o un miembro
    // cualquiera — con un tercer producto como referencia actual). Antes esto solo
    // miraba "la referencia de R es P", que falla cuando P es un miembro comun del
    // grupo (no la referencia): en ese caso caia al caso 3 ("R pertenece a OTRO
    // grupo"), un dialogo pensado para grupos distintos que termina ofreciendo
    // "usar la referencia ACTUAL en su lugar" — exactamente lo contrario de lo que
    // se pidio. Bug real reportado por el usuario (21/10/2026): cambiar la
    // referencia a un miembro ya agrupado, desde la pantalla de OTRO miembro.
    const refP = G.referenciaRealDe(P);
    if (refP && G.referenciaRealDe(newRefId) === refP && newRefId !== P) {
      const op = await G.elegirOpcion({
        titulo: 'Cambiar la referencia del grupo',
        texto: `"${escapeHtml(nombreProducto(newRefId))}" ya es parte del grupo de "${escapeHtml(nomP)}".<br>¿Querés que pase a ser la <strong>referencia</strong> del grupo? "${escapeHtml(nomP)}" sigue en el grupo.`,
        opciones: [{ id: 'si', label: 'Sí, cambiar la referencia', principal: true }],
      });
      if (op !== 'si') return false;
      operacion = () => G.migrarReferencia(P, newRefId);
    } else {
      // 3) R pertenece a otro grupo: usar su referencia real
      let refFinal = newRefId;
      const refReal = G.referenciaRealDe(newRefId);
      if (refReal && refReal !== newRefId) {
        const op = await G.elegirOpcion({
          titulo: 'Ese producto ya pertenece a otro grupo',
          texto: `"${escapeHtml(nombreProducto(newRefId))}" ya es miembro de un grupo cuya referencia real es "${escapeHtml(nombreProducto(refReal))}".<br>¿Usar "${escapeHtml(nombreProducto(refReal))}" como referencia en su lugar?`,
          opciones: [{ id: 'si', label: `Usar "${nombreProducto(refReal)}"`, principal: true }],
        });
        if (op !== 'si') return false;
        refFinal = refReal;
      }
      // 2) P es referencia de otros: no puede apuntar a otro producto sin decidir que pasa con ellos
      if (seguidoresP.length && refFinal !== P) {
        const op = await G.elegirOpcion({
          titulo: `"${nomP}" ya es referencia de otros productos`,
          texto: `Los productos que le apuntan (${escapeHtml(seguidoresP.map(f => f.nombre).join(', '))}) no pueden quedar apuntando a un producto que a su vez apunta a otro.<br><br>
                  ¿Qué querés hacer?`,
          opciones: [
            { id: 'unir', label: `Unir su grupo al de "${nombreProducto(refFinal)}"`, principal: true },
            { id: 'agregar', label: `Agregar "${nombreProducto(refFinal)}" al grupo de "${nomP}"` },
          ],
        });
        if (!op) return false;
        operacion = op === 'unir'
          ? () => G.aplicarCambioReferencia(P, refFinal)
          : () => G.agruparConReferencia([P, refFinal], P);
      } else {
        operacion = () => G.aplicarCambioReferencia(P, refFinal);
      }
    }

    // Vista previa: avisar de TODO producto que cambie de referencia (ademas de este)
    const otros = G.soloCambiosDeReferencia(G.previsualizar(operacion)).filter(c => c.id !== P);
    if (otros.length) {
      const lista = otros.slice(0, 12).map(c => `• ${c.nombre}: de "${c.desde}" a "${c.hacia}"`).join('\n') +
        (otros.length > 12 ? `\n… y ${otros.length - 12} más` : '');
      if (!confirm(`Estos productos también cambian de referencia:\n\n${lista}\n\n¿Confirmás? (Cancelar mantiene todo como está.)`)) return false;
    }

    operacion();
    renderSustitutos();
    showToast('Referencia del grupo actualizada');
    return true;
  };

  // Add a new product to the current group (or bootstrap the group with this product as reference).
  // Escribe por GruposSustitutos.moverMiembro, que mueve SOLO a este producto — a
  // diferencia de aplicarCambioReferencia (pensada para cambiar la referencia de un
  // grupo ENTERO), no arrastra al resto de los miembros del grupo viejo. Bug real
  // reportado por el usuario (3/11/2026): mover un miembro común de otro grupo movía
  // también a todos sus ex compañeros, cuando solo quería mover ese uno. Si el
  // producto elegido es A SU VEZ referencia de otros, no hay forma de moverlo solo
  // (sus seguidores quedarían apuntando a alguien que apunta a otro) — ahí sí se
  // avisa a quiénes arrastra antes de moverlos, igual que antes.
  const addMiembroGrupo = (miembroId, referenciaId) => {
    if (!miembroId) return;
    const refId = referenciaId || state.productoId;
    if (miembroId === refId) return;

    const hoy = GruposSustitutos.referenciaRealDe(miembroId);
    if (hoy === refId) { showToast('Ese producto ya es parte del grupo'); return; }

    const seguidoresMiembro = GruposSustitutos.seguidoresDe(miembroId);
    if (seguidoresMiembro.length) {
      const lista = seguidoresMiembro.map(f => '• ' + f.nombre).join('\n');
      const seguir = confirm(
        `"${nombreProducto(miembroId)}" es a su vez referencia de otro grupo — moverlo mueve también a quienes le apuntan:\n${lista}\n\n¿Confirmás?`
      );
      if (!seguir) return;
    }

    // Si este producto todavia no tiene fila propia (referencia implicita o sin grupo), se la
    // damos: queda como referencia del grupo que arranca.
    if (refId === state.productoId) {
      GruposSustitutos.aplicarCambioReferencia(state.productoId, refId);
    }
    GruposSustitutos.moverMiembro(miembroId, refId);
    renderSustitutos();
    showToast('Miembro agregado al grupo');
  };

  // Dropdown for choosing a referencia product
  const renderRefDropdown = (q) => {
    const dropdown = ge('ed-ref-dropdown');
    if (!dropdown) return;
    if (!q || q.length < 2) { dropdown.style.display = 'none'; return; }

    const results = window.SGA_DB.query(`
      SELECT p.id, p.nombre,
        (SELECT codigo FROM codigos_barras
         WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS codigo_barras
      FROM productos p
      WHERE p.activo = 1 AND p.id != ? AND (sin_tildes(p.nombre) LIKE ? OR EXISTS (
        SELECT 1 FROM codigos_barras WHERE producto_id = p.id AND codigo LIKE ?
      ))
      ORDER BY sin_tildes(p.nombre) LIMIT 10
    `, [state.productoId, `%${window.SGA_Utils.sinTildes(q)}%`, `%${q}%`]);

    if (!results.length) {
      dropdown.innerHTML = '<div class="ed-search-result-item ed-text-muted">Sin resultados</div>';
      dropdown.style.display = '';
      return;
    }
    dropdown.innerHTML = results.map(pr => `
      <div class="ed-search-result-item" data-id="${escapeHtml(pr.id)}">
        <strong>${escapeHtml(pr.nombre)}</strong>
        ${pr.codigo_barras ? `<span class="ed-sust-code">${escapeHtml(pr.codigo_barras)}</span>` : ''}
      </div>
    `).join('');
    dropdown.style.display = '';
    dropdown.querySelectorAll('.ed-search-result-item[data-id]').forEach(item => {
      item.addEventListener('click', async () => {
        if (await setReferencia(item.dataset.id)) {
          const ri = ge('ed-ref-search');
          if (ri) { ri.value = ''; }
          const wrap = ge('ed-ref-search-wrap');
          if (wrap) wrap.style.display = 'none';
          dropdown.style.display = 'none';
        }
      });
    });
  };

  // Dropdown for adding a group member
  const renderSustitutoDropdown = (q) => {
    const dropdown = ge('ed-sustituto-dropdown');
    if (!dropdown) return;
    if (!q || q.length < 2) { dropdown.style.display = 'none'; return; }

    // Exclude products already in the group AND the current product
    const refGrupo = GruposSustitutos.referenciaRealDe(state.productoId);
    const existingIds = new Set(refGrupo
      ? [refGrupo, ...GruposSustitutos.seguidoresDe(refGrupo).map(f => f.id)]
      : []);
    existingIds.add(state.productoId);

    const results = window.SGA_DB.query(`
      SELECT p.id, p.nombre, cat.nombre AS categoria_nombre,
        (SELECT codigo FROM codigos_barras
         WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS codigo_barras
      FROM productos p
      LEFT JOIN categorias cat ON cat.id = p.categoria_id
      WHERE p.activo = 1 AND p.id != ? AND (sin_tildes(p.nombre) LIKE ? OR EXISTS (
        SELECT 1 FROM codigos_barras WHERE producto_id = p.id AND codigo LIKE ?
      ))
      ORDER BY sin_tildes(p.nombre) LIMIT 15
    `, [state.productoId, `%${window.SGA_Utils.sinTildes(q)}%`, `%${q}%`])
    .filter(pr => !existingIds.has(pr.id));

    if (!results.length) {
      dropdown.innerHTML = '<div class="ed-search-result-item ed-text-muted">Sin resultados</div>';
      dropdown.style.display = '';
      return;
    }
    dropdown.innerHTML = results.map(pr => `
      <div class="ed-search-result-item" data-id="${escapeHtml(pr.id)}">
        <strong>${escapeHtml(pr.nombre)}</strong>
        ${pr.categoria_nombre ? `<span class="ed-sust-code">${escapeHtml(pr.categoria_nombre)}</span>` : ''}
      </div>
    `).join('');
    dropdown.style.display = '';
    dropdown.querySelectorAll('.ed-search-result-item[data-id]').forEach(item => {
      item.addEventListener('click', () => {
        const refRow = window.SGA_DB.query(
          'SELECT referencia_id FROM producto_sustitutos WHERE producto_id = ? AND referencia_id IS NOT NULL LIMIT 1',
          [state.productoId]
        );
        addMiembroGrupo(item.dataset.id, refRow.length ? refRow[0].referencia_id : null);
        const si = ge('ed-sustituto-search');
        if (si) si.value = '';
        dropdown.style.display = 'none';
      });
    });
  };

  // ── FAMILIA SECTION ───────────────────────────────────────────────────────

  const renderFamilia = () => {
    const tieneHijos = window.SGA_DB.query(
      'SELECT 1 FROM productos WHERE producto_madre_id = ? AND activo = 1 LIMIT 1',
      [state.producto.id]
    ).length > 0;
    const esMadre = state.producto.es_madre === 1 || state.producto.es_madre === '1' || tieneHijos;
    const madrePanel = ge('ed-familia-madre-panel');
    const hijoPanel  = ge('ed-familia-hijo-panel');
    if (madrePanel) madrePanel.style.display = esMadre ? '' : 'none';
    if (hijoPanel)  hijoPanel.style.display  = esMadre ? 'none' : '';
    if (esMadre) {
      renderHijosList();
    } else {
      renderMadreInfo();
    }
  };

  const renderHijosList = () => {
    const hijos = window.SGA_DB.query(`
      SELECT p.id, p.nombre, p.activo, p.hereda_costo, p.hereda_precio,
        cb.codigo AS codigo_barras
      FROM productos p
      LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
      WHERE p.producto_madre_id = ?
      ORDER BY p.nombre
    `, [state.productoId]);

    const list = ge('ed-hijos-list');
    if (!list) return;

    if (!hijos.length) {
      list.innerHTML = '<p class="ed-text-muted">Sin productos hijos asignados.</p>';
      return;
    }

    list.innerHTML = `
      <table class="table">
        <thead>
          <tr>
            <th style="width:54px;text-align:center">Activo</th>
            <th>Nombre</th>
            <th>Código</th>
            <th style="width:100px;text-align:center">Hereda costo</th>
            <th style="width:100px;text-align:center">Hereda precio</th>
            <th style="width:44px"></th>
          </tr>
        </thead>
        <tbody>
          ${hijos.map(h => {
            const hc = h.hereda_costo == null || h.hereda_costo === 1 || h.hereda_costo === '1';
            const hp = h.hereda_precio == null || h.hereda_precio === 1 || h.hereda_precio === '1';
            return `
            <tr>
              <td style="text-align:center">
                <input type="checkbox" class="ed-hijo-activo-chk"
                  data-id="${escapeHtml(h.id)}" data-nombre="${escapeHtml(h.nombre)}"
                  ${h.activo ? 'checked' : ''}>
              </td>
              <td>${escapeHtml(h.nombre)}</td>
              <td>${escapeHtml(h.codigo_barras || '-')}</td>
              <td style="text-align:center">
                <input type="checkbox" class="ed-hijo-hereda-costo"
                  data-id="${escapeHtml(h.id)}" ${hc ? 'checked' : ''}>
              </td>
              <td style="text-align:center">
                <input type="checkbox" class="ed-hijo-hereda-precio"
                  data-id="${escapeHtml(h.id)}" ${hp ? 'checked' : ''}>
              </td>
              <td>
                <button class="btn btn-sm btn-secondary ed-btn-edit-hijo"
                  data-id="${escapeHtml(h.id)}"
                  data-nombre="${escapeHtml(h.nombre)}"
                  data-hereda-costo="${hc ? 1 : 0}"
                  data-hereda-precio="${hp ? 1 : 0}">✏️</button>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>`;

    list.querySelectorAll('.ed-hijo-activo-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        if (chk.checked) return; // re-activating not supported from this toggle
        if (!confirm(`¿Desvincular "${chk.dataset.nombre}" de esta familia?`)) {
          chk.checked = true;
          return;
        }
        const now = window.SGA_Utils.formatISODate(new Date());
        window.SGA_DB.run(
          "UPDATE productos SET producto_madre_id = NULL, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?",
          [now, now, chk.dataset.id]
        );
        showToast('Hijo desvinculado');
        renderHijosList();
      });
    });

    list.querySelectorAll('.ed-hijo-hereda-costo').forEach(chk => {
      chk.addEventListener('change', () => {
        const now = window.SGA_Utils.formatISODate(new Date());
        window.SGA_DB.run(
          'UPDATE productos SET hereda_costo = ?, updated_at = ? WHERE id = ?',
          [chk.checked ? 1 : 0, now, chk.dataset.id]
        );
        showToast('Actualizado');
      });
    });

    list.querySelectorAll('.ed-hijo-hereda-precio').forEach(chk => {
      chk.addEventListener('change', () => {
        const now = window.SGA_Utils.formatISODate(new Date());
        window.SGA_DB.run(
          'UPDATE productos SET hereda_precio = ?, updated_at = ? WHERE id = ?',
          [chk.checked ? 1 : 0, now, chk.dataset.id]
        );
        showToast('Actualizado');
      });
    });

    list.querySelectorAll('.ed-btn-edit-hijo').forEach(btn => {
      btn.addEventListener('click', () => {
        openHijoEditModal(btn.dataset.id, btn.dataset.nombre, btn.dataset.heredaCosto, btn.dataset.heredaPrecio);
      });
    });
  };

  const renderMadreInfo = () => {
    const p = state.producto;
    const tieneMadre = !!p.producto_madre_id;
    const madreInfo = ge('ed-current-madre-info');
    if (madreInfo) {
      madreInfo.style.display = tieneMadre ? '' : 'none';
      if (tieneMadre) {
        const madreRow = window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [p.producto_madre_id]);
        const madreNombre = ge('ed-current-madre-nombre');
        if (madreNombre) madreNombre.textContent = madreRow.length ? madreRow[0].nombre : '(desconocida)';
      }
    }

    // Desvincular
    const desvinBtn = ge('ed-btn-desvincular-madre');
    if (desvinBtn) {
      desvinBtn.onclick = () => {
        if (!confirm('¿Desvincular este producto de su madre?')) return;
        const now = window.SGA_Utils.formatISODate(new Date());
        window.SGA_DB.run(
          "UPDATE productos SET producto_madre_id = NULL, hereda_costo = 0, hereda_precio = 0, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?",
          [now, now, state.productoId]
        );
        state.producto.producto_madre_id = null;
        state.producto.hereda_costo = 0;
        state.producto.hereda_precio = 0;
        showToast('Desvinculado de la madre');
        renderMadreInfo();
      };
    }

    // Buscar madre input — re-bind each time to avoid stale closures
    const buscarInput = ge('ed-buscar-madre-input');
    if (buscarInput) {
      buscarInput.value = '';
      const newInput = buscarInput.cloneNode(true);
      buscarInput.parentNode.replaceChild(newInput, buscarInput);
      const doSearch = () => {
        const q = newInput.value.trim().toLowerCase();
        const resultsDiv = ge('ed-buscar-madre-results');
        if (!resultsDiv) return;
        if (!q) { resultsDiv.style.display = 'none'; return; }
        const todosChk = ge('ed-buscar-madre-todos');
        const todos = todosChk?.checked;
        const baseQuery = todos
          ? `SELECT p.id, p.nombre, p.es_madre,
               (CASE WHEN p.es_madre = 1 OR EXISTS(SELECT 1 FROM productos h WHERE h.producto_madre_id = p.id) THEN 1 ELSE 0 END) AS es_madre_efectivo
             FROM productos p
             WHERE p.activo = 1 AND p.id != ? AND sin_tildes(p.nombre) LIKE ?
             ORDER BY sin_tildes(p.nombre) LIMIT 10`
          : `SELECT p.id, p.nombre, p.es_madre,
               1 AS es_madre_efectivo
             FROM productos p
             WHERE p.activo = 1 AND p.id != ? AND sin_tildes(p.nombre) LIKE ?
               AND (p.es_madre = 1 OR EXISTS(SELECT 1 FROM productos h WHERE h.producto_madre_id = p.id))
             ORDER BY sin_tildes(p.nombre) LIMIT 10`;
        const resultados = window.SGA_DB.query(baseQuery, [state.productoId, '%' + window.SGA_Utils.sinTildes(q) + '%']);
        if (!resultados.length) {
          resultsDiv.innerHTML = '<div class="ed-search-result-item ed-text-muted">Sin resultados</div>';
          resultsDiv.style.display = '';
          return;
        }
        resultsDiv.innerHTML = resultados.map(m => {
          const badge = !m.es_madre_efectivo
            ? `<span style="font-size:10px;color:#e65100;background:#fff3e0;padding:1px 5px;border-radius:4px;margin-left:6px">no es madre aún</span>`
            : '';
          return `<div class="ed-search-result-item" data-id="${escapeHtml(m.id)}" data-nombre="${escapeHtml(m.nombre)}" data-es-madre="${m.es_madre_efectivo ? '1' : '0'}">${escapeHtml(m.nombre)}${badge}</div>`;
        }).join('');
        resultsDiv.style.display = '';
        resultsDiv.querySelectorAll('.ed-search-result-item[data-id]').forEach(item => {
          item.addEventListener('click', () => {
            newInput.value = item.dataset.nombre;
            resultsDiv.style.display = 'none';
            confirmAsignarMadre(item.dataset.id, item.dataset.nombre, item.dataset.esMadre === '1');
          });
        });
      };
      newInput.addEventListener('input', doSearch);
      ge('ed-buscar-madre-todos')?.addEventListener('change', doSearch);
    }
  };

  // ── FAMILIA MODALS ─────────────────────────────────────────────────────────

  const openFamiliaModal = (contentHTML, onConfirm) => {
    closeFamiliaModal();
    const overlay = document.createElement('div');
    overlay.id = 'ed-familia-modal-overlay';
    overlay.className = 'ed-familia-overlay';
    const modal = document.createElement('div');
    modal.id = 'ed-familia-modal';
    modal.className = 'ed-familia-modal-box';
    modal.innerHTML = contentHTML;
    document.body.appendChild(overlay);
    document.body.appendChild(modal);
    const confirmBtn = ge('fam-btn-confirm');
    if (confirmBtn) confirmBtn.addEventListener('click', onConfirm);
    const cancelBtn = ge('fam-btn-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', closeFamiliaModal);
    overlay.addEventListener('click', closeFamiliaModal);
  };

  const closeFamiliaModal = () => {
    ['ed-familia-modal-overlay', 'ed-familia-modal'].forEach(id => {
      const el = ge(id);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    });
  };

  const openHijoEditModal = (hijoId, hijoNombre, heredaCosto, heredaPrecio) => {
    const hc = heredaCosto === '1' || heredaCosto === 1 || heredaCosto === true;
    const hp = heredaPrecio === '1' || heredaPrecio === 1 || heredaPrecio === true;
    openFamiliaModal(`
      <h4 style="margin:0 0 16px;font-size:16px">✏️ ${escapeHtml(hijoNombre)}</h4>
      <div class="form-group" style="margin-bottom:14px">
        <div class="ed-toggle-row">
          <label class="ed-toggle-switch">
            <input type="checkbox" id="fam-hereda-costo" ${hc ? 'checked' : ''}>
            <span class="ed-toggle-slider"></span>
          </label>
          <span>Hereda costo de la madre</span>
        </div>
      </div>
      <div class="form-group" style="margin-bottom:20px">
        <div class="ed-toggle-row">
          <label class="ed-toggle-switch">
            <input type="checkbox" id="fam-hereda-precio" ${hp ? 'checked' : ''}>
            <span class="ed-toggle-slider"></span>
          </label>
          <span>Hereda precio de la madre</span>
        </div>
      </div>
      <div style="display:flex;gap:8px">
        <button id="fam-btn-confirm" class="btn btn-primary btn-sm">Guardar</button>
        <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cancelar</button>
      </div>
    `, () => {
      const newHC = (ge('fam-hereda-costo') || {}).checked ? 1 : 0;
      const newHP = (ge('fam-hereda-precio') || {}).checked ? 1 : 0;
      const now = window.SGA_Utils.formatISODate(new Date());
      window.SGA_DB.run(
        'UPDATE productos SET hereda_costo = ?, hereda_precio = ?, updated_at = ? WHERE id = ?',
        [newHC, newHP, now, hijoId]
      );
      closeFamiliaModal();
      showToast('Herencia actualizada');
      renderHijosList();
    });
  };

  const openAgregarHijoModal = () => {
    openFamiliaModal(`
      <h4 style="margin:0 0 16px;font-size:16px">+ Agregar hijo</h4>
      <div class="form-group">
        <label style="font-size:13px;color:var(--color-text-secondary)">Buscar producto</label>
        <input type="text" id="fam-buscar-hijo" class="input-full" placeholder="Escribir nombre..." autocomplete="off">
      </div>
      <div id="fam-hijo-results" style="border:1px solid var(--color-border);border-radius:6px;max-height:180px;overflow-y:auto;margin:6px 0;display:none"></div>
      <div id="fam-hijo-confirm" style="display:none;margin-top:12px"></div>
      <div style="margin-top:16px">
        <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cancelar</button>
      </div>
    `, () => {});

    const buscarInput = ge('fam-buscar-hijo');
    if (buscarInput) {
      buscarInput.focus();
      buscarInput.addEventListener('input', () => {
        const q = buscarInput.value.trim().toLowerCase();
        const resultsDiv = ge('fam-hijo-results');
        if (!resultsDiv) return;
        if (!q) { resultsDiv.style.display = 'none'; return; }

        const currentHijoIds = window.SGA_DB.query(
          'SELECT id FROM productos WHERE producto_madre_id = ?', [state.productoId]
        ).map(r => r.id);
        const excludeIds = new Set([state.productoId, ...currentHijoIds]);

        const productos = window.SGA_DB.query(
          "SELECT id, nombre, producto_madre_id, es_madre FROM productos WHERE activo = 1 AND sin_tildes(nombre) LIKE ? ORDER BY sin_tildes(nombre) LIMIT 15",
          ['%' + window.SGA_Utils.sinTildes(q) + '%']
        ).filter(pr => !excludeIds.has(pr.id));

        if (!productos.length) {
          resultsDiv.innerHTML = '<div class="fam-hijo-result-item ed-text-muted">Sin resultados</div>';
          resultsDiv.style.display = '';
          return;
        }
        resultsDiv.innerHTML = productos.map(pr =>
          `<div class="fam-hijo-result-item" data-id="${escapeHtml(pr.id)}"
              data-nombre="${escapeHtml(pr.nombre)}"
              data-has-madre="${pr.producto_madre_id ? 'true' : 'false'}"
              data-madre-id="${escapeHtml(pr.producto_madre_id || '')}">
            ${escapeHtml(pr.nombre)}${pr.es_madre ? ' <span style="font-size:11px;color:var(--color-text-secondary)">(ya es madre)</span>' : ''}
          </div>`
        ).join('');
        resultsDiv.style.display = '';
        resultsDiv.querySelectorAll('.fam-hijo-result-item[data-id]').forEach(item => {
          item.addEventListener('click', () => {
            buscarInput.value = item.dataset.nombre;
            resultsDiv.style.display = 'none';
            showHijoConfirmation(item.dataset.id, item.dataset.nombre,
              item.dataset.hasMadre === 'true', item.dataset.madreId);
          });
        });
      });
    }
  };

  const showHijoConfirmation = (productoId, nombre, hasMadre, madreId) => {
    const confirmDiv = ge('fam-hijo-confirm');
    if (!confirmDiv) return;
    if (hasMadre && madreId) {
      const madreRows = window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [madreId]);
      const nombreMadreActual = madreRows.length ? madreRows[0].nombre : '(desconocida)';
      confirmDiv.innerHTML = `
        <div style="background:#fff3cd;border:1px solid #ffc107;border-radius:6px;padding:10px 14px;margin-bottom:10px;font-size:13px">
          ⚠️ Este producto ya es hijo de <strong>${escapeHtml(nombreMadreActual)}</strong>
        </div>
        <div style="display:flex;gap:8px">
          <button id="fam-btn-mantener-madre" class="btn btn-outline btn-sm">Mantener madre actual</button>
          <button id="fam-btn-cambiar-madre" class="btn btn-primary btn-sm">Cambiar madre</button>
        </div>`;
      confirmDiv.style.display = '';
      ge('fam-btn-mantener-madre').addEventListener('click', closeFamiliaModal);
      ge('fam-btn-cambiar-madre').addEventListener('click', () => showInheritanceForm(productoId, nombre));
    } else {
      showInheritanceForm(productoId, nombre);
    }
  };

  const showInheritanceForm = (hijoId, hijoNombre) => {
    const confirmDiv = ge('fam-hijo-confirm');
    if (!confirmDiv) return;
    confirmDiv.innerHTML = `
      <p style="margin:0 0 10px;font-size:14px">¿Qué hereda <strong>${escapeHtml(hijoNombre)}</strong>?</p>
      <label class="checkbox-label" style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <input type="checkbox" id="fam-nuevo-hereda-costo" checked> Heredar costo
      </label>
      <label class="checkbox-label" style="display:flex;align-items:center;gap:8px;margin-bottom:14px">
        <input type="checkbox" id="fam-nuevo-hereda-precio" checked> Heredar precio
      </label>
      <div style="display:flex;gap:8px">
        <button id="fam-btn-confirmar-hijo" class="btn btn-primary btn-sm">Confirmar</button>
        <button id="fam-btn-cancelar-hijo" class="btn btn-outline btn-sm">Cancelar</button>
      </div>`;
    confirmDiv.style.display = '';
    ge('fam-btn-cancelar-hijo').addEventListener('click', closeFamiliaModal);
    ge('fam-btn-confirmar-hijo').addEventListener('click', () => {
      const heredaCosto  = (ge('fam-nuevo-hereda-costo')  || {}).checked ? 1 : 0;
      const heredaPrecio = (ge('fam-nuevo-hereda-precio') || {}).checked ? 1 : 0;
      const now = window.SGA_Utils.formatISODate(new Date());
      window.SGA_DB.run(
        "UPDATE productos SET producto_madre_id = ?, hereda_costo = ?, hereda_precio = ?, es_madre = 0, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?",
        [state.productoId, heredaCosto, heredaPrecio, now, now, hijoId]
      );
      closeFamiliaModal();
      showToast('Hijo agregado a la familia');
      renderHijosList();
    });
  };

  const confirmAsignarMadre = (madreId, madreNombre, yaEsMadre = true) => {
    const advertencia = !yaEsMadre
      ? `<div style="margin-bottom:14px;padding:8px 12px;background:#fff3e0;border:1px solid #ffcc80;border-radius:6px;font-size:13px;color:#e65100">
           ⚠ <strong>${escapeHtml(madreNombre)}</strong> no es madre actualmente. Al confirmar, se convertirá en producto madre automáticamente.
         </div>`
      : '';
    openFamiliaModal(`
      <h4 style="margin:0 0 12px;font-size:16px">¿Asignar madre?</h4>
      <p style="margin:0 0 14px;font-size:14px">Asignar <strong>${escapeHtml(madreNombre)}</strong> como madre de este producto.</p>
      ${advertencia}
      <label class="checkbox-label" style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <input type="checkbox" id="fam-hereda-costo" checked> Heredar costo de la madre
      </label>
      <label class="checkbox-label" style="display:flex;align-items:center;gap:8px;margin-bottom:20px">
        <input type="checkbox" id="fam-hereda-precio" checked> Heredar precio de la madre
      </label>
      <div style="display:flex;gap:8px">
        <button id="fam-btn-confirm" class="btn btn-primary btn-sm">Confirmar</button>
        <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cancelar</button>
      </div>
    `, () => {
      const hc  = (ge('fam-hereda-costo')  || {}).checked ? 1 : 0;
      const hp  = (ge('fam-hereda-precio') || {}).checked ? 1 : 0;
      const now = window.SGA_Utils.formatISODate(new Date());
      // Si no era madre, convertirla
      if (!yaEsMadre) {
        window.SGA_DB.run(
          "UPDATE productos SET es_madre = 1, sync_status = 'pending', updated_at = ? WHERE id = ?",
          [now, madreId]
        );
      }
      window.SGA_DB.run(
        "UPDATE productos SET producto_madre_id = ?, hereda_costo = ?, hereda_precio = ?, es_madre = 0, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?",
        [madreId, hc, hp, now, now, state.productoId]
      );
      state.producto.producto_madre_id = madreId;
      state.producto.hereda_costo = hc;
      state.producto.hereda_precio = hp;
      closeFamiliaModal();
      showToast(yaEsMadre ? 'Madre asignada' : 'Madre asignada y convertida a producto madre');
      renderMadreInfo();
    });
  };

  // ── TRANSACCIONES LEDGER ───────────────────────────────────────────────────

  const TX_BADGE = {
    venta:             'background:#1565C0;color:white',
    compra:            'background:#2E7D32;color:white',
    ajuste:            'background:#616161;color:white',
    ajuste_positivo:   'background:#616161;color:white',
    ajuste_negativo:   'background:#616161;color:white',
    devolucion_venta:  'background:#E65100;color:white',
    devolucion_compra: 'background:#E65100;color:white',
    consumo_interno:   'background:#6A1B9A;color:white',
    rotura:            'background:#B71C1C;color:white',
    anulacion_venta:   'background:#0D47A1;color:white',
    edicion_venta:     'background:#1565C0;color:white',
    devolucion:        'background:#E65100;color:white',
    compra_edicion:    'background:#2E7D32;color:white',
    remito:            'background:#00695C;color:white',
    remito_edicion:    'background:#00695C;color:white',
    vencimiento:       'background:#B71C1C;color:white',
    ajuste_aprobado:   'background:#616161;color:white',
    ajuste_conteo:     'background:#F9A825;color:#222',
    importacion:       'background:#F9A825;color:#222',
    saldo_inicial:     'background:#455A64;color:white',
    sync:              'background:#9E9E9E;color:white',
  };


  const TX_LABEL = {
    venta:             'Venta',
    compra:            'Compra',
    ajuste:            'Ajuste',
    ajuste_positivo:   'Ajuste +',
    ajuste_negativo:   'Ajuste -',
    devolucion_venta:  'Dev. Venta',
    devolucion_compra: 'Dev. Compra',
    consumo_interno:   'Consumo',
    rotura:            'Rotura',
    // tipos del registro de movimientos (stock_movimientos)
    anulacion_venta:   'Anulación',
    edicion_venta:     'Edición venta',
    devolucion:        'Devolución',
    compra_edicion:    'Edición compra',
    anulacion_compra:  'Anulación compra',
    nc_devolucion:     'Devolución a proveedor',
    nc_anulacion:      'Anulación NC',
    remito:            'Remito',
    remito_edicion:    'Edición remito',
    vencimiento:       'Vencimiento',
    ajuste_aprobado:   'Ajuste aprobado',
    ajuste_conteo:     'Conteo',
    importacion:       'Importación',
    saldo_inicial:     'Saldo inicial',
    sync:              'Sincronización',
  };
  // Categoria de filtro (select "Tipo") de cada tipo de movimiento del registro
  const TX_CATEGORIA = {
    venta: 'venta', anulacion_venta: 'venta', edicion_venta: 'venta',
    devolucion: 'devolucion',
    compra: 'compra', compra_edicion: 'compra', anulacion_compra: 'compra',
    nc_devolucion: 'compra', nc_anulacion: 'compra',
    remito: 'compra', remito_edicion: 'compra',
  };
  // A que pantalla lleva el link de un movimiento, segun el documento que lo origino
  const TX_NAV = { ventas: 'venta', compras: 'compra', remitos: null, devoluciones: null, stock_ajustes: 'ajuste' };

  const fmtFecha = (str) => {
    if (!str) return '-';
    const d = new Date(str);
    if (isNaN(d)) return str;
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth()+1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const renderTransacciones = () => {
    // Populate sucursal filter
    const sucSel = ge('ed-tx-sucursal');
    if (sucSel) {
      sucSel.innerHTML = '<option value="">Todas</option>' +
        state.sucursales.map(s =>
          `<option value="${escapeHtml(s.id)}">${escapeHtml(s.nombre)}</option>`
        ).join('');
      const grp = ge('ed-tx-sucursal-group');
      if (grp) grp.style.display = state.sucursales.length > 1 ? '' : 'none';
    }
    // Show current stock
    const currentUser = window.SGA_Auth.getCurrentUser();
    const sucId = currentUser?.sucursal_id || '1';
    const stockRow = window.SGA_DB.query(
      'SELECT COALESCE(cantidad,0) AS cant FROM stock WHERE producto_id=? AND sucursal_id=?',
      [state.productoId, sucId]
    );
    const el = ge('ed-tx-stock-actual');
    if (el) el.textContent = (stockRow.length ? stockRow[0].cant : 0) + ' unidades';

    loadLedger();
  };

  const loadLedger = () => {
    const desde   = (ge('ed-tx-desde')    || {}).value || '';
    const hasta   = (ge('ed-tx-hasta')    || {}).value || '';
    const tipoFlt = (ge('ed-tx-tipo')     || {}).value || '';
    const sucFlt  = (ge('ed-tx-sucursal') || {}).value || '';

    const inDateRange = (fecha) => {
      if (!fecha) return true;
      if (desde && fecha < desde) return false;
      if (hasta && fecha.substring(0,10) > hasta) return false;
      return true;
    };

    // Registro REAL de movimientos de stock (stock_movimientos): cada cambio, exacto, con quien y
    // por que. El saldo se calcula sobre TODOS los movimientos (y despues se filtra para mostrar),
    // asi la columna Saldo es siempre el stock verdadero y termina en el stock actual.
    try {
      const reales = window.SGA_DB.query(`
        SELECT m.*, COALESCE(u.nombre, '') AS usuario_nombre
        FROM stock_movimientos m LEFT JOIN usuarios u ON u.id = m.usuario_id
        WHERE m.producto_id = ? ${sucFlt ? 'AND m.sucursal_id = ?' : ''}
        ORDER BY m.fecha ASC, m.rowid ASC`,
        sucFlt ? [state.productoId, sucFlt] : [state.productoId]);
      if (reales.length) {
        let saldoReal = 0;
        const todos = reales.map(r => {
          saldoReal += r.delta;
          const nav = Object.prototype.hasOwnProperty.call(TX_NAV, r.ref_tipo) ? TX_NAV[r.ref_tipo] : null;
          return {
            id: r.id, tipo: r.tipo, fecha: r.fecha, saldo: Math.round(saldoReal * 10000) / 10000,
            descripcion: (r.motivo || TX_LABEL[r.tipo] || r.tipo) + (r.usuario_nombre ? ` — ${r.usuario_nombre}` : ''),
            debe: r.delta > 0 ? r.delta : 0, haber: r.delta < 0 ? -r.delta : 0,
            ref_id: r.ref_id || r.id, nav,
          };
        });
        const categoria = (t) => TX_CATEGORIA[t] || 'ajuste';
        renderLedger(todos.filter(m => inDateRange(m.fecha) && (!tipoFlt || categoria(m.tipo) === tipoFlt)));
        return;
      }
    } catch (e) { /* sin registro de movimientos todavia: se usa el historial reconstruido de abajo */ }

    let movements = [];

    // 1. Ventas
    if (!tipoFlt || tipoFlt === 'venta') {
      try {
        window.SGA_DB.query(`
          SELECT v.id AS venta_id, v.fecha, vi.cantidad, v.sucursal_id,
            COALESCE(c.nombre || ' ' || COALESCE(c.apellido,''), 'Consumidor final') AS cliente,
            COALESCE(u.nombre, '-') AS vendedor
          FROM venta_items vi
          JOIN ventas v ON v.id = vi.venta_id
          LEFT JOIN clientes c ON c.id = v.cliente_id
          LEFT JOIN usuarios u ON u.id = v.usuario_id
          WHERE vi.producto_id = ?
          ORDER BY v.fecha ASC
        `, [state.productoId]).forEach(r => {
          if (!inDateRange(r.fecha)) return;
          if (sucFlt && r.sucursal_id !== sucFlt) return;
          movements.push({
            id: r.venta_id, tipo: 'venta', fecha: r.fecha,
            descripcion: `Venta a ${r.cliente} — Vendedor: ${r.vendedor}`,
            debe: 0, haber: r.cantidad, ref_id: r.venta_id,
          });
        });
      } catch(e) { /* no ventas */ }
    }

    // 2. Compras
    if (!tipoFlt || tipoFlt === 'compra') {
      try {
        window.SGA_DB.query(`
          SELECT c.id AS compra_id, c.fecha, ci.cantidad, c.sucursal_id,
            COALESCE(pr.razon_social, '-') AS proveedor,
            c.numero_factura
          FROM compra_items ci
          JOIN compras c ON c.id = ci.compra_id
          LEFT JOIN proveedores pr ON pr.id = c.proveedor_id
          WHERE ci.producto_id = ?
          ORDER BY c.fecha ASC
        `, [state.productoId]).forEach(r => {
          if (!inDateRange(r.fecha)) return;
          if (sucFlt && r.sucursal_id !== sucFlt) return;
          movements.push({
            id: r.compra_id, tipo: 'compra', fecha: r.fecha,
            descripcion: `Compra a ${r.proveedor}${r.numero_factura ? ' — Factura: ' + r.numero_factura : ''}`,
            debe: r.cantidad, haber: 0, ref_id: r.compra_id,
          });
        });
      } catch(e) { /* no compras */ }
    }

    // 3. Ajustes manuales (stock_ajustes)
    if (!tipoFlt || tipoFlt === 'ajuste') {
      try {
        window.SGA_DB.query(`
          SELECT sa.id, sa.fecha, sa.tipo, sa.cantidad, sa.motivo, sa.sucursal_id
          FROM stock_ajustes sa
          WHERE sa.producto_id = ?
          ORDER BY sa.fecha ASC
        `, [state.productoId]).forEach(r => {
          if (!inDateRange(r.fecha)) return;
          if (sucFlt && r.sucursal_id !== sucFlt) return;
          const isPos = r.tipo === 'ajuste_positivo';
          movements.push({
            id: r.id, tipo: r.tipo, fecha: r.fecha,
            descripcion: `Ajuste manual — ${r.motivo || 'Sin motivo'}`,
            debe: isPos ? r.cantidad : 0,
            haber: isPos ? 0 : r.cantidad,
            ref_id: r.id,
          });
        });
      } catch(e) { /* table may not exist yet */ }
    }

    // Sort chronologically, calculate running saldo
    movements.sort((a, b) => (a.fecha || '').localeCompare(b.fecha || ''));
    let saldo = 0;
    movements.forEach(m => { saldo += m.debe - m.haber; m.saldo = saldo; });

    renderLedger(movements);
  };

  const renderLedger = (movements) => {
    const tbody = ge('ed-tx-tbody');
    if (!tbody) return;

    if (!movements.length) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--color-text-secondary);padding:28px">
        Sin movimientos registrados</td></tr>`;
      return;
    }

    tbody.innerHTML = movements.map(m => {
      const badge  = TX_BADGE[m.tipo] || 'background:#9E9E9E;color:white';
      const label  = escapeHtml(TX_LABEL[m.tipo] || m.tipo);
      const shortId = String(m.ref_id || m.id).slice(-8).toUpperCase();
      const debeStr  = m.debe  > 0 ? `<span style="color:#388E3C;font-weight:600">+${m.debe}</span>` : '–';
      const haberStr = m.haber > 0 ? `<span style="color:#d32f2f;font-weight:600">-${m.haber}</span>` : '–';
      const saldoClr = m.saldo >= 0 ? 'inherit' : '#d32f2f';
      // Los movimientos del registro real traen `nav` (a que pantalla ir; null = sin detalle navegable)
      const navTipo  = m.nav !== undefined ? m.nav : m.tipo;
      const linkId   = navTipo
        ? `<a href="#" class="ed-tx-link" data-tipo="${escapeHtml(navTipo)}" data-ref="${escapeHtml(m.ref_id)}"
             style="font-family:monospace;font-size:11px;color:var(--color-primary)">${shortId}</a>`
        : `<span style="font-family:monospace;font-size:11px;color:#888">${shortId}</span>`;
      const linkBtn  = navTipo
        ? `<button class="btn btn-sm btn-secondary ed-tx-link" style="padding:2px 6px"
            data-tipo="${escapeHtml(navTipo)}" data-ref="${escapeHtml(m.ref_id)}" title="Ver detalle">🔍</button>`
        : '';
      return `<tr>
        <td>${linkId}</td>
        <td style="font-size:12px;white-space:nowrap">${fmtFecha(m.fecha)}</td>
        <td><span style="display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;${badge}">${label}</span></td>
        <td style="font-size:12px">${escapeHtml(m.descripcion)}</td>
        <td style="text-align:right">${debeStr}</td>
        <td style="text-align:right">${haberStr}</td>
        <td style="text-align:right;font-weight:600;color:${saldoClr}">${m.saldo}</td>
        <td>${linkBtn}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.ed-tx-link').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        navegarAOperacion(el.dataset.tipo, el.dataset.ref);
      });
    });
  };

  // ── HISTORIAL DE PRECIOS ───────────────────────────────────────────────────
  // Lee precios_historial (lo escribe un trigger de productos, ver db.js: cubre editor,
  // compras, familia, informes, importacion... sin que esta pantalla sepa de ellos).

  const HP_ORIGEN = {
    editor:               ['Editor de producto',     'background:#1565C0;color:white'],
    compra:               ['Compra',                 'background:#2E7D32;color:white'],
    compra_edicion:       ['Edición de compra',      'background:#2E7D32;color:white'],
    anulacion_compra:     ['Anulación de compra',    'background:#B71C1C;color:white'],
    markup_fijo:          ['Markup predeterminado',  'background:#00695C;color:white'],
    familia:              ['Familia',                'background:#6A1B9A;color:white'],
    familias_desajustadas:['Corrección de familias', 'background:#6A1B9A;color:white'],
    informe_precios:      ['Informe de precios',     'background:#E65100;color:white'],
    historial_compras:    ['Historial de compras',   'background:#2E7D32;color:white'],
    productos_rapido:     ['Edición rápida',         'background:#1565C0;color:white'],
    importacion:          ['Importación',            'background:#F9A825;color:#222'],
    otro:                 ['Otro',                   'background:#9E9E9E;color:white'],
  };
  const hpOrigen = (o) => {
    if (HP_ORIGEN[o]) return HP_ORIGEN[o];
    if (String(o || '').startsWith('alta')) return ['Alta del producto', 'background:#455A64;color:white'];
    return [o || 'Otro', 'background:#9E9E9E;color:white'];
  };

  const renderHistorialPrecios = () => {
    const tbody = ge('ed-hp-tbody');
    if (!tbody) return;
    const filtro = (ge('ed-hp-filtro') || {}).value || '';
    const money = (n) => window.SGA_Utils.formatCurrency(n);
    const cambio = (a, b) => Math.abs((parseFloat(a) || 0) - (parseFloat(b) || 0)) > 0.0001;

    let filas = [];
    try {
      filas = window.SGA_DB.query(`
        SELECT h.*, COALESCE(u.nombre, '') AS usuario_nombre,
               c.numero_factura AS compra_factura, COALESCE(pr.razon_social, '') AS compra_proveedor
        FROM precios_historial h
        LEFT JOIN usuarios u ON u.id = h.usuario_id
        LEFT JOIN compras c ON h.ref_tipo = 'compras' AND c.id = h.ref_id
        LEFT JOIN proveedores pr ON pr.id = c.proveedor_id
        WHERE h.producto_id = ?
        ORDER BY h.fecha DESC, h.rowid DESC`, [state.productoId]);
    } catch (e) { /* tabla todavia no creada */ }

    if (filtro === 'costo')  filas = filas.filter(h => h.costo_anterior == null || cambio(h.costo_anterior, h.costo_nuevo) || cambio(h.costo_paquete_anterior, h.costo_paquete_nuevo));
    if (filtro === 'precio') filas = filas.filter(h => h.precio_anterior == null || cambio(h.precio_anterior, h.precio_nuevo));

    if (!filas.length) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--color-text-secondary);padding:28px">
        Sin cambios registrados todavía. De acá en adelante, cada cambio de costo o precio queda anotado.</td></tr>`;
      return;
    }

    // "$100 → $120 (+20%)" -- o solo el valor si es el alta (no hay anterior). Si ese valor NO cambió
    // se muestra igual, en gris: es el que regía en el momento de este registro (pedido del dueño,
    // 24/11/2026: al registrar un cambio de costo quiere ver a qué precio se estaba vendiendo).
    const celda = (ant, nuevo, extraTitulo) => {
      if (ant == null) return `<span title="${escapeHtml(extraTitulo || '')}">${nuevo == null ? '—' : money(nuevo)}</span>`;
      if (!cambio(ant, nuevo)) {
        return nuevo == null ? '<span style="color:#9e9e9e">—</span>'
          : `<span class="ed-hp-sin-cambio" style="color:#757575" title="Sin cambio: valor vigente al momento de este registro">${money(nuevo)}</span>`;
      }
      const a = parseFloat(ant) || 0, n = parseFloat(nuevo) || 0;
      const pct = a > 0 ? ((n - a) / a * 100) : null;
      const color = n > a ? '#d32f2f' : '#388E3C';   // en costo, subir es "malo"; el color es solo orientativo
      // nowrap: "viejo → nuevo" siempre en un solo renglón. Partido en dos, la flecha quedaba al final
      // de una línea y no se entendía hacia dónde había ido el precio (el % sí puede bajar de línea).
      return `<span class="ed-hp-cambio" style="white-space:nowrap" title="${escapeHtml(extraTitulo || '')}">${money(a)} → <strong>${money(n)}</strong></span>` +
             (pct === null ? '' : ` <span style="color:${color};font-size:11px">(${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)</span>`);
    };

    tbody.innerHTML = filas.map(h => {
      const [label, estilo] = hpOrigen(h.origen);
      const mg = (parseFloat(h.precio_nuevo) > 0 && parseFloat(h.costo_nuevo) > 0)
        ? ((h.precio_nuevo - h.costo_nuevo) / h.precio_nuevo * 100) : null;
      const paquete = (h.costo_paquete_anterior != null && cambio(h.costo_paquete_anterior, h.costo_paquete_nuevo))
        ? `Costo por paquete: ${money(h.costo_paquete_anterior)} → ${money(h.costo_paquete_nuevo)}` : '';
      let detalle = h.detalle ? escapeHtml(h.detalle) : '';
      if (h.ref_tipo === 'compras' && h.ref_id) {
        const txt = `Compra${h.compra_proveedor ? ' a ' + escapeHtml(h.compra_proveedor) : ''}${h.compra_factura ? ' — Factura ' + escapeHtml(h.compra_factura) : ''}`;
        detalle = (detalle ? detalle + ' · ' : '') +
          `<a href="#" class="ed-hp-link" data-ref="${escapeHtml(h.ref_id)}" style="color:var(--color-primary)">${txt}</a>`;
      }
      return `<tr>
        <td style="font-size:12px;white-space:nowrap">${fmtFecha(h.fecha)}</td>
        <td><span style="display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;${estilo}">${escapeHtml(label)}</span></td>
        <td style="text-align:right">${celda(h.costo_anterior, h.costo_nuevo, paquete)}</td>
        <td style="text-align:right">${celda(h.precio_anterior, h.precio_nuevo)}</td>
        <td style="text-align:right;font-size:12px;color:${mg !== null && mg < 15 ? '#d32f2f' : 'inherit'}">${mg === null ? '—' : mg.toFixed(1) + '%'}</td>
        <td style="font-size:12px">${escapeHtml(h.usuario_nombre || '—')}</td>
        <td style="font-size:12px">${detalle || '—'}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.ed-hp-link').forEach(el => {
      el.addEventListener('click', (e) => { e.preventDefault(); navegarAOperacion('compra', el.dataset.ref); });
    });
  };

  // "Ver detalle" de una venta/compra NUNCA navegó de verdad -- los
  // sessionStorage 'highlight_venta'/'highlight_compra' que seteaba antes no
  // los lee ningún módulo (ni pos.js ni compras_v2.js), y encima el hash
  // apuntaba a '#compras', una ruta que no existe (el módulo real es
  // 'compras_v2' desde que se renombró) -- eso es el 404 reportado por el
  // usuario (11/11/2026). En vez de navegar fuera del editor, abre un modal
  // de solo lectura acá mismo, reusando los mismos datos que ya expone
  // Cuentas Corrientes de Proveedores / Clientes para su propio "Ver".
  const navegarAOperacion = (tipo, refId) => {
    if (tipo === 'venta') {
      showVentaDetalle(refId);
    } else if (tipo === 'compra') {
      showCompraDetalle(refId);
    } else {
      showAjusteDetalle(refId);
    }
  };

  // Consulta propia (no via window.SGA_PagosProveedores: ese módulo recién
  // se carga si el usuario ya entró a Cuentas Corrientes de Proveedores en
  // esta sesión, y esta pantalla se llega a cualquiera de los dos editores
  // sin pasar por ahí) -- mismo query que getDetalleCompra() ya duplica en
  // operaciones_stock.js y cuenta_corriente_proveedores.js.
  const getDetalleCompraLocal = (compraId) => {
    const compra = window.SGA_DB.query(`
      SELECT c.*, p.razon_social AS proveedor_nombre, u.nombre AS usuario_nombre
      FROM compras c
      LEFT JOIN proveedores p ON p.id = c.proveedor_id
      LEFT JOIN usuarios u ON u.id = c.usuario_id
      WHERE c.id = ?
    `, [compraId])[0];
    if (!compra) return null;
    compra.items = window.SGA_DB.query(`
      SELECT ci.*, pr.nombre AS producto_nombre
      FROM compra_items ci
      LEFT JOIN productos pr ON pr.id = ci.producto_id
      WHERE ci.compra_id = ?
      ORDER BY pr.nombre
    `, [compraId]);
    return compra;
  };

  const showCompraDetalle = (compraId) => {
    try {
      const c = getDetalleCompraLocal(compraId);
      if (!c) { showToast('Compra no encontrada'); return; }
      const money = (n) => window.SGA_Utils.formatCurrency(n);
      const filas = c.items.map(it => `
        <tr>
          <td>${escapeHtml(it.producto_nombre || '(producto eliminado)')}</td>
          <td style="text-align:right">${it.cantidad}</td>
          <td style="text-align:right">${money(it.costo_unitario)}</td>
        </tr>`).join('');
      openFamiliaModal(`
        <h4 style="margin:0 0 16px;font-size:16px">🔍 Detalle de compra</h4>
        <table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:12px">
          <tr><td style="padding:5px 0;color:#666;width:90px">Proveedor</td><td style="padding:5px 0;font-weight:600">${escapeHtml(c.proveedor_nombre || '–')}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Factura</td><td style="padding:5px 0">${escapeHtml(c.numero_factura || '–')}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Fecha</td><td style="padding:5px 0">${fmtFecha(c.fecha)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Total</td><td style="padding:5px 0;font-weight:600">${money(c.total)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Usuario</td><td style="padding:5px 0">${escapeHtml(c.usuario_nombre || '–')}</td></tr>
        </table>
        <table style="width:100%;font-size:12px;border-collapse:collapse">
          <thead><tr style="color:#666;text-align:left"><th>Producto</th><th style="text-align:right">Cant.</th><th style="text-align:right">Costo</th></tr></thead>
          <tbody>${filas || '<tr><td colspan="3" style="text-align:center;color:#999;padding:10px">Sin productos</td></tr>'}</tbody>
        </table>
        <div style="margin-top:16px">
          <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cerrar</button>
        </div>
      `, () => {});
    } catch (e) { showToast('Error al cargar la compra'); }
  };

  const showVentaDetalle = (ventaId) => {
    try {
      const v = window.SGA_Clientes.getVentaDetalle(ventaId);
      if (!v) { showToast('Venta no encontrada'); return; }
      const money = (n) => window.SGA_Utils.formatCurrency(n);
      const filas = v.items.map(it => `
        <tr>
          <td>${escapeHtml(it.producto_nombre || '(producto eliminado)')}</td>
          <td style="text-align:right">${it.cantidad}</td>
          <td style="text-align:right">${money(it.precio_unitario)}</td>
        </tr>`).join('');
      const pagos = v.pagos.length
        ? v.pagos.map(p => `${escapeHtml(p.medio || 'efectivo')}: ${money(p.monto)}`).join(' + ')
        : '–';
      openFamiliaModal(`
        <h4 style="margin:0 0 16px;font-size:16px">🔍 Detalle de venta</h4>
        <table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:12px">
          <tr><td style="padding:5px 0;color:#666;width:90px">Fecha</td><td style="padding:5px 0">${fmtFecha(v.fecha)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Total</td><td style="padding:5px 0;font-weight:600">${money(v.total)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Pagos</td><td style="padding:5px 0">${pagos}</td></tr>
        </table>
        <table style="width:100%;font-size:12px;border-collapse:collapse">
          <thead><tr style="color:#666;text-align:left"><th>Producto</th><th style="text-align:right">Cant.</th><th style="text-align:right">Precio</th></tr></thead>
          <tbody>${filas || '<tr><td colspan="3" style="text-align:center;color:#999;padding:10px">Sin productos</td></tr>'}</tbody>
        </table>
        <div style="margin-top:16px">
          <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cerrar</button>
        </div>
      `, () => {});
    } catch (e) { showToast('Error al cargar la venta'); }
  };

  const showAjusteDetalle = (ajusteId) => {
    try {
      const rows = window.SGA_DB.query(`
        SELECT sa.*, COALESCE(u.nombre, '-') AS usuario_nombre
        FROM stock_ajustes sa LEFT JOIN usuarios u ON u.id = sa.usuario_id
        WHERE sa.id = ?
      `, [ajusteId]);
      if (!rows.length) { showToast('Ajuste no encontrado'); return; }
      const r = rows[0];
      openFamiliaModal(`
        <h4 style="margin:0 0 16px;font-size:16px">🔍 Detalle de ajuste</h4>
        <table style="width:100%;font-size:13px;border-collapse:collapse">
          <tr><td style="padding:5px 0;color:#666;width:90px">Tipo</td><td style="padding:5px 0;font-weight:600">${escapeHtml(TX_LABEL[r.tipo] || r.tipo)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Cantidad</td><td style="padding:5px 0;font-weight:600">${r.cantidad}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Motivo</td><td style="padding:5px 0">${escapeHtml(r.motivo || '–')}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Usuario</td><td style="padding:5px 0">${escapeHtml(r.usuario_nombre)}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Fecha</td><td style="padding:5px 0">${fmtFecha(r.fecha)}</td></tr>
        </table>
        <div style="margin-top:16px">
          <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cerrar</button>
        </div>
      `, () => {});
    } catch (e) { showToast('Error al cargar detalle'); }
  };

  const openRegistrarMovimientoModal = () => {
    const currentUser = window.SGA_Auth.getCurrentUser();
    const sucId = currentUser?.sucursal_id || '1';
    openFamiliaModal(`
      <h4 style="margin:0 0 16px;font-size:16px">+ Registrar movimiento</h4>
      <div class="form-group" style="margin-bottom:12px">
        <label style="font-size:13px;color:var(--color-text-secondary)">Tipo *</label>
        <select id="fam-ajuste-tipo" class="select-full">
          <option value="ajuste_positivo">Ajuste positivo (+ stock)</option>
          <option value="ajuste_negativo">Ajuste negativo (− stock)</option>
          <option value="consumo_interno">Consumo interno (− stock)</option>
          <option value="rotura">Rotura / merma (− stock)</option>
        </select>
      </div>
      <div class="form-group" style="margin-bottom:12px">
        <label style="font-size:13px;color:var(--color-text-secondary)">Cantidad *</label>
        <input type="number" id="fam-ajuste-cantidad" class="input-full" min="0.01" step="0.01" placeholder="0">
      </div>
      <div class="form-group" style="margin-bottom:20px">
        <label style="font-size:13px;color:var(--color-text-secondary)">Motivo *</label>
        <input type="text" id="fam-ajuste-motivo" class="input-full" placeholder="Ej: inventario mensual">
      </div>
      <div style="display:flex;gap:8px">
        <button id="fam-btn-confirm" class="btn btn-primary btn-sm">Guardar</button>
        <button id="fam-btn-cancel" class="btn btn-outline btn-sm">Cancelar</button>
      </div>
    `, () => {
      const tipo     = (ge('fam-ajuste-tipo')     || {}).value || 'ajuste_positivo';
      const cantidad = parseFloat((ge('fam-ajuste-cantidad') || {}).value) || 0;
      const motivo   = ((ge('fam-ajuste-motivo')  || {}).value || '').trim();
      if (cantidad <= 0) { alert('La cantidad debe ser mayor a 0'); return; }
      if (!motivo)       { alert('El motivo es obligatorio'); return; }

      const now = window.SGA_Utils.formatISODate(new Date());
      const id  = window.SGA_Utils.generateUUID();
      window.SGA_DB.run(`
        INSERT INTO stock_ajustes
          (id,producto_id,sucursal_id,tipo,cantidad,motivo,usuario_id,fecha,sync_status,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?)
      `, [id, state.productoId, sucId, tipo, cantidad, motivo, currentUser?.id || null, now, now]);

      const delta = tipo === 'ajuste_positivo' ? cantidad : -cantidad;
      window.SGA_DB.moverStock({
        productoId: state.productoId, sucursalId: sucId, delta,
        tipo, refTipo: 'stock_ajustes', refId: id, motivo,
        usuarioId: currentUser?.id || null, fecha: now,
        crearSiNoExiste: delta > 0, // como antes: un ajuste negativo sin fila no crea stock
      });
      closeFamiliaModal();
      showToast('Movimiento registrado');
      renderTransacciones();
    });
  };

  const renderPromociones = () => {
    const list = ge('ed-promociones-list');
    if (!list) return;

    const promos = window.SGA_DB.query(`
      SELECT pr.id, pr.nombre, pr.tipo, pr.activa, pi.cantidad_requerida
      FROM promocion_items pi
      JOIN promociones pr ON pr.id = pi.promocion_id
      WHERE pi.producto_id = ?
      ORDER BY pr.activa DESC, pr.nombre ASC
    `, [state.productoId]);

    list.innerHTML = promos.length
      ? promos.map(pr => `
          <div class="ed-sust-row" style="justify-content:space-between">
            <div style="display:flex;align-items:center;gap:8px">
              <span>${escapeHtml(pr.nombre)}</span>
              ${pr.cantidad_requerida > 1 ? `<span class="ed-text-muted" style="font-size:11px">×${pr.cantidad_requerida}</span>` : ''}
              <span class="badge ${pr.activa ? 'badge-success' : 'badge-secondary'}">${pr.activa ? 'Activa' : 'Inactiva'}</span>
            </div>
            <button class="btn btn-sm btn-danger" data-promo-id="${escapeHtml(pr.id)}" data-action="quitar-promo">Quitar</button>
          </div>`).join('')
      : '<p class="ed-text-muted">Este producto no pertenece a ninguna promoción.</p>';

    // Delegated click for "Quitar"
    list.onclick = (e) => {
      const btn = e.target.closest('[data-action="quitar-promo"]');
      if (!btn) return;
      const promoId = btn.dataset.promoId;
      if (!confirm('¿Quitar este producto de la promoción?')) return;
      window.SGA_DB.run(
        'DELETE FROM promocion_items WHERE promocion_id = ? AND producto_id = ?',
        [promoId, state.productoId]
      );
      renderPromociones();
      showToast('Producto quitado de la promoción');
    };
  };

  const openAgregarPromoPanel = () => {
    const panel = ge('ed-promo-add-panel');
    const sel   = ge('ed-promo-select');
    if (!panel || !sel) return;

    // Load promotions not yet containing this product
    const disponibles = window.SGA_DB.query(`
      SELECT id, nombre, activa FROM promociones
      WHERE id NOT IN (
        SELECT promocion_id FROM promocion_items WHERE producto_id = ?
      )
      ORDER BY activa DESC, nombre ASC
    `, [state.productoId]);

    if (!disponibles.length) {
      showToast('No hay promociones disponibles para agregar');
      return;
    }

    sel.innerHTML = disponibles.map(p =>
      `<option value="${escapeHtml(p.id)}">${escapeHtml(p.nombre)}${p.activa ? '' : ' (inactiva)'}</option>`
    ).join('');

    panel.style.display = '';
    ge('ed-btn-agregar-promo').style.display = 'none';
  };

  // ── PEDIDO UNIDAD UI ───────────────────────────────────────────────────────

  const BULK_UNITS_EV  = ['bulto_cerrado', 'pack', 'display', 'bolsa'];
  const BULK_LABEL_EV  = { bulto_cerrado: 'bulto cerrado', pack: 'pack', display: 'display', bolsa: 'bolsa' };
  const BULK_PLURAL_EV = { bulto_cerrado: 'Bultos cerrados', pack: 'Packs', display: 'Displays', bolsa: 'Bolsas' };

  const updatePedidoInfoLine = () => {
    const infoDiv = ge('ed-pedido-info');
    if (!infoDiv) return;
    const unidad = (ge('ed-pedido-unidad') || {}).value || 'unidad';
    const isBulk = BULK_UNITS_EV.includes(unidad);
    const cant   = parseFloat((ge('ed-cant-pedido') || {}).value) || 0;
    const upp    = parseFloat((ge('ed-pedido-unidades-paquete') || {}).value) || 0;
    if (isBulk && upp > 0 && cant > 0) {
      infoDiv.style.display = '';
      infoDiv.textContent = `📦 Pedido sugerido: ${cant} ${BULK_PLURAL_EV[unidad]} = ${cant * upp} unidades`;
    } else {
      infoDiv.style.display = 'none';
      infoDiv.textContent = '';
    }
  };

  const updatePedidoUnidadUI = () => {
    const unidad = (ge('ed-pedido-unidad') || {}).value || 'unidad';
    const isBulk = BULK_UNITS_EV.includes(unidad);
    const wrap   = ge('ed-unidades-paquete-wrap');
    if (wrap) {
      wrap.style.display = isBulk ? '' : 'none';
      const label = wrap.querySelector('label');
      if (label) label.textContent = `¿Cuántas unidades trae cada ${BULK_LABEL_EV[unidad] || 'paquete'}?`;
    }
    updatePedidoInfoLine();
  };

  const updatePresEditorUI = () => {
    const ucEl    = ge('ed-unidad-compra');
    const uxpWrap = ge('ed-uxp-wrap');
    const previewEl = ge('ed-pres-preview');
    if (!ucEl) return;

    const uc  = ucEl.value;
    const upp = parseFloat((ge('ed-unidades-paquete-compra') || {}).value) || 1;

    const showUxp = !['Unidad','Kg','Lt'].includes(uc);
    if (uxpWrap) {
      uxpWrap.style.display = showUxp ? '' : 'none';
      const lbl = uxpWrap.querySelector('label');
      if (lbl) lbl.textContent = `¿Cuántas unidades trae cada ${uc}?`;
    }
    if (previewEl) {
      if (showUxp && upp > 1) {
        previewEl.textContent = `1 ${uc} = ${upp} unidades`;
        previewEl.style.display = '';
      } else {
        previewEl.textContent = '';
        previewEl.style.display = 'none';
      }
    }

    // Costo por unidad de compra: show only when unidad_compra has quantity (not Unidad/Kg/Lt)
    const costoPaqWrap = ge('ed-costo-paquete-wrap');
    const hintEl = ge('ed-costo-paquete-hint');
    if (costoPaqWrap) {
      const showCostoPaq = showUxp;
      costoPaqWrap.style.display = showCostoPaq ? '' : 'none';
      if (hintEl) hintEl.textContent = showCostoPaq ? `1 ${uc} = ${upp} unidades de venta` : '';
    }
  };

  const syncCostoPaquete = (source) => {
    const upp = parseFloat((ge('ed-unidades-paquete-compra') || {}).value) || 1;
    if (source === 'costo') {
      const costo = parseFloat((ge('ed-costo') || {}).value) || 0;
      const el = ge('ed-costo-paquete');
      if (el) el.value = (costo * upp).toFixed(2);
    } else {
      const costoPaq = parseFloat((ge('ed-costo-paquete') || {}).value) || 0;
      const el = ge('ed-costo');
      if (el && upp > 0) el.value = (costoPaq / upp).toFixed(2);
    }
    recalcMargen();
  };

  // ── EVENTS ─────────────────────────────────────────────────────────────────

  const attachEvents = () => {
    // Sidebar nav
    document.querySelectorAll('.editor-nav-link').forEach(a => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        switchSection(a.dataset.section);
      });
    });

    // Save / Cancel
    ge('ed-btn-save') && ge('ed-btn-save').addEventListener('click', saveAll);
    ge('ed-btn-cancel') && ge('ed-btn-cancel').addEventListener('click', handleCancel);

    // Group referencia link
    const refLink = document.querySelector('.ed-link-referencia');
    if (refLink) {
      refLink.addEventListener('click', (e) => {
        e.preventDefault();
        const refId = refLink.dataset.id;
        if (refId) window.location.hash = `#editor-producto/${refId}`;
      });
    }

    // Dirty tracking
    ['ed-nombre', 'ed-descripcion', 'ed-precio-venta', 'ed-stock-alerta', 'ed-cant-pedido', 'ed-pedido-unidades-paquete'].forEach(id => {
      const el = ge(id);
      if (el) el.addEventListener('input', markDirty);
    });
    ['ed-categoria', 'ed-unidad', 'ed-proveedor-principal', 'ed-proveedor-alternativo', 'ed-iva'].forEach(id => {
      const el = ge(id);
      if (el) el.addEventListener('change', markDirty);
    });

    // Pedido sugerido: Enter to save, live info line
    const cantPedidoEl = ge('ed-cant-pedido');
    if (cantPedidoEl) {
      cantPedidoEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveAll(); } });
      cantPedidoEl.addEventListener('input', updatePedidoInfoLine);
    }
    ge('ed-pedido-unidad') && ge('ed-pedido-unidad').addEventListener('change', () => { markDirty(); updatePedidoUnidadUI(); });
    ge('ed-pedido-unidades-paquete') && ge('ed-pedido-unidades-paquete').addEventListener('input', updatePedidoInfoLine);

    // Presentación comercial
    ge('ed-unidad-compra') && ge('ed-unidad-compra').addEventListener('change', () => { markDirty(); updatePresEditorUI(); });
    ge('ed-unidades-paquete-compra') && ge('ed-unidades-paquete-compra').addEventListener('input', () => { markDirty(); updatePresEditorUI(); syncCostoPaquete('costo'); });
    ge('ed-unidad-venta') && ge('ed-unidad-venta').addEventListener('change', markDirty);

    // Toggle label
    const activoChk = ge('ed-activo');
    if (activoChk) {
      activoChk.addEventListener('change', () => {
        const label = ge('ed-activo-label');
        if (label) label.textContent = activoChk.checked ? 'Activo' : 'Inactivo';
        markDirty();
      });
    }

    // Oferta toggle
    const ofertaChk = ge('ed-es-oferta');
    if (ofertaChk) {
      ofertaChk.addEventListener('change', () => {
        const label = ge('ed-es-oferta-label');
        const wrap  = ge('ed-oferta-fechas-wrap');
        if (label) label.textContent = ofertaChk.checked ? 'Sí' : 'No';
        if (wrap)  wrap.style.display = ofertaChk.checked ? '' : 'none';
        markDirty();
      });
    }

    // Barcodes
    ge('ed-btn-add-barcode') && ge('ed-btn-add-barcode').addEventListener('click', addBarcode);
    const bcInput = ge('ed-barcode-input');
    if (bcInput) {
      bcInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBarcode(); } });
    }

    // Precio calculator
    ge('ed-costo') && ge('ed-costo').addEventListener('input', () => { syncCostoPaquete('costo'); markDirty(); });
    ge('ed-costo-paquete') && ge('ed-costo-paquete').addEventListener('input', () => { syncCostoPaquete('paquete'); markDirty(); });
    ge('ed-precio-venta') && ge('ed-precio-venta').addEventListener('input', recalcMargen);
    ge('ed-margen') && ge('ed-margen').addEventListener('input', recalcFromMargen);
    ge('ed-markup') && ge('ed-markup').addEventListener('input', recalcFromMarkup);

    // Markup predeterminado: tildar/destildar no cambia el valor del campo
    // Markup -- solo decide si ese % se guarda como markup_fijo al guardar
    // el producto (ver saveAll()) o si fue "solo por esta vez".
    const markupFijoChk = ge('ed-markup-fijo-check');
    if (markupFijoChk) {
      markupFijoChk.addEventListener('change', () => {
        const label = ge('ed-markup-fijo-check-label');
        if (label) label.textContent = markupFijoChk.checked ? 'Sí' : 'No';
        markDirty();
      });
    }

    // Familia: es-madre toggle
    const esMadreToggle = ge('ed-es-madre');
    if (esMadreToggle) {
      esMadreToggle.addEventListener('change', () => {
        const checked = esMadreToggle.checked;
        state.producto.es_madre = checked ? 1 : 0;
        if (checked) {
          // Remove this product as a child of any madre
          if (state.producto.producto_madre_id) {
            window.SGA_DB.run(
              'UPDATE productos SET producto_madre_id = NULL, sync_status = \'pending\' WHERE id = ?',
              [state.productoId]
            );
            state.producto.producto_madre_id = null;
          }
          window.SGA_DB.run(
            'UPDATE productos SET es_madre = 1, sync_status = \'pending\' WHERE id = ?',
            [state.productoId]
          );
        } else {
          window.SGA_DB.run(
            'UPDATE productos SET es_madre = 0, sync_status = \'pending\' WHERE id = ?',
            [state.productoId]
          );
        }
        renderFamilia();
      });
    }

    // Familia: agregar hijo button
    ge('ed-btn-agregar-hijo') && ge('ed-btn-agregar-hijo').addEventListener('click', () => {
      openAgregarHijoModal();
    });

    // Promociones section
    ge('ed-btn-agregar-promo') && ge('ed-btn-agregar-promo').addEventListener('click', openAgregarPromoPanel);
    ge('ed-btn-promo-cancelar') && ge('ed-btn-promo-cancelar').addEventListener('click', () => {
      const panel = ge('ed-promo-add-panel');
      if (panel) panel.style.display = 'none';
      const btn = ge('ed-btn-agregar-promo');
      if (btn) btn.style.display = '';
    });
    ge('ed-btn-promo-confirmar') && ge('ed-btn-promo-confirmar').addEventListener('click', () => {
      const promoId = ge('ed-promo-select')?.value;
      const qty     = parseInt(ge('ed-promo-qty')?.value || '1', 10) || 1;
      if (!promoId) return;
      window.SGA_DB.run(
        'INSERT OR REPLACE INTO promocion_items (promocion_id, producto_id, cantidad_requerida) VALUES (?,?,?)',
        [promoId, state.productoId, qty]
      );
      const panel = ge('ed-promo-add-panel');
      if (panel) panel.style.display = 'none';
      const btn = ge('ed-btn-agregar-promo');
      if (btn) btn.style.display = '';
      renderPromociones();
      showToast('Producto agregado a la promoción');
    });

    // Sustitutos section: events are wired inside renderSustitutos() on each render

    // Transacciones ledger
    ge('ed-btn-tx-filtrar') && ge('ed-btn-tx-filtrar').addEventListener('click', loadLedger);
    ge('ed-hp-filtro') && ge('ed-hp-filtro').addEventListener('change', renderHistorialPrecios);
    ge('ed-btn-registrar-movimiento') && ge('ed-btn-registrar-movimiento').addEventListener('click', openRegistrarMovimientoModal);

    // Vencimientos toggle
    ge('ed-tiene-vencimiento') && ge('ed-tiene-vencimiento').addEventListener('change', () => {
      const panel = ge('ed-vencimientos-panel');
      if (panel) panel.style.display = ge('ed-tiene-vencimiento').checked ? '' : 'none';
    });

    // Imagen
    ge('ed-btn-imagen-upload') && ge('ed-btn-imagen-upload').addEventListener('click', () => {
      const f = ge('ed-imagen-file');
      if (f) f.click();
    });
    ge('ed-imagen-file') && ge('ed-imagen-file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        state.imagenBase64 = ev.target.result;
        state.imagenDeleted = false;
        const preview = ge('ed-imagen-preview');
        if (preview) preview.innerHTML = `<img src="${state.imagenBase64}" alt="Imagen" style="width:100%;height:100%;object-fit:cover">`;
        const delBtn = ge('ed-btn-imagen-delete');
        if (delBtn) delBtn.style.display = '';
        markDirty();
      };
      reader.readAsDataURL(file);
    });
    ge('ed-btn-imagen-delete') && ge('ed-btn-imagen-delete').addEventListener('click', () => {
      state.imagenBase64 = null;
      state.imagenDeleted = true;
      const preview = ge('ed-imagen-preview');
      if (preview) preview.innerHTML = '<span class="ed-text-muted">Sin imagen</span>';
      const delBtn = ge('ed-btn-imagen-delete');
      if (delBtn) delBtn.style.display = 'none';
      markDirty();
    });
  };

  // ── BARCODE HELPERS ────────────────────────────────────────────────────────

  const addBarcode = () => {
    const input  = ge('ed-barcode-input');
    const codigo = input && input.value.trim();
    if (!codigo) return;

    if (state.barcodes.some(b => b.codigo === codigo)) {
      alert('Este código ya está asignado a este producto');
      return;
    }

    const existing = window.SGA_DB.query(
      'SELECT producto_id FROM codigos_barras WHERE codigo = ?', [codigo]
    );
    if (existing.length && existing[0].producto_id !== state.productoId) {
      alert('Este código ya está asignado a otro producto');
      return;
    }

    // es_principal solo si de verdad no hay otro ya marcado. state.barcodes
    // se carga al abrir el editor y puede haber quedado desactualizado (ej.
    // llegó un código nuevo por sync mientras el editor estaba abierto) —
    // por eso se reconfirma contra la base antes de marcar este como
    // principal, no alcanza con mirar el array local. Sin esto, un producto
    // podía terminar con dos códigos "principales" a la vez, y el JOIN que
    // los busca (Órdenes de Compra y otros módulos) duplicaba la fila entera.
    let esPrincipal = state.barcodes.length === 0 ? 1 : 0;
    if (esPrincipal && state.productoId) {
      const yaTienePrincipal = window.SGA_DB.query(
        'SELECT 1 FROM codigos_barras WHERE producto_id = ? AND es_principal = 1 LIMIT 1',
        [state.productoId]
      ).length > 0;
      if (yaTienePrincipal) esPrincipal = 0;
    }

    state.barcodes.push({
      id: 'new-' + Date.now(),
      codigo,
      es_principal: esPrincipal,
      isNew: true,
    });
    if (input) input.value = '';
    markDirty();
    renderBarcodes();
  };

  // ── PRICE CALCULATOR ───────────────────────────────────────────────────────

  // Markup acá es SIEMPRE porcentaje (30 = 30%, precio = costo*1.30) -- misma
  // convención que productos.markup_fijo (compras_v2.js aplicarMarkupFijo()),
  // antes este campo usaba un multiplicador (1,30) y confundía con el valor
  // persistido (pedido del usuario, 1/10/2026: unificar los dos conceptos).
  const recalcMargen = () => {
    const costo  = parseFloat((ge('ed-costo') || {}).value) || 0;
    const precio = parseFloat((ge('ed-precio-venta') || {}).value) || 0;
    const margen = precio > 0 ? ((precio - costo) / precio * 100).toFixed(2) : '0.00';
    const markup = costo  > 0 ? (((precio / costo) - 1) * 100).toFixed(2) : '0.00';
    const elMargen = ge('ed-margen');
    if (elMargen) elMargen.value = margen;
    const elMarkup = ge('ed-markup');
    if (elMarkup) elMarkup.value = markup;
  };

  const recalcFromMargen = () => {
    const costo  = parseFloat((ge('ed-costo') || {}).value) || 0;
    const margen = parseFloat((ge('ed-margen') || {}).value);
    if (isNaN(margen) || margen >= 100 || margen < 0) return;
    const nuevoPrecio = costo > 0 ? costo / (1 - margen / 100) : 0;
    const elPrecio = ge('ed-precio-venta');
    const elMarkup = ge('ed-markup');
    if (elPrecio) elPrecio.value = nuevoPrecio.toFixed(2);
    if (elMarkup) elMarkup.value = costo > 0 ? (((nuevoPrecio / costo) - 1) * 100).toFixed(2) : '0.00';
    markDirty();
  };

  const recalcFromMarkup = () => {
    const costo  = parseFloat((ge('ed-costo') || {}).value) || 0;
    const markup = parseFloat((ge('ed-markup') || {}).value);
    if (isNaN(markup) || markup < -100) return;
    const nuevoPrecio = costo * (1 + markup / 100);
    const elPrecio = ge('ed-precio-venta');
    const elMargen = ge('ed-margen');
    if (elPrecio) elPrecio.value = nuevoPrecio.toFixed(2);
    if (elMargen) elMargen.value = nuevoPrecio > 0 ? ((nuevoPrecio - costo) / nuevoPrecio * 100).toFixed(2) : '0.00';
    markDirty();
  };

  // ── SAVE ALL ───────────────────────────────────────────────────────────────

  // Desactivar un producto que es la referencia de un grupo deja al grupo sin pedirse: antes de
  // guardar se avisa y se ofrece migrar la referencia a otro miembro.
  const saveAll = async () => {
    const estabaActivo = state.producto && (state.producto.activo === 1 || state.producto.activo === '1');
    if (!state.isNew && estabaActivo && ge('ed-activo') && !ge('ed-activo').checked) {
      const seguir = await GruposSustitutos.confirmarDesactivacion(state.producto.id, state.producto.nombre);
      if (!seguir) return;
    }
    saveAllCore();
  };

  const saveAllCore = () => {
    const nombre = (ge('ed-nombre') || {}).value && ge('ed-nombre').value.trim();
    if (!nombre) { alert('El nombre es obligatorio'); return; }

    const now = window.SGA_Utils.formatISODate(new Date());
    const imagen = state.imagenDeleted ? null
      : (state.imagenBase64 || state.producto.imagen || null);

    const stockAlerta        = parseFloat((ge('ed-stock-alerta')             || {}).value) || 0;
    const cantPedido         = parseFloat((ge('ed-cant-pedido')              || {}).value) || 0;
    const uppRaw             = (ge('ed-pedido-unidades-paquete') || {}).value;
    const unidadesPorPaquete = uppRaw !== '' ? (parseFloat(uppRaw) || null) : null;

    const uppCompraRaw = (ge('ed-unidades-paquete-compra') || {}).value;
    const newPrecioVenta = parseFloat((ge('ed-precio-venta') || {}).value) || 0;
    const precioChanged = newPrecioVenta !== (state.producto.precio_venta || 0);
    // Para el wizard de familia: state.producto todavia tiene los valores
    // previos en este punto, asi que la comparacion es contra lo que habia.
    const newCosto = parseFloat((ge('ed-costo') || {}).value) || 0;
    const costoChanged = newCosto !== (state.producto.costo || 0);

    // Markup predeterminado: el checkbox decide si el % que quedó en el
    // campo Markup (de arriba, unificado con la calculadora) se persiste
    // como markup_fijo o si fue "solo por esta vez" (pedido del usuario,
    // 1/10/2026 -- antes eran dos campos separados y con unidades distintas).
    const usarMarkupFijo = (ge('ed-markup-fijo-check') || {}).checked;
    const markupPctRaw = (ge('ed-markup') || {}).value;
    const markupPct = markupPctRaw !== '' && markupPctRaw != null ? parseFloat(markupPctRaw) : NaN;
    const markupFijo = usarMarkupFijo && !isNaN(markupPct) ? markupPct : null;

    // fieldValues: 29 items, nombre → markup_fijo (shared between INSERT and UPDATE)
    const fieldValues = [
      nombre,
      (ge('ed-descripcion') || {}).value || '',
      (ge('ed-categoria') || {}).value || null,
      (ge('ed-proveedor-principal') || {}).value || null,
      (ge('ed-proveedor-alternativo') || {}).value || null,
      (ge('ed-unidad') || {}).value || 'unidad',
      parseFloat((ge('ed-costo') || {}).value) || 0,
      parseFloat((ge('ed-costo-paquete') || {}).value) || 0,
      newPrecioVenta,
      stockAlerta,
      stockAlerta,
      cantPedido,
      (ge('ed-pedido-unidad') || {}).value || 'unidad',
      unidadesPorPaquete,
      (ge('ed-activo') || {}).checked ? 1 : 0,
      state.producto.es_madre ? 1 : 0,
      state.producto.es_madre ? null : (state.producto.producto_madre_id || null),
      (ge('ed-precio-independiente') || {}).checked ? 1 : 0,
      (ge('ed-unidad-compra') || {}).value || 'Unidad',
      uppCompraRaw !== '' ? (parseFloat(uppCompraRaw) || 1) : 1,
      (ge('ed-unidad-venta') || {}).value || 'Unidad',
      (ge('ed-unidad-compra') || {}).value || 'Unidad',
      (() => { const uc = (ge('ed-unidad-compra') || {}).value || 'Unidad'; return ['Unidad','Kg','Lt'].includes(uc) ? 1 : (uppCompraRaw !== '' ? (parseFloat(uppCompraRaw) || 1) : 1); })(),
      (ge('ed-es-oferta') || {}).checked ? 1 : 0,
      (ge('ed-oferta-desde') || {}).value || null,
      (ge('ed-oferta-hasta') || {}).value || null,
      imagen,
      (ge('ed-iva') || {}).value || null,
      markupFijo,
    ];

    if (state.isNew) {
      const newId = window.SGA_Utils.generateUUID();
      window.SGA_DB.run(`
        INSERT INTO productos (
          id, nombre, descripcion,
          categoria_id, proveedor_principal_id, proveedor_alternativo_id,
          unidad_medida,
          costo, costo_paquete, precio_venta,
          stock_minimo, stock_alerta, cant_pedido, pedido_unidad, pedido_unidades_por_paquete,
          activo,
          es_madre, producto_madre_id, precio_independiente,
          unidad_compra, unidades_por_paquete_compra, unidad_venta,
          precio_lista_por, precio_lista_divisor,
          es_oferta, oferta_desde, oferta_hasta,
          imagen, iva, markup_fijo,
          fecha_alta, fecha_modificacion, sync_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `, [newId, ...fieldValues, now, now, now]);
      window.SGA_DB.registrarAltaPrecio(newId, 'alta_editor');

      state.barcodes.forEach(bc => {
        window.SGA_DB.run(
          'INSERT OR IGNORE INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, ?)',
          [window.SGA_Utils.generateUUID(), newId, bc.codigo, bc.es_principal]
        );
      });

      showToast('✅ Producto creado');
      sessionStorage.removeItem('editor_returnTo');
      window.location.hash = '#editor-producto/' + newId;
      return;
    }

    window.SGA_DB.conOrigenCambio({ origen: 'editor', detalle: 'Editor de producto' }, () =>
    window.SGA_DB.run(`
      UPDATE productos SET
        nombre = ?, descripcion = ?,
        categoria_id = ?, proveedor_principal_id = ?, proveedor_alternativo_id = ?,
        unidad_medida = ?,
        costo = ?, costo_paquete = ?, precio_venta = ?,
        stock_minimo = ?, stock_alerta = ?, cant_pedido = ?, pedido_unidad = ?, pedido_unidades_por_paquete = ?,
        activo = ?,
        es_madre = ?, producto_madre_id = ?, precio_independiente = ?,
        unidad_compra = ?, unidades_por_paquete_compra = ?, unidad_venta = ?,
        precio_lista_por = ?, precio_lista_divisor = ?,
        es_oferta = ?, oferta_desde = ?, oferta_hasta = ?,
        imagen = ?, iva = ?, markup_fijo = ?,
        ultima_modificacion_precio = CASE WHEN ? THEN ? ELSE ultima_modificacion_precio END,
        fecha_modificacion = ?, sync_status = 'pending', updated_at = ?
      WHERE id = ?
    `, [
      ...fieldValues,
      precioChanged ? 1 : 0, now,
      now, now,
      state.productoId,
    ]));

    // Save barcodes: delete removed
    state.barcodesDeleted.forEach(id => {
      window.SGA_DB.run('DELETE FROM codigos_barras WHERE id = ?', [id]);
    });
    state.barcodesDeleted = [];

    // Insert new barcodes
    state.barcodes.forEach(bc => {
      if (bc.isNew) {
        window.SGA_DB.run(
          'INSERT OR IGNORE INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, ?)',
          [window.SGA_Utils.generateUUID(), state.productoId, bc.codigo, bc.es_principal]
        );
        bc.isNew = false;
      }
    });

    // Update in-memory state
    state.producto = Object.assign({}, state.producto, { nombre, imagen });

    // Update header and sidebar name
    const headerNombre = ge('ed-header-nombre');
    if (headerNombre) headerNombre.textContent = nombre;
    const asideNombre = ge('ed-aside-nombre');
    if (asideNombre) asideNombre.textContent = nombre;

    state.dirty = false;
    showToast('✅ Cambios guardados');

    const volver = () => {
      const returnTo = sessionStorage.getItem('editor_returnTo');
      if (returnTo) {
        sessionStorage.removeItem('editor_returnTo');
        window.location.hash = returnTo;
      }
    };

    // Familia de productos: si cambio el costo o el precio y este producto
    // comparte familia con otros, se ofrece aplicar el cambio al resto. Es el
    // mismo wizard que se abre al confirmar una compra (js/modules/familia.js);
    // hasta ahora ese era el unico camino por el que aparecia, asi que un
    // cambio de precio hecho desde el editor dejaba a los hermanos desfasados.
    if ((costoChanged || precioChanged) && Familia.tieneFamilia(state.productoId)) {
      Familia.showHerenciaModal({
        prodId:      state.productoId,
        prodNombre:  nombre,
        nuevoCosto:  newCosto,
        nuevoPrecio: newPrecioVenta,
        onDone:      volver,
      });
      return;
    }

    volver();
  };

  const handleCancel = () => {
    const confirmMsg = state.isNew
      ? '¿Cancelar la creación del nuevo producto?'
      : '¿Descartar los cambios sin guardar?';
    if ((state.dirty || state.isNew) && !confirm(confirmMsg)) return;
    const returnTo = sessionStorage.getItem('editor_returnTo');
    if (returnTo) {
      sessionStorage.removeItem('editor_returnTo');
      window.location.hash = returnTo;
      return;
    }
    window.location.hash = '#productos';
  };

  // ── HELPERS ────────────────────────────────────────────────────────────────

  const markDirty = () => { state.dirty = true; };

  const showToast = (msg) => {
    const toast = document.createElement('div');
    toast.className = 'ed-toast';
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 3000);
  };

  return { init };
})();

export default EditorProducto;

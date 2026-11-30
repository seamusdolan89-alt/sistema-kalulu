/**
 * etiquetas.js — Price Labels Module
 *
 * Generates and prints A4 price labels: 3 columns × 10 rows = 30 per sheet.
 * Each label: product name + price on the left, EAN barcode (rotated 90°) on the right.
 *
 * Print flow: builds a self-contained HTML page (Blob URL), opens in new tab,
 * JsBarcode renders all SVGs, then window.print() fires automatically.
 *
 * Compras integration: if localStorage has 'etiquetas_pending' (JSON array of
 * { id, nombre, precio_venta, codigo, cantidad }), those items are pre-loaded.
 */
import Buscador from './buscador_productos.js';
// Tamano/modelo de etiqueta configurable por equipo (pantalla Configuracion de impresion).
import Impresion from './impresion.js';

const JSBARCODE_CDN = 'https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js';

const mod = {

  _state: null,

  init() {
    this._state = {
      items: [],       // [{ id, nombre, precio_venta, codigo, cantidad }]
      query: '',
      results: [],
      showDrop: false,
      focusIdx: -1,    // keyboard-focused dropdown row (-1 = none)
      searchTimer: null,
      sugeridas: [],
      sugeridasFocusIdx: -1,
      sugeridasFiltros: { categorias: new Set(), proveedores: new Set() },
      soloConStock: false,
      // Ultima tanda impresa, para poder deshacer (ver _print)
      ultimaImpresion: null,
    };
    this._loadPending();
    this._loadDraft();
    this._loadSugeridas();
    this._render();
    this._bind();
  },

  /**
   * Se llama al navegar a OTRA pantalla (router, ver app.js). Sin esto, salir
   * a atender una venta y volver después perdía toda la selección en curso —
   * pedido explícito del usuario (29/10/2026) tras un caso real.
   */
  destroy() {
    clearTimeout(this._state?.searchTimer);
    this._saveDraft();
  },

  _db() { return window.SGA_DB; },

  // ── Pending items from Compras ─────────────────────────────────────────
  _loadPending() {
    try {
      const raw = localStorage.getItem('etiquetas_pending');
      if (!raw) return;
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length > 0) {
        list.forEach(p => this._addItem(p));
        localStorage.removeItem('etiquetas_pending');
      }
    } catch (_) {}
  },

  // ── Borrador (pausar/retomar) ────────────────────────────────────────────
  // Vive en localStorage de ESTA compu/navegador — alcanza para el caso real
  // (salir a hacer una venta y volver en un rato) y no requiere sync: es un
  // dato 100% descartable una vez impreso. Si dos personas distintas loguean
  // en el mismo navegador, una podría ver el borrador de la otra — aceptado,
  // mismo riesgo bajo que ya tiene 'etiquetas_pending'.
  _saveDraft() {
    try {
      if (this._state.items.length > 0) {
        localStorage.setItem('etiquetas_draft', JSON.stringify(this._state.items));
      } else {
        localStorage.removeItem('etiquetas_draft');
      }
    } catch (_) {}
  },

  _loadDraft() {
    try {
      const raw = localStorage.getItem('etiquetas_draft');
      if (!raw) return;
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length > 0) {
        list.forEach(it => {
          if (!it || !it.id) return;
          const existing = this._state.items.find(i => i.id === it.id);
          if (existing) {
            existing.cantidad = Math.min(999, existing.cantidad + (it.cantidad || 1));
          } else {
            this._state.items.push({
              id: it.id, nombre: it.nombre, precio_venta: it.precio_venta,
              codigo: it.codigo || null, cantidad: it.cantidad || 1,
            });
          }
        });
        window.SGA_Utils?.showNotification?.(
          `Se recuperó tu selección anterior (${list.length} producto${list.length !== 1 ? 's' : ''})`,
          'info'
        );
      }
      localStorage.removeItem('etiquetas_draft');
    } catch (_) {}
  },

  /**
   * ¿Este producto tiene la reposición pausada hoy?
   *
   * pausaVigente vive en db.js, que se cachea con ?v=N a mano: si el navegador
   * quedó con una versión anterior no existe, y conviene mostrar de más antes
   * que romper la pantalla.
   */
  _pausado(r) {
    if (typeof window.SGA_DB?.pausaVigente !== 'function') return false;
    return window.SGA_DB.pausaVigente(r);
  },

  /**
   * Un pausado sin stock no vuelve a la góndola: no hay etiqueta que imprimir.
   *
   * El pausado CON stock se queda a propósito. Pausar no es dejar de vender —
   * se sigue vendiendo lo que hay— y si le cambiaron el precio, la góndola
   * tiene que decir el precio nuevo o se cobra distinto de lo que dice el
   * cartel. Ese aparece marcado, para que decidas vos.
   */
  _fueraPorPausa(r) {
    return this._pausado(r) && (parseFloat(r.stock_actual) || 0) <= 0;
  },

  // ── Formatting ─────────────────────────────────────────────────────────
  _fmt(price) {
    return '$ ' + Number(price).toLocaleString('es-AR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  },

  /**
   * Aviso de la ultima tanda impresa, con la opcion de recuperarla.
   *
   * El carrito se vacia al imprimir para no reimprimir sin querer, pero la
   * impresion puede fallar despues (popup bloqueado, impresora sin papel) y en
   * ese momento la seleccion ya no esta. Este aviso es la red.
   */
  _buildAvisoImpresion() {
    const u = this._state.ultimaImpresion;
    if (!u) return '';
    const n = u.etiquetas;
    return `
      <div id="etiq-aviso-impresion" style="display:flex;align-items:center;gap:12px;
        flex-wrap:wrap;background:#f1f8e9;border:1px solid #dcedc8;border-radius:8px;
        padding:10px 14px;margin-bottom:12px;font-size:0.86rem;color:#33691e">
        <span>Se ${n === 1 ? 'imprimió' : 'imprimieron'} <strong>${n}</strong>
          ${n === 1 ? 'etiqueta' : 'etiquetas'} y se vació la lista.</span>
        <button id="etiq-btn-deshacer" style="background:#fff;border:1px solid #aed581;
          color:#33691e;border-radius:6px;padding:5px 12px;font-size:0.82rem;
          cursor:pointer;font-weight:600">¿Salió mal? Volver a cargarlas</button>
        <button id="etiq-btn-aviso-cerrar" aria-label="Cerrar aviso" title="Cerrar"
          style="margin-left:auto;background:none;border:none;color:#7cb342;
          font-size:1.1rem;cursor:pointer;line-height:1">&times;</button>
      </div>`;
  },

  /** Devuelve la ultima tanda al carrito y deshace sus marcas de impresion. */
  _deshacerImpresion() {
    const u = this._state.ultimaImpresion;
    if (!u) return;
    this.restaurarMarcas(u.marcasPrevias);
    this._state.items = u.items.map(i => ({ ...i }));
    this._state.ultimaImpresion = null;
    this._loadSugeridas();
    this._render();
    this._bind();
  },

  // ── Render ─────────────────────────────────────────────────────────────
  _render() {
    const el = document.getElementById('app-content');
    if (!el) return;

    const { items, query, results, showDrop } = this._state;
    const totalEtiq = items.reduce((s, i) => s + i.cantidad, 0);

    el.innerHTML = `
      <div class="etiq-root">
        ${this._buildAvisoImpresion()}
        <div class="etiq-header">
          <h2>🏷️ Etiquetas de Precio</h2>
          <div class="etiq-header-actions">
            ${items.length > 0 ? `<button class="btn-clear" id="etiq-btn-limpiar">Limpiar todo</button>` : ''}
            <button class="btn-print" id="etiq-btn-imprimir" ${totalEtiq === 0 ? 'disabled' : ''}>
              🖨️ Imprimir${totalEtiq > 0 ? ` (${totalEtiq})` : ''}
            </button>
          </div>
        </div>

        <div class="etiq-body">
          <!-- Search column -->
          <div class="etiq-col-search">
            <div class="etiq-section-title">Agregar productos</div>
            <div class="etiq-search-wrap">
              <input type="text" id="etiq-busqueda"
                     value="${this._esc(query)}"
                     placeholder="Nombre o código de barras..."
                     autocomplete="off">
              ${showDrop ? this._buildDropdown(results, query) : ''}
            </div>
            <div style="font-size:0.78rem;color:#aaa;margin-top:2px;">
              Buscar por nombre o escanear/ingresar código de barras
            </div>
          </div>

          <!-- List column -->
          <div class="etiq-col-list">
            <div class="etiq-section-title">
              Seleccionados
              ${items.length > 0 ? `<span class="etiq-total-badge">${items.length} prod · ${totalEtiq} etiq</span>` : ''}
            </div>
            ${items.length === 0
              ? `<div class="etiq-empty">Ningún producto seleccionado.<br>Usá el buscador para agregar.</div>`
              : `<div class="etiq-list">${items.map((it, idx) => this._buildItem(it, idx)).join('')}</div>`
            }
          </div>
        </div>

        <!-- Sugeridas -->
        <div class="etiq-sugeridas">
          <div class="etiq-section-title">
            Etiquetas sugeridas
            ${this._state.sugeridas.length > 0 ? `<span class="etiq-total-badge etiq-sug-badge">${this._state.sugeridas.length}</span>` : ''}
          </div>
          <div class="etiq-sugeridas-body">${this._buildSugeridas()}</div>
        </div>
      </div>
    `;
  },

  _buildDropdown(results, query, focusIdx = -1) {
    if (results.length === 0) {
      return query.length > 1
        ? `<div class="etiq-dropdown"><div class="etiq-no-results">Sin resultados para "${this._esc(query)}"</div></div>`
        : '';
    }
    const rows = results.map((r, i) => `
      <div class="etiq-drop-item${i === focusIdx ? ' etiq-drop-item--focused' : ''}" data-id="${r.id}">
        <div style="flex:1;min-width:0;">
          <div class="etiq-drop-nombre">${this._esc(r.nombre)}</div>
          ${r.codigo ? `<div class="etiq-drop-cod">${r.codigo}</div>` : ''}
        </div>
        <div class="etiq-drop-precio">${this._fmt(r.precio_venta)}</div>
      </div>
    `).join('');
    return `<div class="etiq-dropdown">${rows}</div>`;
  },

  _buildItem(it, idx) {
    return `
      <div class="etiq-item" data-idx="${idx}">
        <div style="flex:1;min-width:0;">
          <div class="etiq-item-nombre">${this._esc(it.nombre)}</div>
          ${it.codigo ? `<div class="etiq-item-cod">${it.codigo}</div>` : ''}
        </div>
        <div class="etiq-item-precio">${this._fmt(it.precio_venta)}</div>
        <div class="etiq-item-qty">
          <button class="etiq-qty-dec" data-idx="${idx}">−</button>
          <input type="number" class="etiq-qty-input" data-idx="${idx}"
                 value="${it.cantidad}" min="1" max="999">
          <button class="etiq-qty-inc" data-idx="${idx}">+</button>
        </div>
        <button class="etiq-item-remove" data-idx="${idx}" aria-label="Quitar" title="Quitar">✕</button>
      </div>
    `;
  },

  _esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  },

  // ── Event binding ──────────────────────────────────────────────────────
  _bind() {
    const el = document.getElementById('app-content');

    // Search input
    const inp = document.getElementById('etiq-busqueda');
    if (inp) {
      inp.addEventListener('input', e => this._onSearch(e.target.value));
      inp.addEventListener('keydown', e => {
        const { showDrop, results } = this._state;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (showDrop && results.length) this._moveFocus(e.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (this._state.focusIdx >= 0) {
            this._selectFocused();
            return;
          }
          // Sin nada resaltado con flechas — el caso normal al escanear un
          // código (el lector manda Enter apenas termina de tipear, antes de
          // que el usuario llegue a usar las flechas). Probar código exacto
          // por el motor único antes de no hacer nada.
          const q = this._state.query.trim();
          if (!q) return;
          const sucursalId = window.SGA_Auth?.getCurrentUser()?.sucursal_id || '1';
          const byBarcode = Buscador.porCodigo(q, { sucursalId });
          if (byBarcode) { this._addItem(byBarcode); return; }
          if (this._state.results.length === 1) this._addItem(this._state.results[0]);
          return;
        }
        if (e.key === 'Escape') {
          clearTimeout(this._state.searchTimer);
          this._state.showDrop = false;
          this._state.focusIdx = -1;
          this._render();
          this._bind();
        }
      });
      // Solo foco el buscador si el usuario no está navegando sugeridas
      if (this._state.sugeridasFocusIdx < 0) inp.focus();
      inp.addEventListener('focus', () => { this._state.sugeridasFocusIdx = -1; });
    }

    // Click outside to close dropdown
    document.addEventListener('click', this._outsideClick.bind(this), { once: true });

    // Dropdown item click (delegated)
    el.addEventListener('click', e => {
      const dropItem = e.target.closest('.etiq-drop-item');
      if (dropItem) {
        const id = dropItem.dataset.id;
        const prod = this._state.results.find(r => r.id === id);
        if (prod) { this._addItem(prod); }
        return;
      }

      // Qty controls
      const dec = e.target.closest('.etiq-qty-dec');
      if (dec) { this._adjustQty(+dec.dataset.idx, -1); return; }
      const inc = e.target.closest('.etiq-qty-inc');
      if (inc) { this._adjustQty(+inc.dataset.idx, +1); return; }

      // Remove
      const rem = e.target.closest('.etiq-item-remove');
      if (rem) { this._removeItem(+rem.dataset.idx); return; }

      // Buttons
      if (e.target.id === 'etiq-btn-imprimir') { this._print(); return; }
      if (e.target.id === 'etiq-btn-deshacer') { this._deshacerImpresion(); return; }
      if (e.target.id === 'etiq-btn-aviso-cerrar') {
        this._state.ultimaImpresion = null;
        this._render(); this._bind(); return;
      }
      if (e.target.id === 'etiq-btn-limpiar' || e.target.id === 'etiq-sug-limpiar') {
        if (!document.contains(e.target)) return;
        this._state.items = [];
        this._state.sugeridasFocusIdx = -1;
        this._state.ultimaImpresion = null;
        this._render(); this._bind(); return;
      }

      // Toggle "solo con stock"
      const chkStock = e.target.closest('#etiq-sug-chk-stock');
      if (chkStock) {
        this._state.soloConStock = chkStock.checked;
        this._renderSugeridas();
        return;
      }

      // Slicers: limpiar filtro
      const clearBtn = e.target.closest('.etiq-slicer-clear');
      if (clearBtn) {
        if (!document.contains(clearBtn)) return;
        const key = clearBtn.dataset.clear;
        if (key === 'cat') this._state.sugeridasFiltros.categorias = new Set();
        else this._state.sugeridasFiltros.proveedores = new Set();
        this._renderSugeridas();
        return;
      }
      // Slicers: click exclusivo / Ctrl+click multi-select
      const slicerItem = e.target.closest('.etiq-slicer-item');
      if (slicerItem) {
        if (!document.contains(slicerItem)) return;
        const key = slicerItem.dataset.filter;
        const val = slicerItem.dataset.val;
        const set = key === 'cat' ? this._state.sugeridasFiltros.categorias : this._state.sugeridasFiltros.proveedores;
        if (e.ctrlKey || e.metaKey) {
          if (set.has(val)) set.delete(val); else set.add(val);
        } else {
          if (set.size === 1 && set.has(val)) set.clear();
          else { set.clear(); set.add(val); }
        }
        this._renderSugeridas();
        return;
      }
    });

    // Qty input + sugeridas checkboxes (delegated)
    el.addEventListener('change', e => {
      const qInp = e.target.closest('.etiq-qty-input');
      if (qInp) {
        const idx = +qInp.dataset.idx;
        const val = Math.max(1, Math.min(999, parseInt(qInp.value) || 1));
        this._state.items[idx].cantidad = val;
        this._render(); this._bind();
        return;
      }
      // Sugeridas: select-all → agrega/remueve todos los visibles de items
      if (e.target.id === 'etiq-sug-chk-all') {
        const visible = this._getFilteredSugeridas();
        if (e.target.checked) {
          visible.forEach(r => {
            if (!this._state.items.find(i => i.id === r.id))
              this._state.items.push({ id: r.id, nombre: r.nombre, precio_venta: r.precio_venta, codigo: r.codigo || null, cantidad: 1 });
          });
        } else {
          const visIds = new Set(visible.map(r => r.id));
          this._state.items = this._state.items.filter(i => !visIds.has(i.id));
        }
        this._state.sugeridasFocusIdx = -1;
        this._render(); this._bind();
        return;
      }
      // Sugeridas: checkbox individual → auto-agrega o remueve de items
      const sugChk = e.target.closest('.etiq-sug-chk');
      if (sugChk) {
        if (!document.contains(sugChk)) return; // listener huérfano de render anterior
        const id = sugChk.dataset.id;
        const row = sugChk.closest('.etiq-sug-row');
        if (sugChk.checked) {
          const prod = this._state.sugeridas.find(r => r.id === id);
          if (prod && !this._state.items.find(i => i.id === id))
            this._state.items.push({ id: prod.id, nombre: prod.nombre, precio_venta: prod.precio_venta, codigo: prod.codigo || null, cantidad: 1 });
        } else {
          this._state.items = this._state.items.filter(i => i.id !== id);
        }
        // Preservar foco en la misma fila
        const rows = [...document.querySelectorAll('.etiq-sug-row')];
        this._state.sugeridasFocusIdx = rows.indexOf(row);
        this._render(); this._bind();
      }
    });

    // Sugeridas: navegación por teclado (Arrow + Espacio)
    el.addEventListener('keydown', e => {
      const row = e.target.closest('.etiq-sug-row');
      if (!row || !document.contains(row)) return;
      const rows = [...document.querySelectorAll('.etiq-sug-row')];
      const idx = rows.indexOf(row);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = Math.min(idx + 1, rows.length - 1);
        this._state.sugeridasFocusIdx = next;
        rows[next].focus();
        rows[next].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = Math.max(idx - 1, 0);
        this._state.sugeridasFocusIdx = prev;
        rows[prev].focus();
        rows[prev].scrollIntoView({ block: 'nearest' });
      } else if (e.key === ' ') {
        e.preventDefault();
        const chk = row.querySelector('.etiq-sug-chk');
        if (chk) { chk.checked = !chk.checked; chk.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    });

    // Trackear qué fila de sugeridas tiene foco
    el.addEventListener('focusin', e => {
      const row = e.target.closest('.etiq-sug-row');
      if (row) {
        const rows = [...document.querySelectorAll('.etiq-sug-row')];
        this._state.sugeridasFocusIdx = rows.indexOf(row);
      }
    });

    this._restoreSugFocus();
  },

  _outsideClick(e) {
    if (!e.target.closest('.etiq-search-wrap') && !e.target.closest('.etiq-dropdown')) {
      if (this._state.showDrop) {
        this._state.showDrop = false;
        this._render();
        this._bind();
      }
    }
  },

  _focusSearch() {
    const inp = document.getElementById('etiq-busqueda');
    if (inp) { inp.focus(); inp.select(); }
  },

  // ── Search ─────────────────────────────────────────────────────────────
  // Debounce de 180ms (mismo valor que POS/Vencimientos): sin esto, un lector
  // de código de barras — que tipea muy rápido — dispara una consulta SQL +
  // re-render completo del dropdown en CADA tecla, lo que se siente como
  // lentitud al escanear seguido.
  _onSearch(q) {
    this._state.query = q;
    clearTimeout(this._state.searchTimer);
    if (q.length < 2) {
      this._state.results = [];
      this._state.showDrop = false;
      this._renderDropdown();
      return;
    }
    this._state.searchTimer = setTimeout(() => {
      const like = `%${q.toLowerCase()}%`;
      const likeNombre = `%${window.SGA_Utils.sinTildes(q)}%`;
      const rows = this._db().query(`
        SELECT p.id, p.nombre, p.precio_venta,
          (SELECT codigo FROM codigos_barras
           WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS codigo
        FROM productos p
        WHERE p.activo = 1
          AND (sin_tildes(p.nombre) LIKE ?
               OR EXISTS (SELECT 1 FROM codigos_barras WHERE producto_id = p.id AND codigo LIKE ?))
        ORDER BY sin_tildes(p.nombre)
        LIMIT 20
      `, [likeNombre, like]) || [];

      this._state.results = rows;
      this._state.showDrop = true;
      this._state.focusIdx = -1;
      this._renderDropdown();
      // Re-attach outside listener
      document.addEventListener('click', this._outsideClick.bind(this), { once: true });
    }, 180);
  },

  // Partial re-render: only swap the dropdown DOM without touching the rest of the UI
  _renderDropdown() {
    const wrap = document.querySelector('.etiq-search-wrap');
    if (!wrap) return;
    const old = wrap.querySelector('.etiq-dropdown');
    if (old) old.remove();
    const { results, query, showDrop, focusIdx } = this._state;
    if (!showDrop) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = this._buildDropdown(results, query, focusIdx);
    const newDrop = tmp.firstElementChild;
    if (newDrop) wrap.appendChild(newDrop);
  },

  // Move keyboard focus up/down inside the open dropdown (no re-render)
  _moveFocus(delta) {
    const { results } = this._state;
    if (!results.length) return;
    const max = results.length - 1;
    let next = this._state.focusIdx + delta;
    if (next < 0) next = max;
    if (next > max) next = 0;
    this._state.focusIdx = next;

    // Toggle class directly — avoids full re-render and preserves scroll position
    document.querySelectorAll('.etiq-drop-item').forEach((el, i) => {
      el.classList.toggle('etiq-drop-item--focused', i === next);
    });

    // Keep focused item visible inside the scrollable dropdown
    const focused = document.querySelectorAll('.etiq-drop-item')[next];
    if (focused) focused.scrollIntoView({ block: 'nearest' });
  },

  // Confirm the currently focused dropdown row (or do nothing if none focused)
  _selectFocused() {
    const { results, focusIdx, showDrop } = this._state;
    if (!showDrop || focusIdx < 0 || focusIdx >= results.length) return;
    this._addItem(results[focusIdx]);
  },

  // ── Item management ────────────────────────────────────────────────────
  _addItem(prod) {
    // Cancelar la búsqueda debounced pendiente: sin esto, un Enter/click que
    // agrega el item ANTES de que venzan los 180ms deja el timer vivo, que
    // dispara después con el texto viejo y reabre el dropdown ya con el
    // item agregado y el input vacío (búsqueda "fantasma", mismo bug que en
    // Vencimientos/Consumo Interno/POS).
    clearTimeout(this._state.searchTimer);
    const existing = this._state.items.find(i => i.id === prod.id);
    if (existing) {
      existing.cantidad = Math.min(999, existing.cantidad + 1);
    } else {
      this._state.items.push({
        id: prod.id,
        nombre: prod.nombre,
        precio_venta: prod.precio_venta,
        codigo: prod.codigo || null,
        cantidad: 1,
      });
    }
    this._state.query = '';
    this._state.results = [];
    this._state.showDrop = false;
    this._state.sugeridasFocusIdx = -1;
    this._render();
    this._bind();
  },

  _removeItem(idx) {
    this._state.items.splice(idx, 1);
    this._render();
    this._bind();
  },

  _adjustQty(idx, delta) {
    const it = this._state.items[idx];
    if (!it) return;
    it.cantidad = Math.max(1, Math.min(999, it.cantidad + delta));
    this._render();
    this._bind();
  },

  // ── Sugeridas ──────────────────────────────────────────────────────────
  _loadSugeridas() {
    const sucursalId = window.SGA_Auth?.getCurrentUser()?.sucursal_id || '1';
    const rows = this._db().query(`
      SELECT p.id, p.nombre, p.precio_venta, p.ultima_modificacion_precio,
        p.pausa_reposicion, p.pausa_reposicion_hasta,
        p.categoria_id, c.nombre AS categoria_nombre,
        p.proveedor_principal_id, pv.razon_social AS proveedor_nombre,
        COALESCE(st.cantidad, 0) AS stock_actual,
        (SELECT codigo FROM codigos_barras WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS codigo
      FROM productos p
      LEFT JOIN categorias c ON c.id = p.categoria_id
      LEFT JOIN proveedores pv ON pv.id = p.proveedor_principal_id
      LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
      WHERE p.activo = 1
        AND (p.ultima_impresion_etiqueta IS NULL
             -- El REPLACE es por las marcas viejas, guardadas con un espacio en
             -- lugar de la T: sin normalizar, comparan mal contra el precio.
             OR p.ultima_modificacion_precio >
                REPLACE(p.ultima_impresion_etiqueta, ' ', 'T'))
      ORDER BY p.nombre
    `, [sucursalId]) || [];
    this._state.sugeridas = rows;
  },

  _getFilteredSugeridas() {
    const { sugeridas, sugeridasFiltros } = this._state;
    let list = sugeridas.filter(r => !this._fueraPorPausa(r));
    if (sugeridasFiltros.categorias.size > 0)
      list = list.filter(r => sugeridasFiltros.categorias.has(r.categoria_id || '__none__'));
    if (sugeridasFiltros.proveedores.size > 0)
      list = list.filter(r => sugeridasFiltros.proveedores.has(r.proveedor_principal_id || '__none__'));
    // Solo con stock: no tiene sentido imprimir la etiqueta de algo que no esta
    // en gondola. Se cuenta > 0; el stock negativo (sobreventa) tampoco entra.
    if (this._state.soloConStock)
      list = list.filter(r => (parseFloat(r.stock_actual) || 0) > 0);
    return list;
  },

  _buildSlicers() {
    const { sugeridas, sugeridasFiltros } = this._state;

    const buildPanel = (title, keyFn, labelFn, activeSet, filterKey) => {
      const map = new Map();
      sugeridas.forEach(r => {
        const k = keyFn(r);
        if (!map.has(k)) map.set(k, labelFn(r));
      });
      if (map.size < 2) return '';
      const hasActive = activeSet.size > 0;
      const items = [...map.entries()]
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([id, label]) => `
          <div class="etiq-slicer-item${activeSet.has(id) ? ' etiq-slicer-item--active' : ''}"
               data-filter="${filterKey}" data-val="${this._esc(id)}">
            ${this._esc(label)}
          </div>`).join('');
      return `
        <div class="etiq-slicer">
          <div class="etiq-slicer-title">
            ${title}
            ${hasActive ? `<span class="etiq-slicer-clear" data-clear="${filterKey}" title="Limpiar filtro">✕</span>` : ''}
          </div>
          <div class="etiq-slicer-list">${items}</div>
        </div>`;
    };

    const catPanel  = buildPanel('Categoría', r => r.categoria_id || '__none__',         r => r.categoria_nombre  || 'Sin categoría',  sugeridasFiltros.categorias,  'cat');
    const provPanel = buildPanel('Proveedor',  r => r.proveedor_principal_id || '__none__', r => r.proveedor_nombre  || 'Sin proveedor',  sugeridasFiltros.proveedores, 'prov');

    if (!catPanel && !provPanel) return '';
    return `<div class="etiq-slicers">${catPanel}${provPanel}</div>`;
  },

  _buildSugeridas() {
    const { sugeridas, sugeridasFocusIdx } = this._state;
    if (sugeridas.length === 0) {
      return `<div class="etiq-sug-empty">Todos los productos tienen sus etiquetas al día.</div>`;
    }
    const visible = this._getFilteredSugeridas();
    // Cuantos quedarian afuera por no tener stock (se calcula sobre lo que ya
    // pasó los otros filtros, para que el numero se entienda en contexto).
    const ocultosPorStock = this._state.soloConStock
      ? 0
      : visible.filter(r => (parseFloat(r.stock_actual) || 0) <= 0).length;
    // Se avisa cuantos se ocultaron por pausa: esconder cosas sin decirlo hace
    // que despues nadie entienda por que falta un producto en la lista.
    const ocultosPorPausa = sugeridas.filter(r => this._fueraPorPausa(r)).length;
    const itemIds = new Set(this._state.items.map(i => i.id));
    const allChecked = visible.length > 0 && visible.every(r => itemIds.has(r.id));
    const rows = visible.map((r, i) => `
      <div class="etiq-sug-row" tabindex="0" data-idx="${i}" data-id="${r.id}">
        <input type="checkbox" class="etiq-sug-chk" data-id="${r.id}" ${itemIds.has(r.id) ? 'checked' : ''}>
        <div class="etiq-sug-nombre">${this._esc(r.nombre)}${
          this._pausado(r)
            ? ' <span title="Reposición pausada — se sigue vendiendo el stock que queda" ' +
              'style="display:inline-block;background:#fff3e0;color:#e65100;font-size:9px;' +
              'font-weight:700;padding:1px 5px;border-radius:3px;vertical-align:middle">PAUSADO</span>'
            : ''
        }</div>
        <div class="etiq-sug-precio">${this._fmt(r.precio_venta)}</div>
        <div class="etiq-sug-fecha">${r.ultima_modificacion_precio ? r.ultima_modificacion_precio.slice(0, 10) : '—'}</div>
      </div>
    `).join('');
    const listContent = visible.length === 0
      ? `<div class="etiq-sug-empty">${this._state.soloConStock
            ? 'Ningún producto con stock coincide con los filtros seleccionados.'
            : 'Ningún producto coincide con los filtros seleccionados.'}</div>`
      : `<div class="etiq-sug-list">${rows}</div>`;
    return `
      <div class="etiq-sug-toolbar">
        <label class="etiq-sug-selectall">
          <input type="checkbox" id="etiq-sug-chk-all" ${allChecked ? 'checked' : ''}>
          Seleccionar todo
        </label>
        <label class="etiq-sug-selectall" title="Ocultar los productos sin stock en esta sucursal">
          <input type="checkbox" id="etiq-sug-chk-stock" ${this._state.soloConStock ? 'checked' : ''}>
          Solo con stock${ocultosPorStock > 0 ? ` <span class="etiq-sug-stock-count">(${ocultosPorStock} sin stock)</span>` : ''}
        </label>
        ${ocultosPorPausa > 0 ? `<span class="etiq-sug-stock-count"
          title="Con la reposición pausada y sin stock: no vuelven a la góndola"
          >${ocultosPorPausa} pausado${ocultosPorPausa > 1 ? 's' : ''} sin stock, oculto${ocultosPorPausa > 1 ? 's' : ''}</span>` : ''}
        ${this._state.items.length > 0 ? `<button id="etiq-sug-limpiar" class="etiq-sug-clear-btn">Limpiar todo</button>` : ''}
      </div>
      <div class="etiq-sug-main">
        <div class="etiq-sug-main-list">${listContent}</div>
        ${this._buildSlicers()}
      </div>
    `;
  },

  _restoreSugFocus() {
    const idx = this._state.sugeridasFocusIdx;
    if (idx < 0) return;
    const rows = document.querySelectorAll('.etiq-sug-row');
    const row = rows[Math.min(idx, rows.length - 1)];
    if (row) { row.focus(); row.scrollIntoView({ block: 'nearest' }); }
  },

  _renderSugeridas() {
    const body = document.querySelector('.etiq-sugeridas-body');
    if (body) body.innerHTML = this._buildSugeridas();
    const badge = document.querySelector('.etiq-sug-badge');
    if (badge) badge.textContent = this._state.sugeridas.length;
  },

  // ── Print ──────────────────────────────────────────────────────────────
  _print() {
    const { items } = this._state;
    if (items.length === 0) return;

    const { marcasPrevias } = this.imprimirEtiquetas(items);

    // Se vacia el carrito: dejarlo cargado hacia que al agregar la tanda
    // siguiente el boton dijera "Imprimir (85)" y volviera a sacar las 73 ya
    // impresas. Queda el aviso por si la impresion salio mal.
    this._state.ultimaImpresion = {
      items: items.map(i => ({ ...i })),
      marcasPrevias,
      etiquetas: items.reduce((t, i) => t + (i.cantidad || 0), 0),
    };
    this._state.items = [];
    this._loadSugeridas();
    this._render();
    this._bind();
  },

  /**
   * Documento HTML completo de las etiquetas (lo abre una pestaña y se imprime solo).
   * labels: [{ nombre, precio, codigo, precioAnterior? }] — una entrada por etiqueta.
   * formato: 'normal' (la de siempre) | 'promo' (oferta: precio anterior tachado y % de descuento).
   */
  construirHTML(labels, { formato = 'normal', cfg = null } = {}) {
    const labelsHTML = labels.map(l => formato === 'promo'
      ? this._buildLabelPromoHTML(l)
      : this._buildLabelHTML(l)).join('\n');

    // Hoja (varias por hoja) o rollo de etiquetas, con el tamano configurado en ESTE equipo.
    // La promocion tiene SU tamaño de etiqueta (mas grande), configurado aparte.
    const config = cfg || Impresion.getConfig();
    const cfgEtiq = formato === 'promo' ? config.etiquetasPromo : config.etiquetas;
    const geo = Impresion.etiquetaGeometria(cfgEtiq);

    const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<title>Etiquetas de Precio</title>
<script src="${JSBARCODE_CDN}"><\/script>
<style>${Impresion.etiquetaCSS(cfgEtiq)}${formato === 'promo' ? Impresion.etiquetaPromoCSS(cfgEtiq) : ''}</style>
</head>
<body>
<div class="grid">
${labelsHTML}
</div>
<script>
(function() {
  document.querySelectorAll('.bc-svg').forEach(function(svg) {
    var code = svg.dataset.code;
    if (!code) return;
    try {
      JsBarcode(svg, code, {
        width: 1.3,
        height: ${formato === 'promo' ? 20 : 36},
        displayValue: true,
        fontSize: 8,
        margin: 3,
        textMargin: 0,
        background: '#ffffff',
        lineColor: '#000000'
      });
      /* CSS overrides JsBarcode's inline width/height attrs */
      svg.style.cssText = 'display:block;width:${geo.bcW}mm;height:auto;max-height:${geo.bcMaxH}mm';
    } catch(e) {
      svg.closest('.etiq-barcode').innerHTML =
        '<div style="font-size:6pt;color:#bbb;word-break:break-all;padding:1mm;text-align:center">' + code + '</div>';
    }
  });
  setTimeout(function() { window.print(); }, 400);
})();
<\/script>
</body>
</html>`;
    return html;
  },

  /**
   * Imprime y marca la "ultima impresion" de cada producto. Unica via de impresion: la usan esta
   * pantalla e Informes -> Bajas de Precio.
   * items: [{ id, nombre, precio_venta, codigo, cantidad, precioAnterior? }]
   * Devuelve { marcasPrevias, etiquetas } para poder deshacer.
   */
  imprimirEtiquetas(items, { formato = 'normal' } = {}) {
    // Expand items by quantity into a flat label array
    const labels = [];
    items.forEach(it => {
      for (let i = 0; i < it.cantidad; i++) {
        labels.push({ nombre: it.nombre, precio: it.precio_venta, codigo: it.codigo, precioAnterior: it.precioAnterior });
      }
    });

    const html = this.construirHTML(labels, { formato });
    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) {
      alert('El navegador bloqueó la ventana emergente. Permití los popups para esta página e intentá de nuevo.');
    }
    // Mismo formato con el que se guarda ultima_modificacion_precio
    // (toISOString). Antes se guardaba con la T reemplazada por un espacio y,
    // como la comparacion es de texto, ' ' < 'T': un precio cambiado el mismo
    // dia siempre resultaba posterior a la impresion y el producto seguia
    // sugerido. Recien al dia siguiente ganaba la parte de la fecha.
    const printedAt = new Date().toISOString();
    const printedIds = [...new Set(items.map(i => i.id))];
    // Marca anterior de cada uno, para que deshacer deje todo como estaba y no
    // solo devuelva la seleccion: si la impresion fallo, esos productos tienen
    // que volver a figurar como pendientes de imprimir.
    const marcasPrevias = printedIds.map(id => ({
      id,
      anterior: window.SGA_DB.query(
        `SELECT ultima_impresion_etiqueta AS m FROM productos WHERE id = ?`, [id]
      )[0]?.m || null,
    }));

    printedIds.forEach(id => {
      // sync_status para que la marca viaje: sin esto, imprimir en ADMIN no
      // callaba la sugerencia en el POS y las etiquetas se reimprimian alla.
      window.SGA_DB.run(
        `UPDATE productos SET ultima_impresion_etiqueta = ?,
           sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [printedAt, printedAt, id]
      );
    });
    // Revoke after 2 minutes
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
    return { marcasPrevias, etiquetas: labels.length };
  },

  /** Deshace las marcas de "ultima impresion" que dejo imprimirEtiquetas. */
  restaurarMarcas(marcasPrevias) {
    const ts = new Date().toISOString();
    for (const m of marcasPrevias) {
      window.SGA_DB.run(
        `UPDATE productos SET ultima_impresion_etiqueta = ?,
           sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [m.anterior, ts, m.id]
      );
    }
  },

  // Formato PROMOCION: banda "OFERTA" con el % de descuento, precio nuevo bien grande y el anterior
  // tachado. Pensado para impresora en blanco y negro (alto contraste, sin color). Sin fecha de
  // vigencia por ahora: eso queda para cuando se conecte con el modulo Promociones (BACKLOG.md).
  _buildLabelPromoHTML(label) {
    const antes = parseFloat(label.precioAnterior) || 0;
    const ahora = parseFloat(label.precio) || 0;
    // Se TRUNCA (no se redondea): nunca anunciar mas descuento del real. El epsilon evita que
    // 1 - 120/150 = 0.19999999999999996 caiga en 19.
    const pct = (antes > ahora && antes > 0) ? Math.floor((1 - ahora / antes) * 100 + 1e-6) : 0;
    const barcodeCol = label.codigo
      ? `<div class="etiq-barcode"><svg class="bc-svg" data-code="${this._esc(label.codigo)}"></svg></div>`
      : '';
    const precio = this._fmtPromo(ahora);
    return `
  <div class="etiq etiq-promo">
    <div class="promo-banda"><span>OFERTA</span>${pct > 0 ? `<span class="promo-pct">-${pct}%</span>` : ''}</div>
    <div class="promo-nombre-wrap"><div class="promo-nombre">${this._esc(label.nombre)}</div></div>
    <div class="promo-ahora${precio.length > 10 ? ' largo' : ''}">${this._esc(precio)}</div>
    <div class="promo-pie">
      <div class="promo-antes">${antes > ahora ? `Antes <s>${this._esc(this._fmtPromo(antes))}</s>` : ''}</div>
      ${barcodeCol}
    </div>
  </div>`;
  },

  // Precio de la etiqueta de promocion: sin ",00" para poder usar letra mas grande. Si el precio
  // TIENE centavos se muestran: la etiqueta nunca puede decir un precio distinto del que se cobra.
  _fmtPromo(price) {
    const n = Number(price) || 0;
    if (Math.abs(n - Math.round(n)) >= 0.005) return this._fmt(n);
    return '$ ' + Math.round(n).toLocaleString('es-AR', { maximumFractionDigits: 0 });
  },

  _buildLabelHTML(label) {
    const precio = this._fmt(label.precio);
    const barcodeCol = label.codigo
      ? `<div class="etiq-barcode"><svg class="bc-svg" data-code="${this._esc(label.codigo)}"></svg></div>`
      : '';
    return `
  <div class="etiq">
    <div class="etiq-top">
      <div class="etiq-nombre">${this._esc(label.nombre)}</div>
    </div>
    <div class="etiq-bottom">
      <div class="etiq-logo"><img src="data:image/png;base64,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" style="width:100%;height:100%;object-fit:contain;"></div>
      <div class="etiq-precio">${this._esc(precio)}</div>
      ${barcodeCol}
    </div>
  </div>`;
  },

};

export default mod;

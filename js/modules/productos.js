import Buscador from './buscador_productos.js?v=2';
import GruposSustitutos from './grupos_sustitutos.js';
// REGLA: los grupos de sustitutos (tabla producto_sustitutos) se leen y se escriben SOLO por el
// motor (grupos_sustitutos.js): stockDelGrupo, miembrosDe, referenciaRealDe, agruparConReferencia,
// aplicarCambioReferencia, moverMiembro, quitarDelGrupo... Nunca con SQL propio en esta pantalla:
// cada camino que lo hizo termino dejando filas duplicadas, cadenas o referencias sin fila propia.
// tests/e2e/test_sustitutos_solo_por_motor.py falla si se escribe la tabla desde otro archivo.
// Import estatico (no window.SGA_Familia) por el mismo motivo que compras_v2.js/
// operaciones_stock.js/editor-producto.js: el modulo que necesita el wizard se lo trae solo.
import Familia from './familia.js';

const Productos = (() => {
  'use strict';


  const state = {
    // Permisos del usuario actual (se resuelven en init(), ver auth.js:
    // can_editar_productos / can_ver_costos). Admin y admin-pos: acceso total.
    puedeEditar: false,
    puedeVerCostos: false,
    productos: [],
    categorias: [],
    proveedores: [],
    sustitutos: [],
    page: 1,
    perPage: 12,
    totalPages: 1,
    filters: {
      query: '',
      categoria: '',
      soloMadres: false,
      activo: '',
      // advanced filters
      pausa: '',
      proveedor: '',
      tipo: '',
      precioMin: null,
      precioMax: null,
      costoMin: null,
      costoMax: null,
      margenMin: null,
      margenMax: null,
      stockMin: null,
      stockMax: null,
      soloBajoMinimo: false
    },
    columnFilters: {
      codigo:   { type: 'contiene', value: '' },
      nombre:   { type: 'contiene', value: '' },
      categoria: { values: [] },
      costo:    { mode: 'rango', exact: null, min: null, max: null },
      precio:   { mode: 'rango', exact: null, min: null, max: null },
      margen:   { mode: 'rango', exact: null, min: null, max: null },
      stock:    { mode: 'rango', exact: null, min: null, max: null },
      minimo:   { mode: 'rango', exact: null, min: null, max: null },
      madre:    { type: 'contiene', value: '' },
      estado:   { values: [] }
    },
    sort: { field: 'nombre', dir: 'asc' },
    editingProduct: null,
    barcodes: [],
    substitutes: []
  };


  const formatCurrency = (value) => window.SGA_Utils.formatCurrency(value);


  const getElement = (id) => document.getElementById(id);

  /**
   * ¿Este producto tiene la reposición pausada hoy?
   *
   * pausaVigente vive en db.js, que se cachea con ?v=N a mano. Si el navegador
   * quedó con una versión anterior, la función no existe: mejor no mostrar el
   * distintivo que romper toda la pantalla de Productos en pleno mostrador.
   */
  const estaPausado = (p) => {
    if (typeof window.SGA_DB?.pausaVigente !== 'function') {
      console.warn('db.js desactualizado: recargá con Ctrl+F5 para ver los productos pausados');
      return false;
    }
    return window.SGA_DB.pausaVigente(p);
  };


  const loadCategorias = () => {
    try {
      state.categorias = window.SGA_DB.query('SELECT id, nombre FROM categorias ORDER BY nombre');
    } catch (error) {
      console.warn('No hay tabla categorias:', error.message);
      state.categorias = [];
    }


    const createOption = (cat) => `<option value="${cat.id}">${cat.nombre}</option>`;

    const productCategoria = getElement('product-categoria');
    if (productCategoria) {
      productCategoria.innerHTML = '<option value="">-- Seleccionar --</option>' + state.categorias.map(createOption).join('');
    }
    const editCategoria = getElement('edit-categoria');
    if (editCategoria) {
      editCategoria.innerHTML = '<option value="">-- Ninguna --</option>' + state.categorias.map(createOption).join('');
    }
  };


  const loadProveedores = () => {
    try {
      state.proveedores = window.SGA_DB.query('SELECT id, razon_social FROM proveedores WHERE activo = 1 ORDER BY razon_social');
    } catch (error) {
      console.warn('No hay tabla proveedores:', error.message);
      state.proveedores = [];
    }


    const prin = getElement('product-proveedor-principal');
    const alt = getElement('product-proveedor-alternativo');


    if (!prin || !alt) return;
    const option = (p) => `<option value="${p.id}">${p.razon_social}</option>`;
    prin.innerHTML = '<option value="">-- Seleccionar --</option>' + state.proveedores.map(option).join('');
    alt.innerHTML = '<option value="">-- Seleccionar --</option>' + state.proveedores.map(option).join('');
  };


  const loadProductos = () => {
    try {
      const currentUser = window.SGA_Auth.getCurrentUser();
      const sucursal_id = currentUser?.sucursal_id || '1';
      state.productos = window.SGA_DB.query(`
        SELECT p.*,
          cb.codigo AS codigo_barras,
          (SELECT GROUP_CONCAT(c2.codigo, ' ')
           FROM codigos_barras c2
           WHERE c2.producto_id = p.id) AS todos_codigos_barras,
          cat.nombre AS categoria_nombre,
          prov.razon_social AS proveedor_nombre,
          COALESCE(st.cantidad, 0) AS stock_actual,
          pm.nombre AS madre_nombre
        FROM productos p
        LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
        LEFT JOIN categorias cat ON cat.id = p.categoria_id
        LEFT JOIN proveedores prov ON prov.id = p.proveedor_principal_id
        LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
        LEFT JOIN productos pm ON pm.id = p.producto_madre_id
        ORDER BY p.nombre
      `, [sucursal_id]);
    } catch (error) {
      console.warn('Error cargando productos:', error.message);
      state.productos = [];
    }

    // Auto-expire offers whose end date has passed
    const today = new Date().toISOString().slice(0, 10);
    try {
      window.SGA_DB.run(
        `UPDATE productos SET es_oferta = 0 WHERE es_oferta = 1 AND oferta_hasta IS NOT NULL AND oferta_hasta < ?`,
        [today]
      );
      // Refresh if any were expired
      if (window.SGA_DB.query('SELECT changes() AS c')[0]?.c > 0) {
        state.productos = state.productos.map(p =>
          (p.es_oferta && p.oferta_hasta && p.oferta_hasta < today) ? { ...p, es_oferta: 0 } : p
        );
      }
    } catch (e) { /* column may not exist on older schema */ }

    applyFilters();
  };


  const updateSortHeaders = () => {
    document.querySelectorAll('.productos-table thead th[data-sort]').forEach(th => {
      th.classList.remove('sort-active', 'sort-desc');
      if (th.dataset.sort === state.sort.field) {
        th.classList.add('sort-active');
        if (state.sort.dir === 'desc') th.classList.add('sort-desc');
      }
    });
  };

  const applyFilters = () => {
    let filtered = [...state.productos];

    // Main search bar (FIX 1) — busca en TODOS los códigos de barras del
    // producto, no solo el principal (ver todos_codigos_barras en
    // loadProductos): un producto con más de un código escaneable (ej.
    // Lysoform con 3 códigos distintos) no aparecía si se buscaba por uno
    // de los secundarios, aunque el buscador del carrito del POS sí lo
    // encontraba (ese usa codigos_barras sin filtrar por es_principal).
    const llano = window.SGA_Utils.sinTildes;
    const q = llano(state.filters.query.trim());
    if (q) {
      filtered = filtered.filter(p =>
        Buscador.coincide(p.nombre, q) ||
        llano(p.todos_codigos_barras || p.codigo_barras).includes(q)
      );
    }

    // Column filters (FIX 3)
    const cf = state.columnFilters;

    if (cf.codigo.value) {
      const v = cf.codigo.value.toLowerCase();
      filtered = filtered.filter(p =>
        cf.codigo.type === 'igual'
          ? (p.codigo_barras || '').toLowerCase() === v
          : (p.codigo_barras || '').toLowerCase().includes(v)
      );
    }

    if (cf.nombre.value) {
      const v = llano(cf.nombre.value);
      filtered = filtered.filter(p =>
        cf.nombre.type === 'igual'
          ? llano(p.nombre) === v
          : Buscador.coincide(p.nombre, v)
      );
    }

    if (cf.categoria.values.length > 0) {
      filtered = filtered.filter(p => cf.categoria.values.includes(String(p.categoria_id)));
    }

    const applyNumericCF = (items, f, getValue) => {
      if (f.mode === 'exacto' && f.exact != null) return items.filter(p => getValue(p) === f.exact);
      if (f.mode === 'rango') {
        if (f.min != null || f.max != null) {
          return items.filter(p => {
            const v = getValue(p);
            if (f.min != null && v < f.min) return false;
            if (f.max != null && v > f.max) return false;
            return true;
          });
        }
      }
      return items;
    };

    filtered = applyNumericCF(filtered, cf.costo,  p => p.costo || 0);
    filtered = applyNumericCF(filtered, cf.precio, p => p.precio_venta || 0);
    filtered = applyNumericCF(filtered, cf.margen, p => p.precio_venta > 0 ? (p.precio_venta - p.costo) / p.precio_venta * 100 : 0);
    filtered = applyNumericCF(filtered, cf.stock,  p => p.stock_actual || 0);
    filtered = applyNumericCF(filtered, cf.minimo, p => p.stock_minimo || 0);

    if (cf.madre.value) {
      const v = llano(cf.madre.value);
      filtered = filtered.filter(p => {
        const madreText = p.producto_madre_id ? (p.madre_nombre || '') : (p.nombre || '');
        return cf.madre.type === 'igual'
          ? llano(madreText) === v
          : llano(madreText).includes(v);
      });
    }

    if (cf.estado.values.length > 0) {
      filtered = filtered.filter(p => cf.estado.values.includes(String(p.activo)));
    }

    // Advanced modal filters
    if (state.filters.proveedor) {
      filtered = filtered.filter(p => String(p.proveedor_principal_id) === String(state.filters.proveedor));
    }

    // Pausados: se pregunta por pausaVigente y no por la columna, para que un
    // producto cuya pausa ya venció aparezca como lo que es, activo.
    if (state.filters.pausa) {
      const pausado = estaPausado;
      filtered = state.filters.pausa === 'pausados'
        ? filtered.filter(pausado)
        : filtered.filter(p => !pausado(p));
    }

    if (state.filters.tipo) {
      filtered = filtered.filter(p => {
        const esMadre = p.es_madre === 1 || p.es_madre === '1';
        const esHijo  = !!p.producto_madre_id;
        if (state.filters.tipo === 'madre') return esMadre;
        if (state.filters.tipo === 'hijo')  return esHijo;
        return !esMadre && !esHijo;
      });
    }

    if (state.filters.precioMin != null) filtered = filtered.filter(p => (p.precio_venta || 0) >= state.filters.precioMin);
    if (state.filters.precioMax != null) filtered = filtered.filter(p => (p.precio_venta || 0) <= state.filters.precioMax);
    if (state.filters.costoMin  != null) filtered = filtered.filter(p => (p.costo || 0) >= state.filters.costoMin);
    if (state.filters.costoMax  != null) filtered = filtered.filter(p => (p.costo || 0) <= state.filters.costoMax);
    if (state.filters.margenMin != null || state.filters.margenMax != null) {
      filtered = filtered.filter(p => {
        const margen = p.precio_venta > 0 ? (p.precio_venta - p.costo) / p.precio_venta * 100 : 0;
        if (state.filters.margenMin != null && margen < state.filters.margenMin) return false;
        if (state.filters.margenMax != null && margen > state.filters.margenMax) return false;
        return true;
      });
    }
    if (state.filters.stockMin != null) filtered = filtered.filter(p => (p.stock_actual || 0) >= state.filters.stockMin);
    if (state.filters.stockMax != null) filtered = filtered.filter(p => (p.stock_actual || 0) <= state.filters.stockMax);
    if (state.filters.soloBajoMinimo) {
      const sucursal_id = window.SGA_Auth.getCurrentUser()?.sucursal_id || '1';
      filtered = filtered.filter(p => {
        const efectivo = getStockDisponible(p.id, sucursal_id);
        return efectivo < (p.stock_minimo || 0);
      });
    }

    const total = filtered.length;
    state.totalPages = Math.max(1, Math.ceil(total / state.perPage));
    if (state.page > state.totalPages) state.page = state.totalPages;


    // Sort
    const { field, dir } = state.sort;
    filtered.sort((a, b) => {
      let av, bv;
      if (field === 'margen') {
        av = a.precio_venta > 0 ? (a.precio_venta - a.costo) / a.precio_venta * 100 : 0;
        bv = b.precio_venta > 0 ? (b.precio_venta - b.costo) / b.precio_venta * 100 : 0;
      } else if (field === 'madre_nombre') {
        av = a.producto_madre_id ? (a.madre_nombre || '') : (a.nombre || '');
        bv = b.producto_madre_id ? (b.madre_nombre || '') : (b.nombre || '');
      } else {
        av = a[field] ?? '';
        bv = b[field] ?? '';
      }
      if (typeof av === 'number' && typeof bv === 'number') return dir === 'asc' ? av - bv : bv - av;
      av = String(av).toLowerCase();
      bv = String(bv).toLowerCase();
      return dir === 'asc' ? av.localeCompare(bv, 'es') : bv.localeCompare(av, 'es');
    });

    const from = (state.page - 1) * state.perPage;
    const to = from + state.perPage;
    const pageItems = filtered.slice(from, to);

    renderProductosTable(pageItems, total);
    updateSortHeaders();
    updateColumnFilterIndicators();
    updateLimpiarFiltrosBtn();
  };


  /**
   * Detalle de una pausa de reposición, con sus dos salidas.
   *
   * Reanudar la devuelve al circuito normal de las órdenes. Discontinuar es
   * otra cosa: marca el producto inactivo, y eso lo saca también del POS, o sea
   * que deja de poder venderse. Por eso el diálogo dice cuánto stock queda
   * antes de ofrecerlo — discontinuar con mercadería en la góndola es tirarla.
   */
  const openPausaDetalle = (productoId) => {
    const p = window.SGA_DB.query('SELECT * FROM productos WHERE id = ?', [productoId])[0];
    const modal = getElement('pausa-detalle-modal');
    if (!p || !modal) return;

    const suc = window.SGA_Auth?.getCurrentUser?.()?.sucursal_id || null;
    const stock = suc
      ? Math.round((window.SGA_DB.query(
          'SELECT COALESCE(cantidad, 0) AS qty FROM stock WHERE producto_id = ? AND sucursal_id = ?',
          [productoId, suc])[0]?.qty || 0) * 1000) / 1000
      : 0;

    const fecha = (f) => f ? String(f).split('-').reverse().join('/') : null;
    getElement('pausa-detalle-producto').textContent = p.nombre || 'Producto';
    getElement('pausa-detalle-datos').innerHTML = [
      `<b>Motivo:</b> ${p.pausa_reposicion_motivo || '—'}`,
      `<b>Pausado el:</b> ${fecha(p.pausa_reposicion_desde) || '—'}`,
      `<b>Hasta:</b> ${fecha(p.pausa_reposicion_hasta) || 'que lo reanudes'}`,
      `<b>Stock actual:</b> ${stock}`,
    ].join('<br>');

    getElement('pausa-detalle-aviso').textContent = stock > 0
      ? `Discontinuar lo marca inactivo y lo saca también del POS, así que no vas a poder vender las ${stock} unidades que quedan. Conviene esperar a que se agoten.`
      : 'Ya no queda stock, así que discontinuarlo no deja nada sin vender.';

    modal.classList.remove('hidden');
    const cerrar = () => modal.classList.add('hidden');
    getElement('btn-close-pausa-detalle').onclick = cerrar;

    getElement('btn-pausa-reanudar').onclick = () => {
      window.SGA_DB.run(
        `UPDATE productos SET pausa_reposicion = 0, pausa_reposicion_hasta = NULL,
           pausa_reposicion_motivo = NULL, pausa_reposicion_desde = NULL,
           sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [new Date().toISOString(), productoId]
      );
      cerrar();
      loadProductos();
      alert(`"${p.nombre}" vuelve a sugerirse al generar órdenes de compra.`);
    };

    getElement('btn-pausa-discontinuar').onclick = async () => {
      const extra = stock > 0
        ? `

OJO: quedan ${stock} unidades en stock y no vas a poder venderlas.`
        : '';
      if (!confirm(`¿Discontinuar "${p.nombre}"?

Deja de venderse en el POS y no vuelve a pedirse.${extra}`)) return;
      // Si es la referencia de un grupo de sustitutos, avisa y ofrece migrarla antes de discontinuar.
      if (!(await GruposSustitutos.confirmarDesactivacion(productoId, p.nombre))) return;
      window.SGA_DB.run(
        `UPDATE productos SET activo = 0, sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [new Date().toISOString(), productoId]
      );
      cerrar();
      loadProductos();
      alert(`"${p.nombre}" quedó discontinuado.`);
    };
  };

  const renderProductosTable = (items, total) => {
    const tbody = getElement('productos-tbody');
    const info = getElement('pagination-info');


    if (!tbody) return;


    tbody.innerHTML = items.map(producto => {
      const categoria = producto.categoria_nombre || '-';
      const stock = producto.stock_actual != null ? producto.stock_actual : 0;
      const margen = producto.precio_venta > 0 ? ((producto.precio_venta - producto.costo) / producto.precio_venta * 100).toFixed(2) : '0.00';
      // Usado solo para el badge "Bajo mín." de la vista en cards de mobile
      // (ver views/productos.html, .productos-table tr.bajo-minimo) — el
      // filtro "⚠️ Bajo Mínimo" del toolbar ya hace este mismo cálculo aparte.
      const bajoMinimo = (producto.stock_minimo || 0) > 0 && stock <= producto.stock_minimo;

      // FIX 4: Madre column — show mother's name if child, own name if madre/independent
      const esMadrePorId = !!producto.producto_madre_id;
      const madreDisplay = esMadrePorId ? (producto.madre_nombre || '-') : (producto.nombre || '-');
      const madreStyle   = esMadrePorId
        ? 'color:#888;font-style:italic;'
        : 'font-weight:bold;';

      const estadoLabel  = producto.activo == 1 ? '<span style="color:#388E3C">Activo</span>' : '<span style="color:#d32f2f">Inactivo</span>';
      const ofertaBadge  = producto.es_oferta ? '<span style="display:inline-block;background:#e53935;color:#fff;font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px;margin-left:4px;vertical-align:middle">OFERTA</span>' : '';
      // El distintivo va en la fila y no solo detrás del filtro: si la pausa
      // solo se viera filtrando, nadie se enteraría de que existe.
      const pausaBadge = estaPausado(producto)
        ? `<span class="btn-ver-pausa" data-pausa="${producto.id}" title="Reposición pausada — clic para ver o reanudar" style="display:inline-block;background:#ef6c00;color:#fff;font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px;margin-left:4px;vertical-align:middle;cursor:pointer">PAUSADO</span>`
        : '';
      // Repetido en la columna Estado (pedido del usuario): "pausado" es un
      // estado del producto igual que Activo/Inactivo, y ahí es donde se lo
      // busca con la mirada al revisar el listado — el badge junto al nombre
      // (arriba) sigue estando para que no haga falta filtrar para notarlo.
      const pausaEstadoLine = estaPausado(producto)
        ? `<br><span class="btn-ver-pausa" data-pausa="${producto.id}" title="Reposición pausada — clic para ver o reanudar" style="color:#ef6c00;font-size:11px;font-weight:700;cursor:pointer">⏸ Pausado</span>`
        : '';

      // Costo y margen revelan el margen de ganancia — solo se muestran con
      // el permiso can_ver_costos (ver auth.js). El precio de venta sigue
      // visible siempre: hace falta para atender en el mostrador.
      const costoCell  = state.puedeVerCostos ? formatCurrency(producto.costo || 0) : '<span title="Sin permiso para ver costos" style="color:#bbb">🔒</span>';
      const margenCell = state.puedeVerCostos ? `${margen}%` : '<span style="color:#bbb">—</span>';

      const deleteBtn = state.puedeEliminar
        ? `<button data-id="${producto.id}" class="btn btn-small btn-danger btn-delete-product" title="Eliminar">🗑️</button>`
        : '';
      const accionesCell = state.puedeEditar ? `
            <button data-id="${producto.id}" class="btn btn-small btn-secondary btn-edit-product" title="Editar">✏️</button>
            ${deleteBtn}
            <button data-id="${producto.id}" class="btn btn-small btn-secondary btn-assign-madre" title="Asignar producto madre">👨‍👩‍👧</button>
          ` : '<span style="color:#bbb;font-size:12px">Solo lectura</span>';

      return `
        <tr data-id="${producto.id}" class="${bajoMinimo ? 'bajo-minimo' : ''}">
          <td>${producto.codigo_barras || ''}</td>
          <td>${producto.nombre || ''}${ofertaBadge}${pausaBadge}</td>
          <td>${categoria}</td>
          <td>${costoCell}</td>
          <td>${formatCurrency(producto.precio_venta || 0)}</td>
          <td>${margenCell}</td>
          <td>${Math.round(stock * 1000) / 1000}</td>
          <td>${producto.stock_minimo || 0}</td>
          <td style="${madreStyle}">${madreDisplay}</td>
          <td>${estadoLabel}${pausaEstadoLine}</td>
          <td>
            ${accionesCell}
          </td>
        </tr>
      `;
    }).join('');


    if (info) {
      info.textContent = `Página ${state.page} de ${state.totalPages} (Total ${total})`;
    }


    attachTableActions();
  };


  const attachTableActions = () => {
    document.querySelectorAll('.btn-ver-pausa').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        openPausaDetalle(el.dataset.pausa);
      });
    });

    document.querySelectorAll('.btn-edit-product').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditModal(btn.dataset.id);
      });
    });

    document.querySelectorAll('.btn-delete-product').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!state.puedeEliminar) return; // solo Admin-POS, ver init()
        const id = btn.dataset.id;
        if (!confirm('¿Seguro que desea eliminar este producto?')) return;
        try {
          // Si es la referencia de un grupo de sustitutos, obliga a elegir la nueva antes de
          // borrarlo; si es un miembro, lo saca del grupo. Sin esto los miembros quedaban
          // apuntando a una referencia que ya no existe. (Escritura de grupos: solo por el motor.)
          const nombre = window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [id])[0]?.nombre || 'Este producto';
          if (!(await GruposSustitutos.liberarParaEliminar(id, nombre))) return;
          window.SGA_DB.run('DELETE FROM productos WHERE id = ?', [id]);
          window.SGA_DB.registrarEliminacion('productos', id);
          loadProductos();
        } catch (error) {
          alert('Error al eliminar producto: ' + error.message);
        }
      });
    });

    document.querySelectorAll('.btn-assign-madre').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAssignMadreModal(btn.dataset.id);
      });
    });
  };


  // ── FILTROS: recordarlos al ir y volver del editor ────────────────────────
  // El editor de producto es otra ruta, asi que volver dispara el router y
  // rearma este modulo desde cero, con el state en blanco. Antes de salir se
  // guarda una foto de la busqueda y los filtros para poder dejar la lista tal
  // como estaba.
  const FILTROS_SNAPSHOT_KEY = 'productos_filtros_snapshot';

  const guardarFiltros = () => {
    try {
      sessionStorage.setItem(FILTROS_SNAPSHOT_KEY, JSON.stringify({
        filters:       state.filters,
        columnFilters: state.columnFilters,
        sort:          state.sort,
        page:          state.page,
      }));
    } catch (e) { console.warn('guardarFiltros:', e); }
  };

  const olvidarFiltros = () => {
    try { sessionStorage.removeItem(FILTROS_SNAPSHOT_KEY); } catch (e) {}
  };

  // Se consume una sola vez: si despues se entra a Productos desde el menu, la
  // lista arranca completa, que es lo esperable.
  const restaurarFiltros = () => {
    let snap = null;
    try {
      const raw = sessionStorage.getItem(FILTROS_SNAPSHOT_KEY);
      if (raw) snap = JSON.parse(raw);
    } catch (e) { console.warn('restaurarFiltros:', e); }
    olvidarFiltros();
    if (!snap) return;

    if (snap.filters)       Object.assign(state.filters, snap.filters);
    if (snap.columnFilters) Object.assign(state.columnFilters, snap.columnFilters);
    if (snap.sort)          Object.assign(state.sort, snap.sort);
    if (snap.page)          state.page = snap.page;

    const searchEl = getElement('search-productos');
    if (searchEl) searchEl.value = state.filters.query || '';
  };

  // ── EDIT PRODUCT — navigate to full-page editor ───────────────────────────

  const openEditModal = (productId) => {
    guardarFiltros();
    window.location.hash = `#editor-producto/${productId}`;
  };

  const closeEditModal = () => {
    getElement('edit-modal').classList.add('hidden');
    getElement('modal-backdrop').classList.add('hidden');
    state.editingProduct = null;
  };

  const saveEditModal = () => {
    if (!state.editingProduct) return;
    const nombre = getElement('edit-nombre').value.trim();
    if (!nombre) { alert('El nombre es obligatorio'); return; }

    const now = window.SGA_Utils.formatISODate(new Date());
    window.SGA_DB.conOrigenCambio({ origen: 'productos_rapido', detalle: 'Edición rápida desde Productos' }, () =>
    window.SGA_DB.run(`
      UPDATE productos SET
        nombre = ?, categoria_id = ?, proveedor_principal_id = ?,
        costo = ?, precio_venta = ?, stock_minimo = ?, activo = ?,
        fecha_modificacion = ?, sync_status = 'pending', updated_at = ?
      WHERE id = ?
    `, [
      nombre,
      getElement('edit-categoria').value || null,
      getElement('edit-proveedor').value || null,
      parseFloat(getElement('edit-costo').value) || 0,
      parseFloat(getElement('edit-precio_venta').value) || 0,
      parseFloat(getElement('edit-stock_minimo').value) || 0,
      getElement('edit-activo').checked ? 1 : 0,
      now, now,
      state.editingProduct.id
    ]));

    const newBarcode = getElement('edit-codigo_barras').value.trim();
    const oldBarcode = state.editingProduct.codigo_barras;
    if (newBarcode !== oldBarcode) {
      if (oldBarcode) {
        window.SGA_DB.run('DELETE FROM codigos_barras WHERE producto_id = ? AND es_principal = 1', [state.editingProduct.id]);
      }
      if (newBarcode) {
        const exists = window.SGA_DB.query('SELECT 1 FROM codigos_barras WHERE codigo = ? AND producto_id != ?', [newBarcode, state.editingProduct.id]);
        if (!exists.length) {
          window.SGA_DB.run(
            'INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, 1)',
            [window.SGA_Utils.generateUUID(), state.editingProduct.id, newBarcode]
          );
        }
      }
    }

    closeEditModal();
    loadProductos();
  };

  const openProductModal = (producto = null) => {
    state.editingProduct = producto;
    state.barcodes = (producto && producto.codigos_barras) ? [...producto.codigos_barras] : [];
    state.substitutes = (producto && producto.sustitutos) ? [...producto.sustitutos] : [];


    getElement('modal-title').textContent = producto ? 'Editar Producto' : 'Nuevo Producto';
    getElement('product-nombre').value = producto?.nombre || '';
    getElement('product-descripcion').value = producto?.descripcion || '';
    getElement('product-costo').value = producto?.costo ?? 0;
    getElement('product-precio').value = producto?.precio_venta ?? 0;
    getElement('product-margen').value = producto ? ((producto.precio_venta > 0) ? (((producto.precio_venta - producto.costo)/producto.precio_venta*100).toFixed(2)) : '0.00') : '0.00';
    getElement('product-stock-minimo').value = producto?.stock_minimo ?? 0;


    const checkedType = producto ? (producto.es_madre ? 'madre' : (producto.producto_madre_id ? 'hijo' : 'independiente')) : 'independiente';
    document.querySelectorAll('input[name="product-type"]').forEach(r => { r.checked = (r.value === checkedType); });


    getElement('product-categoria').value = producto?.categoria_id || '';
    getElement('product-unidad').value = producto?.unidad_medida || 'unidad';
    getElement('product-proveedor-principal').value = producto?.proveedor_principal_id || '';
    getElement('product-proveedor-alternativo').value = producto?.proveedor_alternativo_id || '';

    // Presentación comercial
    const ucEl  = getElement('product-unidad-compra');
    const uppEl = getElement('product-unidades-paquete-compra');
    const uvEl  = getElement('product-unidad-venta');
    if (ucEl)  ucEl.value  = producto?.unidad_compra  || 'Unidad';
    if (uppEl) uppEl.value = producto?.unidades_por_paquete_compra ?? 1;
    if (uvEl)  uvEl.value  = producto?.unidad_venta   || 'Unidad';
    updatePresFields();

    getElement('barcodes-list').innerHTML = state.barcodes.map(c => `<div>${c}</div>`).join('');
    getElement('sustitutos-list').innerHTML = state.substitutes.map(s => `<div>${s}</div>`).join('');


    // reset steps
    goToStep(1);
    getElement('product-modal').classList.remove('hidden');
  };

  const updatePresFields = () => {
    const ucEl   = getElement('product-unidad-compra');
    const uppGrp = getElement('unidades-paquete-compra-group');
    const previewEl = getElement('pres-preview');
    if (!ucEl) return;

    const uc  = ucEl.value;
    const upp = parseFloat(getElement('product-unidades-paquete-compra')?.value) || 1;

    const showUpp = !['Unidad', 'Kg', 'Lt'].includes(uc);
    if (uppGrp) {
      uppGrp.style.display = showUpp ? '' : 'none';
      const lbl = getElement('label-unidades-paquete');
      if (lbl) lbl.textContent = `¿Cuántas unidades trae cada ${uc}?`;
    }

    if (!previewEl) return;
    if (showUpp && upp > 1) {
      previewEl.textContent = `1 ${uc} = ${upp} unidades`;
    } else {
      previewEl.textContent = '';
    }
  };


  const closeProductModal = () => {
    getElement('product-modal').classList.add('hidden');
    state.editingProduct = null;
    state.barcodes = [];
    state.substitutes = [];
  };


  const goToStep = (step) => {
    for (let i = 1; i <= 5; i++) {
      const stepEl = getElement(`step${i}`);
      if (!stepEl) continue;
      stepEl.classList.toggle('hidden', i !== step);
      stepEl.classList.toggle('active', i === step);
    }
  };


  const calculateMargin = () => {
    const costo = parseFloat(getElement('product-costo').value) || 0;
    const precio = parseFloat(getElement('product-precio').value) || 0;
    if (precio > 0) {
      getElement('product-margen').value = (((precio - costo) / precio) * 100).toFixed(2);
    } else {
      getElement('product-margen').value = '0.00';
    }
  };


  const saveProduct = () => {
    const nombre = getElement('product-nombre').value.trim();
    if (!nombre) {
      alert('El nombre es obligatorio');
      return;
    }


    const prod = {
      id: state.editingProduct ? state.editingProduct.id : window.SGA_Utils.generateUUID(),
      nombre,
      descripcion: getElement('product-descripcion').value.trim(),
      categoria_id: getElement('product-categoria').value || null,
      proveedor_principal_id: getElement('product-proveedor-principal').value || null,
      proveedor_alternativo_id: getElement('product-proveedor-alternativo').value || null,
      unidad_medida: getElement('product-unidad').value || 'unidad',
      costo: parseFloat(getElement('product-costo').value) || 0,
      precio_venta: parseFloat(getElement('product-precio').value) || 0,
      stock_minimo: parseFloat(getElement('product-stock-minimo').value) || 0,
      es_madre: document.querySelector('input[name="product-type"]:checked')?.value === 'madre' ? 1 : 0,
      producto_madre_id: document.querySelector('input[name="product-type"]:checked')?.value === 'hijo' ? (getElement('select-madre')?.value || null) : null,
      precio_independiente: document.getElementById('precio-independiente')?.checked ? 1 : 0,
      unidad_compra: getElement('product-unidad-compra')?.value || 'Unidad',
      unidades_por_paquete_compra: parseFloat(getElement('product-unidades-paquete-compra')?.value) || 1,
      unidad_venta: getElement('product-unidad-venta')?.value || 'Unidad',
      precio_lista_por: getElement('product-unidad-compra')?.value || 'Unidad',
      precio_lista_divisor: (() => {
        const uc = getElement('product-unidad-compra')?.value || 'Unidad';
        if (['Unidad', 'Kg', 'Lt'].includes(uc)) return 1;
        return parseFloat(getElement('product-unidades-paquete-compra')?.value) || 1;
      })(),
      fecha_modificacion: window.SGA_Utils.formatISODate(new Date()),
      fecha_alta: state.editingProduct ? state.editingProduct.fecha_alta : window.SGA_Utils.formatISODate(new Date()),
      activo: 1,
      sync_status: 'pending',
      updated_at: window.SGA_Utils.formatISODate(new Date())
    };


    const existe = state.productos.find(p => p.id === prod.id);


    try {
      if (existe) {
        window.SGA_DB.conOrigenCambio({ origen: 'productos_rapido', detalle: 'Edición rápida desde Productos' }, () =>
        window.SGA_DB.run(`
          UPDATE productos SET
            nombre = ?, descripcion = ?, categoria_id = ?, proveedor_principal_id = ?,
            proveedor_alternativo_id = ?, unidad_medida = ?, costo = ?, precio_venta = ?,
            stock_minimo = ?, es_madre = ?, producto_madre_id = ?, precio_independiente = ?,
            unidad_compra = ?, unidades_por_paquete_compra = ?, unidad_venta = ?,
            precio_lista_por = ?, precio_lista_divisor = ?,
            fecha_modificacion = ?, sync_status = ?, updated_at = ?, activo = ?
          WHERE id = ?
        `,[
          prod.nombre, prod.descripcion, prod.categoria_id, prod.proveedor_principal_id,
          prod.proveedor_alternativo_id, prod.unidad_medida, prod.costo, prod.precio_venta,
          prod.stock_minimo, prod.es_madre, prod.producto_madre_id, prod.precio_independiente,
          prod.unidad_compra, prod.unidades_por_paquete_compra, prod.unidad_venta,
          prod.precio_lista_por, prod.precio_lista_divisor,
          prod.fecha_modificacion, prod.sync_status, prod.updated_at, prod.activo,
          prod.id
        ]));
      } else {
        window.SGA_DB.run(`
          INSERT INTO productos (
            id, nombre, descripcion, categoria_id, proveedor_principal_id,
            proveedor_alternativo_id, unidad_medida, costo, precio_venta,
            stock_minimo, es_madre, producto_madre_id, precio_independiente,
            unidad_compra, unidades_por_paquete_compra, unidad_venta,
            precio_lista_por, precio_lista_divisor,
            fecha_alta, fecha_modificacion, activo, sync_status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          prod.id, prod.nombre, prod.descripcion, prod.categoria_id, prod.proveedor_principal_id,
          prod.proveedor_alternativo_id, prod.unidad_medida, prod.costo, prod.precio_venta,
          prod.stock_minimo, prod.es_madre, prod.producto_madre_id, prod.precio_independiente,
          prod.unidad_compra, prod.unidades_por_paquete_compra, prod.unidad_venta,
          prod.precio_lista_por, prod.precio_lista_divisor,
          prod.fecha_alta, prod.fecha_modificacion, prod.activo, prod.sync_status, prod.updated_at
        ]);
        window.SGA_DB.registrarAltaPrecio(prod.id, 'alta_productos');
      }


      closeProductModal();
      loadProductos();
      alert('Producto guardado correctamente');
    } catch (error) {
      console.error('Error guardando producto:', error);
      alert('Error guardando producto: ' + error.message);
    }
  };


  const updateMadreSelector = () => {
    const cont = getElement('madre-selector-container');
    const selected = document.querySelector('input[name="product-type"]:checked')?.value;
    if (selected === 'hijo') {
      cont.classList.remove('hidden');
    } else {
      cont.classList.add('hidden');
    }
  };


  const populateMadres = () => {
    const madres = state.productos.filter(p => p.es_madre === 1 || p.es_madre === '1');
    const select = getElement('select-madre');
    if (!select) return;
    select.innerHTML = '<option value="">-- Seleccionar --</option>' + madres.map(m => `<option value="${m.id}">${m.nombre}</option>`).join('');
  };


  // ── EXPORT TEMPLATE ───────────────────────────────────────────────────────

  const downloadTemplate = () => {
    // col idx:  0  1  2  3  4  5  6  7  8   9  10  11  12  13  14  15  16  17  18
    // col ltr:  A  B  C  D  E  F  G  H  I   J   K   L   M   N   O   P   Q   R   S
    const headers = [
      'codigo_barras', 'nombre', 'costo', 'precio_venta',
      'stock_actual', 'stock_minimo', 'categoria', 'proveedor', 'codigo_sustituto_referencia',
      'unidad_compra', 'unidades_por_paquete_compra', 'unidad_venta',
      'precio_lista_por', 'precio_lista_divisor',
      'producto_madre_codigo', 'producto_madre_descripcion', 'proveedor_alternativo',
      'pedido_sugerido_cantidad', 'pedido_sugerido_unidad'
    ];

    const colFormats = {
      0:  { t: 's', z: '@' },
      1:  { t: 's', z: '@' },
      2:  { t: 'n', z: '#,##0.00' },
      3:  { t: 'n', z: '#,##0.00' },
      4:  { t: 'n', z: '0' },
      5:  { t: 'n', z: '0' },
      6:  { t: 's', z: '@' },
      7:  { t: 's', z: '@' },
      8:  { t: 's', z: '@' },
      9:  { t: 's', z: '@' },
      10: { t: 'n', z: '0' },
      11: { t: 's', z: '@' },
      12: { t: 's', z: '@' },
      13: { t: 'n', z: '0.##' },
      14: { t: 's', z: '@' },
      15: { t: 's', z: '@' },
      16: { t: 's', z: '@' },
      17: { t: 'n', z: '0' },
      18: { t: 's', z: '@' },
    };

    let dataRows;
    let filename;
    if (state.productos.length > 0) {
      // Single query: includes madre barcode/nombre (COALESCE self if no madre) + alt-provider name
      const sucursal_id = window.SGA_Auth.getCurrentUser()?.sucursal_id || '1';
      const exportRows = window.SGA_DB.query(`
        SELECT p.*,
          cb.codigo                               AS codigo_barras_principal,
          (SELECT GROUP_CONCAT(c2.codigo, ';')
           FROM codigos_barras c2
           WHERE c2.producto_id = p.id
           ORDER BY c2.es_principal DESC, c2.codigo ASC) AS todos_codigos_barras,
          cat.nombre                              AS categoria_nombre,
          prov.razon_social                       AS proveedor_nombre,
          alt_prov.razon_social                   AS proveedor_alternativo_nombre,
          COALESCE(st.cantidad, 0)                AS stock_actual,
          COALESCE(m.nombre, p.nombre)            AS madre_nombre,
          COALESCE(mc.codigo, cb.codigo, '')      AS madre_codigo,
          sust_ref_cb.codigo                      AS codigo_sustituto_referencia
        FROM productos p
        LEFT JOIN codigos_barras cb       ON cb.producto_id  = p.id    AND cb.es_principal = 1
        LEFT JOIN categorias cat          ON cat.id          = p.categoria_id
        LEFT JOIN proveedores prov        ON prov.id         = p.proveedor_principal_id
        LEFT JOIN proveedores alt_prov    ON alt_prov.id     = p.proveedor_alternativo_id
        LEFT JOIN stock st                ON st.producto_id  = p.id    AND st.sucursal_id = ?
        LEFT JOIN productos m             ON m.id            = p.producto_madre_id
        LEFT JOIN codigos_barras mc       ON mc.producto_id  = m.id    AND mc.es_principal = 1
        LEFT JOIN producto_sustitutos ps_ref ON ps_ref.producto_id = p.id AND ps_ref.referencia_id IS NOT NULL
        LEFT JOIN codigos_barras sust_ref_cb ON sust_ref_cb.producto_id = ps_ref.referencia_id AND sust_ref_cb.es_principal = 1
        ORDER BY p.nombre
      `, [sucursal_id]);

      dataRows = exportRows.map(p => [
        p.todos_codigos_barras || p.codigo_barras_principal || '',
        p.nombre || '',
        p.costo || 0,
        p.precio_venta || 0,
        p.stock_actual || 0,
        p.stock_minimo || 0,
        p.categoria_nombre || '',
        p.proveedor_nombre || '',
        p.codigo_sustituto_referencia || '',
        p.unidad_compra || 'Unidad',
        p.unidades_por_paquete_compra || 1,
        p.unidad_venta || 'Unidad',
        p.precio_lista_por || 'Por unidad de compra',
        p.precio_lista_divisor || 1,
        p.madre_codigo || '',
        p.madre_nombre || '',
        p.proveedor_alternativo_nombre || '',
        p.cant_pedido || 0,
        p.pedido_unidad || ''
      ]);
      filename = 'productos_exportados.xlsx';
    } else {
      dataRows = [['7790001234567', 'Coca Cola 500ml', 350, 550, 24, 6, 'Bebidas', 'Pepsico SA', '', 'Display', 32, 'Unidad', 'Por unidad_compra', 32, '', '', '', 2, 'Display']];
      filename = 'plantilla_productos.xlsx';
    }

    // Instruction row (row 2 in Excel) — guides user on dropdown columns
    const instrRow = Array(19).fill('');
    instrRow[9]  = "→ Ver hoja 'Opciones válidas'";   // J: unidad_compra
    instrRow[11] = "→ Ver hoja 'Opciones válidas'";   // L: unidad_venta
    instrRow[12] = "→ Ver hoja 'Opciones válidas'";   // M: precio_lista_por
    instrRow[18] = "→ Ver hoja 'Opciones válidas'";   // S: pedido_sugerido_unidad

    const ws = XLSX.utils.aoa_to_sheet([headers, instrRow, ...dataRows]);

    // Header cell notes pointing to the options sheet (works in SheetJS CE)
    const headerNotes = {
      J1: 'Valores válidos: ver hoja "Opciones válidas" columna A\n(Unidad, Bulto, Display, Caja, Pack, Bolsa, Kg, Lt, Docena)',
      L1: 'Valores válidos: ver hoja "Opciones válidas" columna B\n(Unidad, Kg, Lt, Por peso, Por fracción)',
      M1: 'Valores válidos: ver hoja "Opciones válidas" columna C\n(Por unidad de venta, Por unidad de compra, Por otra cantidad)',
      S1: 'Valores válidos: ver hoja "Opciones válidas" columna D\n(Unidad, Kg, Bulto cerrado, Pack, Display, Bolsa)',
    };
    Object.entries(headerNotes).forEach(([addr, text]) => {
      if (ws[addr]) ws[addr].c = [{ a: 'SGA', t: text }];
    });

    const range = XLSX.utils.decode_range(ws['!ref']);
    for (let row = 1; row <= range.e.r; row++) {
      Object.keys(colFormats).forEach(c => {
        const cell = ws[XLSX.utils.encode_cell({ r: row, c: Number(c) })];
        if (cell) { cell.t = colFormats[c].t; cell.z = colFormats[c].z; }
      });
    }

    // ── OPCIONES VÁLIDAS SHEET ─────────────────────────────────────────────
    const opcsName = 'Opciones válidas';
    const wsOpts = XLSX.utils.aoa_to_sheet([
      ['Unidad_compra',   'Unidad_venta',   'Precio_lista_por',        'Pedido_unidad'],
      ['Unidad',          'Unidad',          'Por unidad de venta',     'Unidad'],
      ['Bulto',           'Kg',              'Por unidad de compra',    'Kg'],
      ['Display',         'Lt',              'Por otra cantidad',       'Bulto cerrado'],
      ['Caja',            'Por peso',        '',                        'Pack'],
      ['Pack',            'Por fracción',    '',                        'Display'],
      ['Bolsa',           '',                '',                        'Bolsa'],
      ['Kg',              '',                '',                        ''],
      ['Lt',              '',                '',                        ''],
      ['Docena',          '',                '',                        ''],
    ]);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Productos');
    XLSX.utils.book_append_sheet(wb, wsOpts, opcsName);
    XLSX.writeFile(wb, filename);
  };

  // ── IMPORT EXCEL ──────────────────────────────────────────────────────────

  let importData = {
    workbook: null,
    worksheet: null,
    columns: [],
    rows: [],
    mapping: {}
  };

  const openImportModal = () => {
    resetImportModal();
    getElement('import-modal').classList.remove('hidden');
    getElement('modal-backdrop').classList.remove('hidden');
  };

  const hideImportModal = () => {
    getElement('import-modal').classList.add('hidden');
    getElement('modal-backdrop').classList.add('hidden');
  };

  const resetImportModal = () => {
    importData = { workbook: null, worksheet: null, columns: [], rows: [], mapping: {} };
    goToImportStep(1);
    getElement('file-preview').classList.add('hidden');
    getElement('file-name').textContent = '';
    getElement('preview-table').innerHTML = '';
    getElement('btn-import-next1').disabled = true;
    document.querySelectorAll('.mapping-select').forEach(s => {
      s.innerHTML = '<option value="">-- Seleccionar --</option>';
    });
    getElement('preview-count').textContent = '0';
    getElement('confirm-table').innerHTML = '';
    getElement('update-existing').checked = true;
    getElement('create-categories').checked = true;
    getElement('create-providers').checked = true;
    getElement('import-summary').innerHTML = '';
  };

  const handleFileSelect = (file) => {
    if (!file.name.match(/\.(xlsx|xls)$/i)) {
      alert('Por favor selecciona un archivo Excel (.xlsx o .xls)');
      return;
    }
    getElement('file-name').textContent = file.name;
    getElement('file-preview').classList.remove('hidden');
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        importData.workbook = XLSX.read(e.target.result, { type: 'array' });
        const sheetName = importData.workbook.SheetNames[0];
        importData.worksheet = importData.workbook.Sheets[sheetName];
        const jsonData = XLSX.utils.sheet_to_json(importData.worksheet, { header: 1 });
        if (jsonData.length < 2) {
          alert('El archivo debe tener al menos una fila de encabezados y una fila de datos');
          return;
        }
        importData.columns = jsonData[0].map(col => String(col || '').trim());
        const textCols = new Set(['codigo_barras', 'nombre', 'categoria', 'proveedor', 'codigo_sustituto_referencia']);
        const numCols  = new Set(['costo', 'precio_venta', 'stock_actual', 'stock_minimo']);
        importData.rows = jsonData.slice(1)
          .filter(row => row.some(cell => cell !== null && cell !== undefined && String(cell).trim() !== ''))
          .map(row => {
            const obj = {};
            importData.columns.forEach((col, idx) => {
              const val = row[idx] ?? '';
              if (textCols.has(col))     obj[col] = typeof val === 'number' ? String(Math.round(val)) : String(val).trim();
              else if (numCols.has(col)) obj[col] = parseFloat(val) || 0;
              else                       obj[col] = val;
            });
            return obj;
          });
        showFilePreview();
        getElement('btn-import-next1').disabled = false;
      } catch (error) {
        alert('Error al leer el archivo: ' + error.message);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const showFilePreview = () => {
    const table = getElement('preview-table');
    const previewRows = importData.rows.slice(0, 5);
    let html = '<thead><tr>';
    importData.columns.forEach(col => { html += '<th>' + col + '</th>'; });
    html += '</tr></thead><tbody>';
    previewRows.forEach(row => {
      html += '<tr>';
      importData.columns.forEach(col => { html += '<td>' + String(row[col] || '').substring(0, 50) + '</td>'; });
      html += '</tr>';
    });
    html += '</tbody>';
    table.innerHTML = html;
  };

  const goToImportStep = (step) => {
    if (step === 2) {
      setupColumnMapping();
    } else if (step === 3) {
      if (!validateMapping()) {
        alert('Debes mapear al menos los campos obligatorios: Codigo de barras y Nombre');
        return;
      }
      showPreview();
    }
    document.querySelectorAll('#import-modal .modal-step').forEach(s => s.classList.remove('active'));
    getElement('import-step' + step).classList.add('active');
  };

  const setupColumnMapping = () => {
    document.querySelectorAll('.mapping-select').forEach(select => {
      select.innerHTML = '<option value="">-- Seleccionar --</option>';
      importData.columns.forEach(col => { select.appendChild(new Option(col, col)); });
    });
    const autoMappings = {
      'codigo_barras': ['codigo', 'cod', 'barras', 'ean', 'codigo barras'],
      'nombre': ['nombre', 'descripcion', 'producto', 'articulo'],
      'costo': ['costo', 'precio costo', 'p.costo', 'costo unitario'],
      'precio_venta': ['precio', 'precio venta', 'p.venta', 'precio final', 'venta'],
      'stock_actual': ['stock', 'cantidad', 'existencia', 'inventario'],
      'stock_minimo': ['minimo', 'stock min', 'min', 'stock minimo'],
      'categoria': ['categoria', 'rubro', 'familia', 'tipo'],
      'proveedor': ['proveedor', 'prov', 'fabricante', 'marca'],
      'codigo_sustituto_referencia': ['sustituto referencia', 'cod sustituto ref', 'codigo sustituto referencia', 'referencia sustituto'],
      'unidad_compra': ['unidad compra', 'unidad_compra', 'compra'],
      'unidades_por_paquete_compra': ['unidades por paquete', 'uds paquete', 'uxb', 'u x b', 'unidades bulto'],
      'unidad_venta': ['unidad venta', 'unidad_venta', 'venta'],
      'precio_lista_por': ['precio lista por', 'precio_lista_por'],
      'precio_lista_divisor': ['divisor', 'precio_lista_divisor'],
      'producto_madre_codigo': ['producto madre codigo', 'madre codigo', 'cod madre', 'producto_madre_codigo'],
      'producto_madre_descripcion': ['producto madre descripcion', 'madre descripcion', 'producto_madre_descripcion'],
      'proveedor_alternativo': ['proveedor alternativo', 'prov alternativo', 'proveedor_alternativo'],
      'pedido_sugerido_cantidad': ['pedido sugerido cantidad', 'pedido cantidad', 'pedido_sugerido_cantidad', 'cant pedido'],
      'pedido_sugerido_unidad': ['pedido sugerido unidad', 'pedido unidad', 'pedido_sugerido_unidad', 'unidad pedido']
    };
    Object.keys(autoMappings).forEach(field => {
      const select = getElement('map-' + field);
      if (!select) return;
      for (const col of importData.columns) {
        if (autoMappings[field].some(kw => col.toLowerCase().includes(kw))) {
          select.value = col;
          break;
        }
      }
    });
  };

  const validateMapping = () => {
    return ['codigo_barras', 'nombre'].every(field => getElement('map-' + field)?.value);
  };

  const showPreview = () => {
    importData.mapping = {};
    document.querySelectorAll('.mapping-select').forEach(select => {
      const field = select.id.replace('map-', '');
      if (select.value) importData.mapping[field] = select.value;
    });
    const transformedRows = importData.rows.map(row => {
      const transformed = {};
      Object.keys(importData.mapping).forEach(field => {
        transformed[field] = row[importData.mapping[field]] || '';
      });
      return transformed;
    });
    getElement('preview-count').textContent = transformedRows.length;
    const previewRows = transformedRows.slice(0, 10);
    let html = '<thead><tr>';
    Object.keys(importData.mapping).forEach(field => {
      const label = field.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      html += '<th>' + label + '</th>';
    });
    html += '</tr></thead><tbody>';
    previewRows.forEach(row => {
      html += '<tr>';
      Object.keys(importData.mapping).forEach(field => {
        html += '<td>' + String(row[field] || '').substring(0, 30) + '</td>';
      });
      html += '</tr>';
    });
    html += '</tbody>';
    getElement('confirm-table').innerHTML = html;
  };

  // Dry-run: analyze rows against DB without writing anything.
  // Stores transformed filas in importData.filas for use by confirmImport.
  const performImport = () => {
    try {
      const currentUser = window.SGA_Auth.getCurrentUser();
      if (!currentUser || !currentUser.sucursal_id) {
        throw new Error('No se pudo determinar la sucursal actual');
      }

      const filas = importData.rows.map(row => {
        const transformed = {};
        Object.keys(importData.mapping).forEach(field => {
          transformed[field] = row[importData.mapping[field]] ?? '';
        });
        return transformed;
      });
      importData.filas = filas;
      importData.sucursal_id = currentUser.sucursal_id;

      const updateExisting = getElement('update-existing')?.checked !== false;
      const createCats     = getElement('create-categories')?.checked !== false;
      const createProvs    = getElement('create-providers')?.checked !== false;

      const summary = { nuevos: 0, actualizados: 0, ignoradas: 0,
        categoriasNuevas: [], proveedoresNuevos: [], sustitutos: 0 };
      const catSeen  = {};
      const provSeen = {};

      for (const fila of filas) {
        const codigo = String(fila.codigo_barras || '').trim();
        const nombre = String(fila.nombre || '').trim();

        if (!nombre && !codigo) { summary.ignoradas++; continue; }

        if (fila.categoria && createCats) {
          const key = fila.categoria.toLowerCase().trim();
          if (!catSeen[key]) {
            catSeen[key] = true;
            const exists = window.SGA_DB.query('SELECT id FROM categorias WHERE LOWER(nombre) = ?', [key]);
            if (!exists.length) summary.categoriasNuevas.push(fila.categoria.trim());
          }
        }

        if (fila.proveedor && createProvs) {
          const key = fila.proveedor.toLowerCase().trim();
          if (!provSeen[key]) {
            provSeen[key] = true;
            const exists = window.SGA_DB.query('SELECT id FROM proveedores WHERE LOWER(razon_social) = ?', [key]);
            if (!exists.length) summary.proveedoresNuevos.push(fila.proveedor.trim());
          }
        }

        let found = false;
        if (codigo) {
          const cb = window.SGA_DB.query('SELECT 1 FROM codigos_barras WHERE codigo = ?', [codigo]);
          if (cb.length) found = true;
        }
        if (!found && nombre) {
          const pn = window.SGA_DB.query('SELECT 1 FROM productos WHERE LOWER(nombre) = ?', [nombre.toLowerCase()]);
          if (pn.length) found = true;
        }

        if (found) {
          if (updateExisting) summary.actualizados++;
          else summary.ignoradas++;
        } else {
          summary.nuevos++;
        }

        if (String(fila.codigo_sustituto_referencia || '').trim()) summary.sustitutos++;
      }

      let html = '';
      html += '<div class="result-item result-success">📦 ' + summary.nuevos + ' producto' + (summary.nuevos !== 1 ? 's' : '') + ' nuevos a importar</div>';
      if (summary.actualizados > 0)
        html += '<div class="result-item result-success">🔄 ' + summary.actualizados + ' producto' + (summary.actualizados !== 1 ? 's' : '') + ' existentes a actualizar</div>';
      if (summary.categoriasNuevas.length > 0)
        html += '<div class="result-item result-info">🏷️ ' + summary.categoriasNuevas.length + ' categoría' + (summary.categoriasNuevas.length !== 1 ? 's' : '') + ' nueva' + (summary.categoriasNuevas.length !== 1 ? 's' : '') + ': ' + summary.categoriasNuevas.join(', ') + '</div>';
      if (summary.proveedoresNuevos.length > 0)
        html += '<div class="result-item result-info">🏢 ' + summary.proveedoresNuevos.length + ' proveedor' + (summary.proveedoresNuevos.length !== 1 ? 'es' : '') + ' nuevo' + (summary.proveedoresNuevos.length !== 1 ? 's' : '') + ': ' + summary.proveedoresNuevos.join(', ') + '</div>';
      if (summary.sustitutos > 0)
        html += '<div class="result-item result-info">🔗 ' + summary.sustitutos + ' sustituto' + (summary.sustitutos !== 1 ? 's' : '') + ' a vincular</div>';
      if (summary.ignoradas > 0)
        html += '<div class="result-item result-warning">⚠️ ' + summary.ignoradas + ' fila' + (summary.ignoradas !== 1 ? 's' : '') + ' omitida' + (summary.ignoradas !== 1 ? 's' : '') + ' (sin código de barras ni nombre)</div>';

      getElement('import-summary').innerHTML = html;
      goToImportStep(4);

    } catch (error) {
      console.error('❌ Analyze error:', error);
      alert('Error al analizar el archivo: ' + error.message);
    }
  };

  // Actually write to DB after user confirms in step 4
  const confirmImport = () => {
    const btn = getElement('btn-import-do-confirm');
    if (btn) { btn.disabled = true; btn.textContent = 'Guardando...'; }
    try {
      const results = importarDesdeExcel(importData.filas, importData.sucursal_id);
      console.log('✅ Import confirmed:', results);
      hideImportModal();
      loadProductos();

      if (results.preciosAjustados.length) {
        console.table(results.preciosAjustados);
        const maxLineas = 30;
        const lineas = results.preciosAjustados.slice(0, maxLineas).map(p =>
          `• ${p.nombre}: $${p.precio_anterior} → $${p.precio_nuevo}`
        );
        let msg = `⚠️ Se detectaron ${results.preciosAjustados.length} producto(s) con precio distinto al de su familia (misma madre). Se ajustaron todos al precio más alto:\n\n${lineas.join('\n')}`;
        if (results.preciosAjustados.length > maxLineas) {
          msg += `\n… y ${results.preciosAjustados.length - maxLineas} más (ver consola, tabla completa).`;
        }
        alert(msg);
      }

      if (results.sustitutosAvisos.length) {
        console.table(results.sustitutosAvisos);
        const maxAvisos = 30;
        let msg = `🔗 Sustitutos: ${results.sustitutosAvisos.length} aviso(s) al vincular las referencias:\n\n` +
          results.sustitutosAvisos.slice(0, maxAvisos).map(a => '• ' + a).join('\n');
        if (results.sustitutosAvisos.length > maxAvisos) {
          msg += `\n… y ${results.sustitutosAvisos.length - maxAvisos} más (ver consola).`;
        }
        alert(msg);
      }
    } catch (error) {
      window.SGA_DB.rollbackBatch();
      console.error('❌ Confirm error:', error);
      alert('Error al guardar: ' + error.message);
      if (btn) { btn.disabled = false; btn.textContent = '✓ Confirmar importación'; }
    }
  };

  // ── IMPORT ENGINE ─────────────────────────────────────────────────────────

  const importarDesdeExcel = (filas, sucursal_id) => {
    console.log('🔄 Importing', filas.length, 'rows for sucursal', sucursal_id);
    window.SGA_DB.beginBatch();
    const updateExisting  = getElement('update-existing')?.checked !== false;
    const createCats      = getElement('create-categories')?.checked !== false;
    const createProvs     = getElement('create-providers')?.checked !== false;

    const results = {
      importados: 0,
      actualizados: 0,
      categoriasCreadas: [],
      proveedoresCreados: [],
      sustitutosResueltos: 0,
      sustitutosPendientes: [],
      sustitutosAvisos: [],
      madresResueltas: 0,
      madresPendientes: [],
      preciosAjustados: [],
      errores: []
    };

    const madresTocadas = new Set();

    // Los vinculos de sustituto y de producto madre se juntan aca y se resuelven
    // al final, cuando ya existen todos los productos del archivo (ver segunda
    // pasada). Resolverlos dentro del bucle dependia del orden de las filas.
    const sustitutosPorResolver = [];
    const madresPorResolver     = [];

    const now = window.SGA_Utils.formatISODate(new Date());

    // Cache lookups to avoid repeated queries within the same import
    const catCache  = {};
    const provCache = {};

    const getOrCreateCategoria = (nombre) => {
      if (!nombre) return null;
      const key = nombre.toLowerCase().trim();
      if (catCache[key] !== undefined) return catCache[key];
      const rows = window.SGA_DB.query('SELECT id FROM categorias WHERE LOWER(nombre) = ?', [key]);
      if (rows.length) { catCache[key] = rows[0].id; return rows[0].id; }
      if (!createCats) { catCache[key] = null; return null; }
      const id = window.SGA_Utils.generateUUID();
      window.SGA_DB.run(
        'INSERT INTO categorias (id, nombre, sync_status, updated_at) VALUES (?, ?, ?, ?)',
        [id, nombre.trim(), 'pending', now]
      );
      catCache[key] = id;
      results.categoriasCreadas.push(nombre.trim());
      return id;
    };

    const getOrCreateProveedor = (nombre) => {
      if (!nombre) return null;
      const key = nombre.toLowerCase().trim();
      if (provCache[key] !== undefined) return provCache[key];
      const rows = window.SGA_DB.query(
        'SELECT id FROM proveedores WHERE LOWER(razon_social) = ? OR LOWER(COALESCE(alias,\'\')) = ? LIMIT 1',
        [key, key]
      );
      if (rows.length) { provCache[key] = rows[0].id; return rows[0].id; }
      if (!createProvs) { provCache[key] = null; return null; }
      const id = window.SGA_Utils.generateUUID();
      window.SGA_DB.run(
        'INSERT INTO proveedores (id, razon_social, activo, sync_status, updated_at) VALUES (?, ?, 1, ?, ?)',
        [id, nombre.trim(), 'pending', now]
      );
      provCache[key] = id;
      results.proveedoresCreados.push(nombre.trim());
      return id;
    };

    for (const fila of filas) {
      const codigo = String(fila.codigo_barras || '').trim();
      const nombre = String(fila.nombre || '').trim();

      if (!nombre && !codigo) continue;

      try {
        // m(key) = true only when the column was explicitly mapped
        const m = k => k in fila;

        // Resolve each optional field only if its column was mapped.
        // undefined = not mapped (skip); null/value = mapped (use it).
        const categoria_id  = m('categoria')    ? getOrCreateCategoria(fila.categoria)   : undefined;
        const proveedor_id  = m('proveedor')    ? getOrCreateProveedor(fila.proveedor)   : undefined;
        const costo         = m('costo')        ? (parseFloat(fila.costo)        || 0)   : undefined;
        const precio_venta  = m('precio_venta') ? (parseFloat(fila.precio_venta) || 0)   : undefined;
        const stock_actual  = m('stock_actual') ? (parseFloat(fila.stock_actual) || 0)   : undefined;
        const stock_minimo  = m('stock_minimo') ? (parseFloat(fila.stock_minimo) || 0)   : undefined;
        const unidad_compra = m('unidad_compra')
          ? String(fila.unidad_compra || 'Unidad').trim() : undefined;
        const uxpc = m('unidades_por_paquete_compra')
          ? (parseFloat(fila.unidades_por_paquete_compra) || 1) : undefined;
        const unidad_venta = m('unidad_venta')
          ? String(fila.unidad_venta || 'Unidad').trim() : undefined;
        const precio_lista_por = m('precio_lista_por')
          ? String(fila.precio_lista_por || 'Por unidad de compra').trim() : undefined;
        const precio_lista_divisor = m('precio_lista_divisor')
          ? (parseFloat(fila.precio_lista_divisor) || 1) : undefined;

        // Madre product (only if column was mapped)
        let nuevo_madre_id;  // undefined = don't touch; null = clear
        if (m('producto_madre_codigo')) {
          const madreCodStr = String(fila.producto_madre_codigo || '').trim();
          if (madreCodStr) {
            const mRow = window.SGA_DB.query(
              'SELECT producto_id FROM codigos_barras WHERE codigo = ?', [madreCodStr]
            );
            if (mRow.length) {
              nuevo_madre_id = mRow[0].producto_id;
            } else {
              // Todavia no existe: puede ser que su fila venga mas abajo en el
              // archivo. Se difiere a la segunda pasada y NO se toca la madre
              // actual — antes se escribia null aca, lo que ademas de perder el
              // vinculo del archivo borraba la madre que el producto ya tuviera.
              madresPorResolver.push({ producto_id, madreCod: madreCodStr, nombre });
            }
          } else {
            nuevo_madre_id = null;  // mapped but blank → clear madre
          }
          if (nuevo_madre_id) madresTocadas.add(nuevo_madre_id);
        }

        // Alt provider (only if column was mapped)
        const altProvNombre = m('proveedor_alternativo')
          ? String(fila.proveedor_alternativo || '').trim() : undefined;
        const proveedor_alternativo_id = altProvNombre !== undefined
          ? (altProvNombre ? getOrCreateProveedor(altProvNombre) : null) : undefined;

        // Pedido sugerido (only if columns were mapped)
        const cantPedido = m('pedido_sugerido_cantidad')
          ? (fila.pedido_sugerido_cantidad !== '' ? (parseFloat(fila.pedido_sugerido_cantidad) || 0) : null)
          : undefined;
        const pedidoUnidad = m('pedido_sugerido_unidad')
          ? (String(fila.pedido_sugerido_unidad || '').trim() || null) : undefined;

        // Split multiple barcodes (separator: ;)
        const codigos = codigo.split(';').map(c => c.trim()).filter(Boolean);
        const codigoPrincipal = codigos[0] || '';

        // Find existing product by any of its barcodes
        let producto_id = null;
        for (const cod of codigos) {
          const cb = window.SGA_DB.query('SELECT producto_id FROM codigos_barras WHERE codigo = ?', [cod]);
          if (cb.length) { producto_id = cb[0].producto_id; break; }
        }
        // Fallback: find by exact name
        if (!producto_id && nombre) {
          const pn = window.SGA_DB.query('SELECT id FROM productos WHERE LOWER(nombre) = ?', [nombre.toLowerCase()]);
          if (pn.length) producto_id = pn[0].id;
        }

        if (producto_id) {
          // UPDATE existing — only include fields that were mapped
          if (!updateExisting) continue;
          const setParts = [];
          const setVals  = [];
          if (nombre)                              { setParts.push('nombre = ?');                      setVals.push(nombre); }
          if (categoria_id !== undefined)          { setParts.push('categoria_id = ?');                setVals.push(categoria_id); }
          if (proveedor_id !== undefined)          { setParts.push('proveedor_principal_id = ?');      setVals.push(proveedor_id); }
          if (costo !== undefined)                 { setParts.push('costo = ?');                       setVals.push(costo); }
          if (precio_venta !== undefined)          { setParts.push('precio_venta = ?');                setVals.push(precio_venta); }
          if (stock_minimo !== undefined)          { setParts.push('stock_minimo = ?');                setVals.push(stock_minimo); }
          if (unidad_compra !== undefined)         { setParts.push('unidad_compra = ?');               setVals.push(unidad_compra); }
          if (uxpc !== undefined)                  { setParts.push('unidades_por_paquete_compra = ?'); setVals.push(uxpc); }
          if (unidad_venta !== undefined)          { setParts.push('unidad_venta = ?');                setVals.push(unidad_venta); }
          if (precio_lista_por !== undefined)      { setParts.push('precio_lista_por = ?');            setVals.push(precio_lista_por); }
          if (precio_lista_divisor !== undefined)  { setParts.push('precio_lista_divisor = ?');        setVals.push(precio_lista_divisor); }
          if (proveedor_alternativo_id !== undefined) { setParts.push('proveedor_alternativo_id = ?'); setVals.push(proveedor_alternativo_id); }
          if (cantPedido !== undefined)            { setParts.push('cant_pedido = ?');                 setVals.push(cantPedido); }
          if (pedidoUnidad !== undefined)          { setParts.push('pedido_unidad = ?');               setVals.push(pedidoUnidad); }
          if (nuevo_madre_id !== undefined)        { setParts.push('producto_madre_id = ?');           setVals.push(nuevo_madre_id); }
          if (setParts.length) {
            setVals.push(now, now, producto_id);
            window.SGA_DB.conOrigenCambio({ origen: 'importacion', detalle: 'Importación de productos' }, () =>
              window.SGA_DB.run(
                `UPDATE productos SET ${setParts.join(', ')}, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
                setVals
              ));
          }
          results.actualizados++;
        } else {
          // INSERT new — mandatory fields always set; optional fields only if mapped
          producto_id = window.SGA_Utils.generateUUID();
          const insertCols = [
            'id', 'nombre', 'es_madre', 'precio_independiente', 'unidad_medida', 'activo',
            'fecha_alta', 'fecha_modificacion', 'sync_status', 'updated_at'
          ];
          const insertVals = [producto_id, nombre, 0, 0, 'unidad', 1, now, now, 'pending', now];

          if (categoria_id !== undefined)          { insertCols.push('categoria_id');               insertVals.push(categoria_id); }
          if (proveedor_id !== undefined)          { insertCols.push('proveedor_principal_id');      insertVals.push(proveedor_id); }
          if (proveedor_alternativo_id !== undefined) { insertCols.push('proveedor_alternativo_id'); insertVals.push(proveedor_alternativo_id); }
          if (costo !== undefined)                 { insertCols.push('costo');                       insertVals.push(costo); }
          if (precio_venta !== undefined)          { insertCols.push('precio_venta');                insertVals.push(precio_venta); }
          if (stock_minimo !== undefined)          { insertCols.push('stock_minimo');                insertVals.push(stock_minimo); }
          if (unidad_compra !== undefined)         { insertCols.push('unidad_compra');               insertVals.push(unidad_compra); }
          if (uxpc !== undefined)                  { insertCols.push('unidades_por_paquete_compra'); insertVals.push(uxpc); }
          if (unidad_venta !== undefined)          { insertCols.push('unidad_venta');                insertVals.push(unidad_venta); }
          if (precio_lista_por !== undefined)      { insertCols.push('precio_lista_por');            insertVals.push(precio_lista_por); }
          if (precio_lista_divisor !== undefined)  { insertCols.push('precio_lista_divisor');        insertVals.push(precio_lista_divisor); }
          if (cantPedido !== undefined)            { insertCols.push('cant_pedido');                 insertVals.push(cantPedido); }
          if (pedidoUnidad !== undefined)          { insertCols.push('pedido_unidad');               insertVals.push(pedidoUnidad); }
          if (nuevo_madre_id !== undefined)        { insertCols.push('producto_madre_id');           insertVals.push(nuevo_madre_id); }

          window.SGA_DB.run(
            `INSERT INTO productos (${insertCols.join(', ')}) VALUES (${insertVals.map(() => '?').join(', ')})`,
            insertVals
          );
          window.SGA_DB.registrarAltaPrecio(producto_id, 'alta_importacion');
          results.importados++;
        }

        // Track family for later price-conflict resolution, even if this row
        // didn't map the madre column itself (product may already belong to one)
        if (precio_venta !== undefined && nuevo_madre_id === undefined) {
          const fam = window.SGA_DB.query(
            'SELECT es_madre, producto_madre_id FROM productos WHERE id = ?', [producto_id]
          );
          if (fam.length) {
            if (fam[0].producto_madre_id) madresTocadas.add(fam[0].producto_madre_id);
            else if (fam[0].es_madre === 1 || fam[0].es_madre === '1') madresTocadas.add(producto_id);
          }
        }

        // Upsert all barcodes (first = principal)
        codigos.forEach((cod, i) => {
          const existing = window.SGA_DB.query('SELECT id FROM codigos_barras WHERE codigo = ?', [cod]);
          if (!existing.length) {
            window.SGA_DB.run(
              'INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, ?)',
              [window.SGA_Utils.generateUUID(), producto_id, cod, i === 0 ? 1 : 0]
            );
          }
        });

        // Upsert stock — only if stock_actual was mapped
        if (stock_actual !== undefined) {
          // La importacion pone el stock en el valor de la planilla: un movimiento por la diferencia.
          // Una celda no numerica se saltea (antes se guardaba cualquier cosa).
          if (Number.isFinite(parseFloat(stock_actual))) {
            window.SGA_DB.setStockAbsoluto({
              productoId: producto_id, sucursalId: sucursal_id, cantidad: parseFloat(stock_actual),
              tipo: 'importacion', motivo: 'Importacion de productos',
            });
          }
        }

        // Sustituto referencia — se resuelve en la segunda pasada, despues del
        // bucle. Resolverlo aca dependia del orden de las filas: si la fila del
        // producto de referencia venia mas abajo, todavia no existia y el
        // vinculo se perdia sin aviso.
        const codSustRef = String(fila.codigo_sustituto_referencia || '').trim();
        if (codSustRef) sustitutosPorResolver.push({ producto_id, codSustRef, nombre });

      } catch (err) {
        results.errores.push(`${nombre || codigo}: ${err.message}`);
      }
    }

    // ── Segunda pasada: producto madre ───────────────────────────────────────
    // Igual que con los sustitutos: recien aca existen todos los productos del
    // archivo. Si aun asi no aparece, se deja la madre como estaba y se avisa,
    // en vez de borrarla.
    for (const md of madresPorResolver) {
      const mRow = window.SGA_DB.query(
        'SELECT producto_id FROM codigos_barras WHERE codigo = ?', [md.madreCod]
      );
      if (!mRow.length) {
        console.warn('Producto madre no encontrado:', md.madreCod, '—', md.nombre);
        results.madresPendientes.push(md.madreCod);
        continue;
      }
      const madreId = mRow[0].producto_id;
      if (madreId === md.producto_id) {
        console.warn('Producto madre auto-referencia ignorado:', md.madreCod);
        continue;
      }
      window.SGA_DB.run(
        `UPDATE productos SET producto_madre_id = ?, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [madreId, now, now, md.producto_id]
      );
      madresTocadas.add(madreId);
      results.madresResueltas++;
    }

    // ── Segunda pasada: vinculos de sustituto ────────────────────────────────
    // Recien aca existen TODOS los productos del archivo, asi que el orden de
    // las filas deja de importar. Antes esto se hacia dentro del bucle y los
    // productos listados por encima de su referencia quedaban sin agrupar: se
    // los seguia pidiendo por separado en las ordenes de compra.
    // Red de seguridad: el motor no deberia dejar nada inconsistente, pero si esta pasada llegara
    // a sumar duplicados, cadenas, ciclos o referencias inexistentes, se cancela TODA la importacion
    // (confirmImport hace rollback) en vez de guardar grupos rotos. Lo que ya estaba mal antes de
    // importar no cuenta: se compara contra el estado previo.
    const cuentaProblemas = (d) => ({
      duplicados: d.duplicados.length, inexistentes: d.inexistentes.length,
      cadenas: d.cadenas.length, ciclos: d.ciclos.length, sinFilaPropia: d.sinFilaPropia.length,
    });
    const problemasAntes = cuentaProblemas(GruposSustitutos.diagnosticar());
    const nombreDe = (id) => window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [id])[0]?.nombre || id;
    const refPedidaPorProducto = new Map();   // producto -> primera referencia pedida en el archivo

    for (const s of sustitutosPorResolver) {
      const refCb = window.SGA_DB.query(
        'SELECT producto_id FROM codigos_barras WHERE codigo = ?', [s.codSustRef]
      );
      if (!refCb.length) {
        console.warn('Producto de referencia no encontrado:', s.codSustRef);
        results.sustitutosPendientes.push(s.codSustRef);
        continue;
      }
      const referencia_id = refCb[0].producto_id;
      if (referencia_id === s.producto_id) {
        console.warn('Sustituto auto-referencia ignorado:', s.codSustRef);
        continue;
      }
      // El motor deja una sola fila por producto, le da su fila propia a la referencia (sin ella
      // su stock no cuenta en el grupo) y marca todo para sincronizar.
      // Un mismo producto con dos referencias distintas en el archivo: gana la ultima fila, pero
      // se avisa (puede ser un error del archivo).
      const yaPedida = refPedidaPorProducto.get(s.producto_id);
      if (yaPedida && yaPedida !== referencia_id) {
        results.sustitutosAvisos.push(`"${nombreDe(s.producto_id)}" aparece con dos referencias distintas en el archivo ("${nombreDe(yaPedida)}" y "${nombreDe(referencia_id)}"): quedó la última.`);
      }
      refPedidaPorProducto.set(s.producto_id, referencia_id);

      const r = GruposSustitutos.moverMiembro(s.producto_id, referencia_id);
      if (r.estado === 'ciclo_ignorado') {
        results.sustitutosAvisos.push(`Se ignoró "${nombreDe(s.producto_id)}" → "${nombreDe(referencia_id)}": esa referencia ya es miembro del grupo de "${nombreDe(s.producto_id)}" y se armaría un ciclo.`);
        continue;
      }
      if (r.estado === 'redirigida') {
        results.sustitutosAvisos.push(`"${nombreDe(referencia_id)}" ya pertenece a otro grupo: "${nombreDe(s.producto_id)}" se unió a la referencia real, "${nombreDe(r.refEfectiva)}".`);
      }
      if ((r.estado === 'ok' || r.estado === 'redirigida') && r.antes && r.antes !== s.producto_id && r.antes !== r.refEfectiva) {
        results.sustitutosAvisos.push(`"${nombreDe(s.producto_id)}" ya tenía otra referencia ("${nombreDe(r.antes)}"): se cambió a "${nombreDe(r.refEfectiva)}".`);
      }
      results.sustitutosResueltos++;
    }

    const problemasDespues = cuentaProblemas(GruposSustitutos.diagnosticar());
    const nuevos = Object.keys(problemasDespues).filter(k => problemasDespues[k] > problemasAntes[k]);
    if (nuevos.length) {
      throw new Error('La importación dejaría grupos de sustitutos inconsistentes (' + nuevos.join(', ') + '). No se guardó nada.');
    }

    // Resolve price conflicts within madre/hijo families touched by this import:
    // if siblings end up with different precio_venta, adopt the highest one for all.
    madresTocadas.forEach(madreId => {
      const familia = window.SGA_DB.query(
        'SELECT id, nombre, precio_venta FROM productos WHERE id = ? OR producto_madre_id = ?',
        [madreId, madreId]
      );
      const conPrecio = familia.filter(p => p.precio_venta !== null && p.precio_venta !== undefined);
      if (conPrecio.length < 2) return;
      const maxPrecio = Math.max(...conPrecio.map(p => p.precio_venta));
      conPrecio.forEach(p => {
        if (p.precio_venta !== maxPrecio) {
          window.SGA_DB.conOrigenCambio({ origen: 'importacion', detalle: 'Se unificó el precio de la familia al importar' }, () =>
            window.SGA_DB.run(
              `UPDATE productos SET precio_venta = ?, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
              [maxPrecio, now, now, p.id]
            ));
          results.preciosAjustados.push({
            nombre: p.nombre,
            precio_anterior: p.precio_venta,
            precio_nuevo: maxPrecio
          });
        }
      });
    });

    window.SGA_DB.commitBatch();

    // Refresh in-memory state
    state.productos = window.SGA_DB.query('SELECT * FROM productos ORDER BY nombre');

    return results;
  };

  // ── ADVANCED SEARCH MODAL ─────────────────────────────────────────────────

  const updateAdvancedBadge = () => {
    const f = state.filters;
    let count = 0;
    if (f.proveedor)        count++;
    if (f.tipo)             count++;
    if (f.precioMin != null) count++;
    if (f.precioMax != null) count++;
    if (f.costoMin  != null) count++;
    if (f.costoMax  != null) count++;
    if (f.margenMin != null) count++;
    if (f.margenMax != null) count++;
    if (f.stockMin  != null) count++;
    if (f.stockMax  != null) count++;
    if (f.soloBajoMinimo)   count++;

    const badge = getElement('adv-badge');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count;
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  };

  const openAdvancedModal = () => {
    // Populate proveedores select
    const sel = getElement('adv-proveedor');
    if (sel) {
      sel.innerHTML = '<option value="">Todos los proveedores</option>' +
        state.proveedores.map(p => `<option value="${p.id}" ${p.id === state.filters.proveedor ? 'selected' : ''}>${p.razon_social}</option>`).join('');
    }

    // Restore current filter values into inputs
    const set = (id, val) => { const el = getElement(id); if (el) el.value = val ?? ''; };
    const setChk = (id, val) => { const el = getElement(id); if (el) el.checked = !!val; };
    set('adv-tipo',       state.filters.tipo);
    set('adv-pausa',      state.filters.pausa);
    set('adv-precio-min', state.filters.precioMin ?? '');
    set('adv-precio-max', state.filters.precioMax ?? '');
    set('adv-costo-min',  state.filters.costoMin  ?? '');
    set('adv-costo-max',  state.filters.costoMax  ?? '');
    set('adv-margen-min', state.filters.margenMin ?? '');
    set('adv-margen-max', state.filters.margenMax ?? '');
    set('adv-stock-min',  state.filters.stockMin  ?? '');
    set('adv-stock-max',  state.filters.stockMax  ?? '');
    setChk('adv-solo-bajo-minimo', state.filters.soloBajoMinimo);

    getElement('advanced-search-modal').classList.remove('hidden');
    getElement('modal-backdrop').classList.remove('hidden');
  };

  const closeAdvancedModal = () => {
    getElement('advanced-search-modal').classList.add('hidden');
    getElement('modal-backdrop').classList.add('hidden');
  };

  const applyAdvancedFilters = () => {
    const num = (id) => { const v = getElement(id)?.value; return v !== '' && v != null ? parseFloat(v) : null; };
    state.filters.proveedor     = getElement('adv-proveedor')?.value || '';
    state.filters.tipo          = getElement('adv-tipo')?.value || '';
    state.filters.pausa         = getElement('adv-pausa')?.value || '';
    state.filters.precioMin     = num('adv-precio-min');
    state.filters.precioMax     = num('adv-precio-max');
    state.filters.costoMin      = num('adv-costo-min');
    state.filters.costoMax      = num('adv-costo-max');
    state.filters.margenMin     = num('adv-margen-min');
    state.filters.margenMax     = num('adv-margen-max');
    state.filters.stockMin      = num('adv-stock-min');
    state.filters.stockMax      = num('adv-stock-max');
    state.filters.soloBajoMinimo = getElement('adv-solo-bajo-minimo')?.checked || false;
    state.page = 1;
    closeAdvancedModal();
    updateAdvancedBadge();
    applyFilters();
  };

  const clearAdvancedFilters = () => {
    state.filters.proveedor = '';
    state.filters.tipo = '';
    state.filters.pausa = '';
    state.filters.precioMin = null;
    state.filters.precioMax = null;
    state.filters.costoMin  = null;
    state.filters.costoMax  = null;
    state.filters.margenMin = null;
    state.filters.margenMax = null;
    state.filters.stockMin  = null;
    state.filters.stockMax  = null;
    state.filters.soloBajoMinimo = false;
    ['adv-proveedor','adv-tipo','adv-pausa','adv-precio-min','adv-precio-max',
     'adv-costo-min','adv-costo-max','adv-margen-min','adv-margen-max',
     'adv-stock-min','adv-stock-max'].forEach(id => { const el = getElement(id); if (el) el.value = ''; });
    const chk = getElement('adv-solo-bajo-minimo');
    if (chk) chk.checked = false;
    state.page = 1;
    updateAdvancedBadge();
    applyFilters();
  };

  // ── SEARCH DROPDOWN (FIX 1) ──────────────────────────────────────────────

  let searchDropdownIndex = -1;

  const renderSearchDropdown = (q) => {
    const dropdown = getElement('search-dropdown');
    if (!dropdown) return;
    const llano = window.SGA_Utils.sinTildes;
    const buscado = llano(q);
    const results = Buscador.ordenar(state.productos.filter(p =>
      Buscador.coincide(p.nombre, q) ||
      llano(p.todos_codigos_barras || p.codigo_barras).includes(buscado)
    ), q).slice(0, 10);

    if (!results.length) { dropdown.classList.add('hidden'); return; }

    searchDropdownIndex = -1;
    dropdown.innerHTML = results.map((p, i) => `
      <div class="search-dropdown-item" data-index="${i}" data-nombre="${(p.nombre || '').replace(/"/g, '&quot;')}">
        ${p.nombre || ''}
        ${p.codigo_barras ? `<span class="item-code">${p.codigo_barras}</span>` : ''}
      </div>
    `).join('');
    dropdown.classList.remove('hidden');

    dropdown.querySelectorAll('.search-dropdown-item').forEach(item => {
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectSearchItem(item.dataset.nombre);
      });
    });
  };

  const closeSearchDropdown = () => {
    const dropdown = getElement('search-dropdown');
    if (dropdown) dropdown.classList.add('hidden');
    searchDropdownIndex = -1;
  };

  const selectSearchItem = (nombre) => {
    const input = getElement('search-productos');
    if (input) input.value = nombre;
    state.filters.query = nombre;
    state.page = 1;
    applyFilters();
    closeSearchDropdown();
  };

  const onSearchKeyDown = (e) => {
    const dropdown = getElement('search-dropdown');
    if (!dropdown || dropdown.classList.contains('hidden')) return;
    const items = dropdown.querySelectorAll('.search-dropdown-item');
    if (!items.length) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      searchDropdownIndex = Math.min(searchDropdownIndex + 1, items.length - 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      searchDropdownIndex = Math.max(searchDropdownIndex - 1, -1);
    } else if (e.key === 'Enter' && searchDropdownIndex >= 0) {
      e.preventDefault();
      selectSearchItem(items[searchDropdownIndex].dataset.nombre);
      return;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearchDropdown();
      return;
    } else {
      return;
    }
    items.forEach((item, i) => item.classList.toggle('active', i === searchDropdownIndex));
    if (searchDropdownIndex >= 0) items[searchDropdownIndex].scrollIntoView({ block: 'nearest' });
  };

  // ── COLUMN FILTERS (FIX 3) ────────────────────────────────────────────────

  let activeColFilterCol = null;

  const hasActiveColumnFilters = () => {
    const cf = state.columnFilters;
    return cf.codigo.value || cf.nombre.value ||
      cf.categoria.values.length > 0 ||
      cf.costo.min != null || cf.costo.max != null || cf.costo.exact != null ||
      cf.precio.min != null || cf.precio.max != null || cf.precio.exact != null ||
      cf.margen.min != null || cf.margen.max != null || cf.margen.exact != null ||
      cf.stock.min != null || cf.stock.max != null || cf.stock.exact != null ||
      cf.minimo.min != null || cf.minimo.max != null || cf.minimo.exact != null ||
      cf.madre.value || cf.estado.values.length > 0;
  };

  const updateLimpiarFiltrosBtn = () => {
    const btn = getElement('btn-limpiar-filtros');
    if (!btn) return;
    if (hasActiveColumnFilters() || state.filters.query) {
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  };

  const resetColumnFilters = () => {
    const cf = state.columnFilters;
    cf.codigo   = { type: 'contiene', value: '' };
    cf.nombre   = { type: 'contiene', value: '' };
    cf.categoria = { values: [] };
    cf.costo    = { mode: 'rango', exact: null, min: null, max: null };
    cf.precio   = { mode: 'rango', exact: null, min: null, max: null };
    cf.margen   = { mode: 'rango', exact: null, min: null, max: null };
    cf.stock    = { mode: 'rango', exact: null, min: null, max: null };
    cf.minimo   = { mode: 'rango', exact: null, min: null, max: null };
    cf.madre    = { type: 'contiene', value: '' };
    cf.estado   = { values: [] };
    updateColumnFilterIndicators();
    updateLimpiarFiltrosBtn();
    state.page = 1;
    applyFilters();
  };

  const updateColumnFilterIndicators = () => {
    document.querySelectorAll('.col-filter-icon').forEach(icon => {
      const col = icon.dataset.col;
      const cf = state.columnFilters[col];
      let active = false;
      if (cf) {
        if (cf.value)             active = true;
        if (cf.values && cf.values.length > 0) active = true;
        if (cf.exact != null)     active = true;
        if (cf.min   != null)     active = true;
        if (cf.max   != null)     active = true;
      }
      icon.classList.toggle('active', active);
    });
  };

  const openColumnFilter = (col, anchorEl) => {
    const dropdown = getElement('col-filter-dropdown');
    if (!dropdown) return;

    // If same col already open, close it
    if (activeColFilterCol === col && !dropdown.classList.contains('hidden')) {
      dropdown.classList.add('hidden');
      activeColFilterCol = null;
      return;
    }

    activeColFilterCol = col;
    dropdown.innerHTML = buildColumnFilterUI(col);
    dropdown.classList.remove('hidden');

    // Position below the icon
    const rect = anchorEl.getBoundingClientRect();
    dropdown.style.top  = (rect.bottom + 4) + 'px';
    dropdown.style.left = Math.min(rect.left, window.innerWidth - 270) + 'px';

    // Wire up type radios toggling visibility
    const typeRadios = dropdown.querySelectorAll('input[name="cft-mode"]');
    typeRadios.forEach(r => r.addEventListener('change', () => {
      const exactWrap = dropdown.querySelector('#cft-exact-wrap');
      const rangeWrap = dropdown.querySelector('#cft-range-wrap');
      if (exactWrap) exactWrap.style.display = r.value === 'exacto' ? '' : 'none';
      if (rangeWrap) rangeWrap.style.display = r.value === 'rango'  ? '' : 'none';
    }));

    dropdown.querySelector('#cft-apply')?.addEventListener('click', () => applyColumnFilter(col));
    dropdown.querySelector('#cft-clear')?.addEventListener('click', () => {
      clearSingleColumnFilter(col);
      dropdown.classList.add('hidden');
      activeColFilterCol = null;
    });
  };

  const buildColumnFilterUI = (col) => {
    const cf = state.columnFilters[col];

    if (col === 'codigo' || col === 'nombre' || col === 'madre') {
      const igualChecked    = cf.type === 'igual'    ? 'checked' : '';
      const contieneChecked = cf.type === 'contiene' ? 'checked' : '';
      return `
        <div class="col-filter-type">
          <label><input type="radio" name="cft-type" value="igual" ${igualChecked}> Es igual a</label>
          <label><input type="radio" name="cft-type" value="contiene" ${contieneChecked}> Contiene</label>
        </div>
        <input type="text" id="cft-text" value="${cf.value || ''}" placeholder="Texto...">
        <div class="col-filter-actions">
          <button id="cft-clear">Limpiar</button>
          <button id="cft-apply" class="btn-cf-apply">Aplicar</button>
        </div>`;
    }

    if (col === 'categoria') {
      const items = state.categorias.map(cat => {
        const checked = cf.values.includes(String(cat.id)) ? 'checked' : '';
        return `<label><input type="checkbox" value="${cat.id}" ${checked}> ${cat.nombre}</label>`;
      }).join('');
      return `
        <div style="font-size:12px;color:#666;margin-bottom:6px;">Categorías (vacío = todas)</div>
        <div class="col-filter-checklist" id="cft-checklist">${items}</div>
        <div class="col-filter-actions">
          <button id="cft-clear">Limpiar</button>
          <button id="cft-apply" class="btn-cf-apply">Aplicar</button>
        </div>`;
    }

    if (col === 'estado') {
      const act = cf.values.includes('1') ? 'checked' : '';
      const ina = cf.values.includes('0') ? 'checked' : '';
      return `
        <div style="font-size:12px;color:#666;margin-bottom:6px;">Estado (vacío = todos)</div>
        <div class="col-filter-checklist" id="cft-checklist">
          <label><input type="checkbox" value="1" ${act}> Activo</label>
          <label><input type="checkbox" value="0" ${ina}> Inactivo</label>
        </div>
        <div class="col-filter-actions">
          <button id="cft-clear">Limpiar</button>
          <button id="cft-apply" class="btn-cf-apply">Aplicar</button>
        </div>`;
    }

    // Numeric columns: costo, precio, margen, stock, minimo
    const exactoChecked = cf.mode === 'exacto' ? 'checked' : '';
    const rangoChecked  = cf.mode === 'rango'  ? 'checked' : '';
    const showExacto = cf.mode === 'exacto' ? '' : 'display:none';
    const showRango  = cf.mode === 'rango'  ? '' : 'display:none';
    return `
      <div class="col-filter-type">
        <label><input type="radio" name="cft-mode" value="exacto" ${exactoChecked}> Exacto</label>
        <label><input type="radio" name="cft-mode" value="rango"  ${rangoChecked}>  Rango</label>
      </div>
      <div id="cft-exact-wrap" style="${showExacto}">
        <input type="number" id="cft-exact" value="${cf.exact ?? ''}" placeholder="Número exacto" step="any">
      </div>
      <div id="cft-range-wrap" style="${showRango}">
        <div class="col-filter-range">
          <input type="number" id="cft-min" value="${cf.min ?? ''}" placeholder="Mín" step="any">
          <span>—</span>
          <input type="number" id="cft-max" value="${cf.max ?? ''}" placeholder="Máx" step="any">
        </div>
      </div>
      <div class="col-filter-actions">
        <button id="cft-clear">Limpiar</button>
        <button id="cft-apply" class="btn-cf-apply">Aplicar</button>
      </div>`;
  };

  const applyColumnFilter = (col) => {
    const dropdown = getElement('col-filter-dropdown');
    const cf = state.columnFilters[col];

    if (col === 'codigo' || col === 'nombre' || col === 'madre') {
      const typeEl = dropdown.querySelector('input[name="cft-type"]:checked');
      cf.type  = typeEl ? typeEl.value : 'contiene';
      cf.value = dropdown.querySelector('#cft-text')?.value.trim() || '';
    } else if (col === 'categoria' || col === 'estado') {
      const checkboxes = dropdown.querySelectorAll('#cft-checklist input[type="checkbox"]:checked');
      cf.values = Array.from(checkboxes).map(c => c.value);
    } else {
      // numeric
      const modeEl = dropdown.querySelector('input[name="cft-mode"]:checked');
      cf.mode = modeEl ? modeEl.value : 'rango';
      const exactVal = dropdown.querySelector('#cft-exact')?.value;
      cf.exact = exactVal !== '' && exactVal != null ? parseFloat(exactVal) : null;
      const minVal = dropdown.querySelector('#cft-min')?.value;
      const maxVal = dropdown.querySelector('#cft-max')?.value;
      cf.min = minVal !== '' && minVal != null ? parseFloat(minVal) : null;
      cf.max = maxVal !== '' && maxVal != null ? parseFloat(maxVal) : null;
    }

    dropdown.classList.add('hidden');
    activeColFilterCol = null;
    updateColumnFilterIndicators();
    updateLimpiarFiltrosBtn();
    state.page = 1;
    applyFilters();
  };

  const clearSingleColumnFilter = (col) => {
    const cf = state.columnFilters;
    if (col === 'codigo' || col === 'nombre' || col === 'madre') {
      cf[col] = { type: 'contiene', value: '' };
    } else if (col === 'categoria' || col === 'estado') {
      cf[col] = { values: [] };
    } else {
      cf[col] = { mode: 'rango', exact: null, min: null, max: null };
    }
    updateColumnFilterIndicators();
    updateLimpiarFiltrosBtn();
    state.page = 1;
    applyFilters();
  };

  // ── ASSIGN MADRE MODAL (FIX 5) ───────────────────────────────────────────

  const assignMadreState = {
    targetProductId: null,
    targetProductName: null,
    selectedProductId: null,
    selectedProductName: null,
    soloMadres: false,
    convertToMadre: false
  };

  const openAssignMadreModal = (productId) => {
    const product = state.productos.find(p => p.id === productId);
    if (!product) return;

    assignMadreState.targetProductId   = productId;
    assignMadreState.targetProductName = product.nombre;
    assignMadreState.selectedProductId = null;
    assignMadreState.selectedProductName = null;
    assignMadreState.soloMadres = false;
    assignMadreState.convertToMadre = false;

    const targetEl = getElement('assign-madre-target');
    if (targetEl) targetEl.textContent = `Asignar madre para: ${product.nombre}`;

    const searchEl = getElement('assign-madre-search');
    if (searchEl) searchEl.value = '';

    const dropdownEl = getElement('assign-madre-dropdown');
    if (dropdownEl) { dropdownEl.innerHTML = ''; dropdownEl.classList.add('hidden'); }

    const alertEl = getElement('assign-madre-alert');
    if (alertEl) alertEl.classList.add('hidden');

    const confirmBtn = getElement('btn-assign-madre-confirm');
    if (confirmBtn) confirmBtn.disabled = true;

    const soloMadresEl = getElement('assign-madre-solo-madres');
    if (soloMadresEl) soloMadresEl.checked = false;

    getElement('assign-madre-modal').classList.remove('hidden');
    getElement('modal-backdrop').classList.remove('hidden');
  };

  const closeAssignMadreModal = () => {
    getElement('assign-madre-modal').classList.add('hidden');
    getElement('modal-backdrop').classList.add('hidden');
  };

  const renderAssignMadreDropdown = (q) => {
    const dropdown = getElement('assign-madre-dropdown');
    if (!dropdown) return;
    const llano = window.SGA_Utils.sinTildes;
    const buscado = llano(q);
    const results = Buscador.ordenar(state.productos.filter(p => {
      if (p.id === assignMadreState.targetProductId) return false;
      if (assignMadreState.soloMadres && !(p.es_madre === 1 || p.es_madre === '1')) return false;
      return Buscador.coincide(p.nombre, q) ||
             llano(p.todos_codigos_barras || p.codigo_barras).includes(buscado);
    }), q).slice(0, 15);

    if (!results.length) { dropdown.classList.add('hidden'); return; }

    dropdown.innerHTML = results.map(p => {
      const esMadre = p.es_madre === 1 || p.es_madre === '1';
      return `<div class="assign-madre-item ${esMadre ? 'is-madre' : ''}" data-id="${p.id}" data-nombre="${(p.nombre || '').replace(/"/g, '&quot;')}">
        ${p.nombre || ''}${esMadre ? ' ★' : ''}
        ${p.codigo_barras ? `<span style="font-size:11px;color:#888;margin-left:6px">${p.codigo_barras}</span>` : ''}
      </div>`;
    }).join('');
    dropdown.classList.remove('hidden');

    dropdown.querySelectorAll('.assign-madre-item').forEach(item => {
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectAssignMadreProd(item.dataset.id, item.dataset.nombre);
      });
    });
  };

  const selectAssignMadreProd = (productId, productName) => {
    const product = state.productos.find(p => p.id === productId);
    if (!product) return;
    const esMadre = product.es_madre === 1 || product.es_madre === '1';
    const esHijo  = !!product.producto_madre_id;

    const searchEl = getElement('assign-madre-search');
    if (searchEl) searchEl.value = productName;
    getElement('assign-madre-dropdown').classList.add('hidden');

    const alertEl   = getElement('assign-madre-alert');
    const confirmBtn = getElement('btn-assign-madre-confirm');
    alertEl.classList.remove('hidden');
    assignMadreState.convertToMadre = false;

    if (esHijo) {
      const madreName = product.madre_nombre || '(desconocida)';
      alertEl.innerHTML = `<strong>${productName}</strong> es hijo de <strong>${madreName}</strong>. ¿Deseas asignar <strong>${madreName}</strong> como madre en su lugar?`;
      assignMadreState.selectedProductId   = product.producto_madre_id;
      assignMadreState.selectedProductName = madreName;
    } else if (!esMadre) {
      alertEl.innerHTML = `¿Convertir <strong>${productName}</strong> en producto madre?`;
      assignMadreState.selectedProductId   = productId;
      assignMadreState.selectedProductName = productName;
      assignMadreState.convertToMadre = true;
    } else {
      alertEl.classList.add('hidden');
      assignMadreState.selectedProductId   = productId;
      assignMadreState.selectedProductName = productName;
    }

    confirmBtn.disabled = false;
  };

  const confirmAssignMadre = () => {
    if (!assignMadreState.targetProductId || !assignMadreState.selectedProductId) return;
    try {
      const now = window.SGA_Utils.formatISODate(new Date());
      if (assignMadreState.convertToMadre) {
        window.SGA_DB.run(
          `UPDATE productos SET es_madre = 1, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
          [now, now, assignMadreState.selectedProductId]
        );
      }
      window.SGA_DB.run(
        `UPDATE productos SET producto_madre_id = ?, fecha_modificacion = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
        [assignMadreState.selectedProductId, now, now, assignMadreState.targetProductId]
      );
      closeAssignMadreModal();
      loadProductos();
    } catch (error) {
      alert('Error al asignar madre: ' + error.message);
    }
  };

  // ── FAMILIAS CON PRECIO DISTINTO (auditoría) ────────────────────────────────
  // Lista madres cuyos hijos tienen precio_venta distinto al de la madre.
  // "Corregir" abre el wizard de herencia YA EXISTENTE (familia.js) con la
  // familia completa — no escribe precios acá: el wizard decide, por fila,
  // qué hijo hereda costo/precio y aplica con el mismo motor que usa el resto
  // de la app (compras, editor de producto). Pedido del usuario (23/10/2026).
  const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
                                          .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const getFamiliasDesajustadas = () => {
    const rows = window.SGA_DB.query(`
      SELECT
        m.id AS madre_id, m.nombre AS madre_nombre, m.costo AS madre_costo, m.precio_venta AS madre_precio,
        h.id AS hijo_id, h.nombre AS hijo_nombre, h.costo AS hijo_costo, h.precio_venta AS hijo_precio
      FROM productos h
      JOIN productos m ON m.id = h.producto_madre_id
      WHERE h.activo = 1 AND m.activo = 1
        AND ROUND(h.precio_venta, 2) != ROUND(m.precio_venta, 2)
      ORDER BY m.nombre COLLATE NOCASE, h.nombre COLLATE NOCASE
    `);
    const porMadre = new Map();
    for (const r of rows) {
      if (!porMadre.has(r.madre_id)) {
        porMadre.set(r.madre_id, {
          id: r.madre_id, nombre: r.madre_nombre, costo: r.madre_costo, precio: r.madre_precio,
          hijos: [],
        });
      }
      porMadre.get(r.madre_id).hijos.push({
        id: r.hijo_id, nombre: r.hijo_nombre, costo: r.hijo_costo, precio: r.hijo_precio,
      });
    }
    return [...porMadre.values()];
  };

  const renderFamiliasDesajustadas = () => {
    const body = getElement('familias-desajustadas-body');
    if (!body) return;
    const familias = getFamiliasDesajustadas();

    if (!familias.length) {
      body.innerHTML = `<p style="color:#2e7d32;font-weight:600">✓ No hay familias con precio de venta distinto.</p>`;
      return;
    }

    const costoCell = (v) => state.puedeVerCostos
      ? formatCurrency(v || 0)
      : '<span title="Sin permiso para ver costos" style="color:#bbb">🔒</span>';

    // Cualquier fila (madre o un hijo cualquiera) puede ser la de precio
    // correcto -- no siempre es la madre (pedido del usuario, 23/10/2026: vio
    // un caso real donde los hijos tenían el precio bueno y la madre el
    // viejo). El radio por familia elige de cuál sale nuevoCosto/nuevoPrecio;
    // por default arranca en la madre (comportamiento de antes).
    body.innerHTML = `
      <p style="margin-bottom:14px;color:#555;font-size:13px">
        ${familias.length} familia${familias.length !== 1 ? 's' : ''} con al menos un hijo cuyo precio de venta no coincide con el de la madre.
        Elegí de qué fila sale el precio correcto antes de corregir.
      </p>
      ${familias.map(f => `
        <div style="border:1px solid #e0e0e0;border-radius:8px;margin-bottom:14px;overflow:hidden">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f5f9ff">
            <strong>👑 ${escHtml(f.nombre)}</strong>
            <button class="btn btn-small btn-primary" data-corregir-madre="${escHtml(f.id)}">Corregir familia</button>
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead><tr style="background:#fafafa">
              <th style="text-align:center;padding:6px 10px;font-size:11px;color:#777;text-transform:uppercase">Correcto</th>
              <th style="text-align:left;padding:6px 14px;font-size:11px;color:#777;text-transform:uppercase">Hijo</th>
              <th style="text-align:right;padding:6px 14px;font-size:11px;color:#777;text-transform:uppercase">Costo</th>
              <th style="text-align:right;padding:6px 14px;font-size:11px;color:#777;text-transform:uppercase">Precio Venta</th>
            </tr></thead>
            <tbody>
              <tr style="background:#fffde7">
                <td style="padding:6px 10px;text-align:center">
                  <input type="radio" name="fd-ref-${escHtml(f.id)}" value="${escHtml(f.id)}" checked>
                </td>
                <td style="padding:6px 14px">${escHtml(f.nombre)} <span style="font-size:10px;color:#f57f17">(madre)</span></td>
                <td style="padding:6px 14px;text-align:right">${costoCell(f.costo)}</td>
                <td style="padding:6px 14px;text-align:right;font-weight:600">${formatCurrency(f.precio || 0)}</td>
              </tr>
              ${f.hijos.map(h => `
                <tr>
                  <td style="padding:6px 10px;text-align:center">
                    <input type="radio" name="fd-ref-${escHtml(f.id)}" value="${escHtml(h.id)}">
                  </td>
                  <td style="padding:6px 14px">${escHtml(h.nombre)}</td>
                  <td style="padding:6px 14px;text-align:right">${costoCell(h.costo)}</td>
                  <td style="padding:6px 14px;text-align:right;font-weight:600;color:#c62828">${formatCurrency(h.precio || 0)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `).join('')}
    `;

    body.querySelectorAll('[data-corregir-madre]').forEach(btn => {
      btn.addEventListener('click', () => {
        const f = familias.find(x => x.id === btn.dataset.corregirMadre);
        if (!f) return;

        const refId = body.querySelector(`input[name="fd-ref-${f.id}"]:checked`)?.value || f.id;
        const ref = refId === f.id ? f : f.hijos.find(h => h.id === refId);
        if (!ref) return;
        const nuevoCosto  = parseFloat(ref.costo) || 0;
        const nuevoPrecio = parseFloat(ref.precio) || 0;

        // El wizard (showHerenciaModal, abierto con prodId=madre) SOLO
        // actualiza hijos -- nunca toca a la madre misma (por diseño: en su
        // uso normal, desde una compra o el editor, la madre YA quedó con el
        // precio correcto antes de abrirlo). Acá el usuario puede elegir
        // como referencia a un HIJO (su precio era el correcto, el de la
        // madre no, caso real reportado 23/10/2026) -- en ese caso hay que
        // corregir la madre a mano antes de abrir el wizard, o quedaría
        // desactualizada aunque todos los hijos ya coincidan entre sí.
        if (refId !== f.id) {
          const uppc = parseFloat((window.SGA_DB.query(
            `SELECT COALESCE(unidades_por_paquete_compra, 1) AS uppc FROM productos WHERE id=?`, [f.id]
          )[0] || {}).uppc) || 1;
          const ts = window.SGA_Utils.formatISODate(new Date());
          window.SGA_DB.conOrigenCambio({ origen: 'familias_desajustadas', detalle: 'Corrección masiva de familia' }, () =>
            window.SGA_DB.run(
              `UPDATE productos SET costo=?, costo_paquete=?, precio_venta=?, ultima_modificacion_precio=?,
                 sync_status='pending', updated_at=? WHERE id=?`,
              [nuevoCosto, window.SGA_Utils.roundMoney(nuevoCosto * uppc), nuevoPrecio, ts, ts, f.id]
            ));
        }

        // El wizard (.cv2-her-overlay, z-index 600) queda DEBAJO de este modal
        // (.modal, z-index 1000) si los dos están abiertos a la vez -- se
        // cierra este antes de abrirlo y se vuelve a abrir (ya actualizado)
        // cuando el wizard termina.
        closeFamiliasDesajustadasModal();
        Familia.showHerenciaModal({
          prodId: f.id,
          prodNombre: f.nombre,
          nuevoCosto,
          nuevoPrecio,
          onDone: () => { loadProductos(); openFamiliasDesajustadasModal(); },
        });
      });
    });
  };

  const openFamiliasDesajustadasModal = () => {
    renderFamiliasDesajustadas();
    getElement('familias-desajustadas-modal').classList.remove('hidden');
    getElement('modal-backdrop').classList.remove('hidden');
  };

  const closeFamiliasDesajustadasModal = () => {
    getElement('familias-desajustadas-modal').classList.add('hidden');
    getElement('modal-backdrop').classList.add('hidden');
  };

  // ── EVENTS ────────────────────────────────────────────────────────────────

  const setUpEvents = () => {
    // Sort column headers
    document.querySelectorAll('.productos-table thead th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const field = th.dataset.sort;
        if (state.sort.field === field) {
          state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sort.field = field;
          state.sort.dir = 'asc';
        }
        state.page = 1;
        applyFilters();
      });
    });

    // Row click → open edit (ignore clicks on action buttons)
    getElement('productos-tbody')?.addEventListener('click', (e) => {
      if (!state.puedeEditar) return; // solo lectura: sin permiso, el click no navega al editor
      if (e.target.closest('button')) return;
      const row = e.target.closest('tr[data-id]');
      if (row) openEditModal(row.dataset.id);
    });

    // Advanced search modal
    getElement('btn-busqueda-avanzada')?.addEventListener('click', (e) => {
      e.preventDefault();
      openAdvancedModal();
    });
    getElement('btn-adv-close')?.addEventListener('click', closeAdvancedModal);
    getElement('btn-adv-apply')?.addEventListener('click', applyAdvancedFilters);
    getElement('btn-adv-clear')?.addEventListener('click', clearAdvancedFilters);

    // Edit modal buttons
    getElement('btn-close-edit')?.addEventListener('click', closeEditModal);
    getElement('btn-edit-cancel')?.addEventListener('click', closeEditModal);
    getElement('btn-edit-save')?.addEventListener('click', saveEditModal);

    // Sin permiso de edición: ocultar altas/importación masiva (solo lectura)
    if (!state.puedeEditar) {
      getElement('btn-nuevo-producto')?.classList.add('hidden');
      getElement('btn-importar-excel')?.classList.add('hidden');
      getElement('btn-descargar-plantilla')?.classList.add('hidden');
    }

    // Permiso aparte de can_editar_productos a propósito (ver auth.js): en
    // Admin-POS siempre disponible (ADMIN_MODE), en el POS requiere que el
    // dueño lo habilite puntualmente, aunque la cajera ya pueda editar
    // productos sueltos.
    if (!(window.ADMIN_MODE || window.SGA_Permisos?.can('can_familias_desajustadas'))) {
      getElement('btn-familias-desajustadas')?.classList.add('hidden');
    }

    getElement('btn-familias-desajustadas')?.addEventListener('click', openFamiliasDesajustadasModal);
    getElement('btn-close-familias-desajustadas')?.addEventListener('click', closeFamiliasDesajustadasModal);
    getElement('btn-familias-desajustadas-cerrar')?.addEventListener('click', closeFamiliasDesajustadasModal);

    getElement('btn-descargar-plantilla')?.addEventListener('click', downloadTemplate);
    getElement('btn-nuevo-producto')?.addEventListener('click', () => {
      // Al crear uno nuevo se vuelve a la lista completa: si se conservara el
      // filtro anterior, el producto recien creado podria no aparecer.
      olvidarFiltros();
      window.location.hash = '#editor-producto/new';
    });
    getElement('btn-importar-excel')?.addEventListener('click', () => openImportModal());
    getElement('btn-bajo-minimo')?.addEventListener('click', () => {
      // Clear all filters and show only below-minimum products
      state.filters.query = '';
      const searchEl = getElement('search-productos');
      if (searchEl) searchEl.value = '';
      resetColumnFilters();
      clearAdvancedFilters();
      const bajos = state.productos.filter(p => {
        const stock = p.stock_actual != null ? p.stock_actual : 0;
        return stock < (p.stock_minimo || 0);
      });
      state.totalPages = Math.max(1, Math.ceil(bajos.length / state.perPage));
      state.page = 1;
      renderProductosTable(bajos.slice(0, state.perPage), bajos.length);
    });


    getElement('btn-prev-page')?.addEventListener('click', () => {
      if (state.page > 1) {
        state.page -= 1;
        applyFilters();
      }
    });


    getElement('btn-next-page')?.addEventListener('click', () => {
      if (state.page < state.totalPages) {
        state.page += 1;
        applyFilters();
      }
    });


    // FIX 1: Search bar with predictive dropdown
    const searchInput = getElement('search-productos');
    if (searchInput) {
      searchInput.addEventListener('input', window.SGA_Utils.debounce((e) => {
        state.filters.query = e.target.value;
        state.page = 1;
        applyFilters();
        const q = e.target.value.trim();
        if (q.length >= 2) {
          renderSearchDropdown(q);
        } else {
          closeSearchDropdown();
        }
      }, 250));
      searchInput.addEventListener('keydown', onSearchKeyDown);
      searchInput.addEventListener('blur', () => {
        setTimeout(closeSearchDropdown, 150);
      });
    }

    // FIX 3: Column filter icons
    document.querySelectorAll('.col-filter-icon').forEach(icon => {
      icon.addEventListener('click', (e) => {
        e.stopPropagation();
        const col = icon.dataset.col;
        openColumnFilter(col, icon);
      });
    });

    // Close column filter on outside click
    _docClick = (e) => {
      const dropdown = getElement('col-filter-dropdown');
      if (dropdown && !dropdown.contains(e.target)) {
        dropdown.classList.add('hidden');
      }
    };
    document.addEventListener('click', _docClick);

    // Limpiar filtros button
    getElement('btn-limpiar-filtros')?.addEventListener('click', () => {
      state.filters.query = '';
      const searchEl = getElement('search-productos');
      if (searchEl) searchEl.value = '';
      resetColumnFilters();
      clearAdvancedFilters();
      updateLimpiarFiltrosBtn();
    });


    getElement('product-costo')?.addEventListener('input', calculateMargin);
    getElement('product-precio')?.addEventListener('input', calculateMargin);


    document.querySelectorAll('input[name="product-type"]').forEach(radio => {
      radio.addEventListener('change', () => {
        updateMadreSelector();
        populateMadres();
      });
    });


    getElement('btn-close-detail')?.addEventListener('click', () => getElement('detail-panel')?.classList.add('hidden'));


    getElement('product-modal').querySelector('.btn-close')?.addEventListener('click', closeProductModal);


    getElement('btn-next-step1')?.addEventListener('click', () => goToStep(2));
    getElement('btn-prev-step2')?.addEventListener('click', () => goToStep(1));
    getElement('btn-next-step2')?.addEventListener('click', () => goToStep(3));

    // Presentación comercial — reactive fields
    getElement('product-unidad-compra')?.addEventListener('change', updatePresFields);
    getElement('product-unidades-paquete-compra')?.addEventListener('input', updatePresFields);
    getElement('product-unidad-venta')?.addEventListener('change', updatePresFields);
    getElement('btn-prev-step3')?.addEventListener('click', () => goToStep(2));
    getElement('btn-next-step3')?.addEventListener('click', () => goToStep(4));
    getElement('btn-prev-step4')?.addEventListener('click', () => goToStep(3));
    getElement('btn-next-step4')?.addEventListener('click', () => goToStep(5));


    getElement('btn-add-barcode')?.addEventListener('click', () => {
      const text = getElement('barcode-input')?.value.trim();
      if (!text) return;
      if (!state.barcodes.includes(text)) {
        state.barcodes.push(text);
      }
      getElement('barcodes-list').innerHTML = state.barcodes.map(c => `<div>${c}</div>`).join('');
      getElement('barcode-input').value = '';
      getElement('barcode-input').focus();
    });


    getElement('btn-add-sustituto')?.addEventListener('click', () => {
      const select = getElement('select-sustituto');
      const selected = select?.value;
      if (!selected || state.substitutes.includes(selected)) return;
      const item = state.productos.find(p => p.id === selected);
      if (!item) return;
      state.substitutes.push(selected);
      getElement('sustitutos-list').innerHTML = state.substitutes.map(id => {
        const p = state.productos.find(item => item.id === id);
        return `<div>${p ? p.nombre : id}</div>`;
      }).join('');
    });


    getElement('btn-save-producto')?.addEventListener('click', saveProduct);
    getElement('btn-family-cancel')?.addEventListener('click', () => getElement('family-modal').classList.add('hidden'));
    getElement('btn-family-confirm')?.addEventListener('click', () => getElement('family-modal').classList.add('hidden'));

    // FIX 5: Assign madre modal
    getElement('btn-close-assign-madre')?.addEventListener('click', closeAssignMadreModal);
    getElement('btn-assign-madre-cancel')?.addEventListener('click', closeAssignMadreModal);
    getElement('btn-assign-madre-confirm')?.addEventListener('click', confirmAssignMadre);
    getElement('assign-madre-solo-madres')?.addEventListener('change', () => {
      assignMadreState.soloMadres = getElement('assign-madre-solo-madres').checked;
      const q = getElement('assign-madre-search').value.trim();
      if (q.length >= 2) renderAssignMadreDropdown(q);
    });
    getElement('assign-madre-search')?.addEventListener('input', (e) => {
      const q = e.target.value.trim();
      if (q.length >= 2) renderAssignMadreDropdown(q);
      else getElement('assign-madre-dropdown').classList.add('hidden');
    });


    // Close modal when clicking backdrop area; a very simple implementation
    document.querySelectorAll('.modal').forEach(modal => {
      modal.addEventListener('click', (event) => {
        if (event.target === modal) {
          modal.classList.add('hidden');
        }
      });
    });

    // Import modal events
    getElement('import-modal')?.querySelector('.btn-close')?.addEventListener('click', hideImportModal);
    getElement('btn-import-cancel')?.addEventListener('click', hideImportModal);
    getElement('btn-import-do-confirm')?.addEventListener('click', confirmImport);
    getElement('modal-backdrop')?.addEventListener('click', (e) => {
      if (e.target === getElement('modal-backdrop')) hideImportModal();
    });

    const dropZone = getElement('file-drop-zone');
    const fileInput = getElement('file-input');
    if (dropZone && fileInput) {
      dropZone.addEventListener('click', () => fileInput.click());
      dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
      dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        if (e.dataTransfer.files.length > 0) handleFileSelect(e.dataTransfer.files[0]);
      });
      fileInput.addEventListener('change', (e) => {
        if (e.target.files.length > 0) handleFileSelect(e.target.files[0]);
      });
    }

    getElement('btn-import-next1')?.addEventListener('click', () => goToImportStep(2));
    getElement('btn-import-prev2')?.addEventListener('click', () => goToImportStep(1));
    getElement('btn-import-next2')?.addEventListener('click', () => goToImportStep(3));
    getElement('btn-import-prev3')?.addEventListener('click', () => goToImportStep(2));
    getElement('btn-import-confirm')?.addEventListener('click', performImport);
  };


  // ── STOCK DISPONIBLE (group-aware) ────────────────────────────────────────

  // La formula del stock de un grupo vive en el motor (grupos_sustitutos.js): una sola para todas
  // las pantallas.
  const getStockDisponible = (productoId, sucursalId) =>
    GruposSustitutos.stockDelGrupo(productoId, sucursalId);

  const runMigrations = () => {
    const existingColumns = (table) => {
      const rows = window.SGA_DB.query(`PRAGMA table_info(${table})`);
      return new Set(rows.map(r => r.name));
    };

    const colsProductos = existingColumns('productos');
    const colsSustitutos = existingColumns('producto_sustitutos');

    const addCol = (table, col, def, existing) => {
      if (!existing.has(col)) {
        window.SGA_DB.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    };

    addCol('productos', 'unidad_compra', "TEXT DEFAULT 'Unidad'", colsProductos);
    addCol('productos', 'unidades_por_paquete_compra', 'REAL DEFAULT 1', colsProductos);
    addCol('productos', 'unidad_venta', "TEXT DEFAULT 'Unidad'", colsProductos);
    addCol('productos', 'precio_lista_por', "TEXT DEFAULT 'Por unidad de compra'", colsProductos);
    addCol('productos', 'precio_lista_divisor', 'REAL DEFAULT 1', colsProductos);
    addCol('productos', 'costo_paquete', 'REAL DEFAULT 0', colsProductos);
    addCol('productos', 'es_oferta', 'INTEGER DEFAULT 0', colsProductos);
    addCol('productos', 'oferta_desde', 'TEXT', colsProductos);
    addCol('productos', 'oferta_hasta', 'TEXT', colsProductos);
    addCol('producto_sustitutos', 'referencia_id', 'TEXT', colsSustitutos);
  };

  // Listener a nivel document: se guarda para poder removerlo en destroy(). Sin
  // eso, cada navegacion a Productos dejaba otro escuchando.
  let _docClick = null;

  const destroy = () => {
    if (_docClick) { document.removeEventListener('click', _docClick); _docClick = null; }
  };

  const init = () => {
    // FIX 2: Clear any selected product state when returning to the list
    state.editingProduct = null;
    const detailPanel = getElement('detail-panel');
    if (detailPanel) detailPanel.classList.add('hidden');

    // Permisos — ver auth.js (can_editar_productos / can_ver_costos).
    // admin-pos siempre tiene acceso total, igual que decide isRouteAllowed()
    // en app.js para la ruta en sí.
    const perm = window.SGA_Permisos;
    state.puedeEditar    = !!(window.ADMIN_MODE || perm.can('can_editar_productos'));
    state.puedeVerCostos = !!(window.ADMIN_MODE || perm.can('can_ver_costos'));
    // Eliminar producto: a diferencia de editar, NO es delegable por permiso
    // granular — es una acción destructiva que el dueño pidió reservar
    // exclusivamente a Admin-POS, sin excepción, para que ningún cajero la
    // tenga "a mano" aunque tenga can_editar_productos habilitado.
    state.puedeEliminar  = !!window.ADMIN_MODE;

    runMigrations();
    setUpEvents();
    loadCategorias();
    loadProveedores();
    // Antes de loadProductos, que termina en applyFilters(): asi la lista se
    // dibuja una sola vez y ya filtrada.
    restaurarFiltros();
    loadProductos();
    updateLimpiarFiltrosBtn();
    updateMadreSelector();
    populateMadres();
    console.log('Productos module initialized');
  };


  return {
    init,
    destroy,
    loadProductos,
    getStockDisponible,
    importarDesdeExcel,   // expuesta para los tests e2e (el flujo normal pasa por confirmImport)
  };
})();


window.SGA_Productos = Productos;
export default Productos;

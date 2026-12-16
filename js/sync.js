/**
 * sync.js — Sincronización bidireccional con Firebase Firestore
 *
 * PUSH (POS → Firestore):
 *   Registros con sync_status = 'pending' se envían a Firestore apenas se completa
 *   la acción que los generó (venta, compra, gasto, movimiento de caja), y además
 *   cada 5 min como respaldo (por si algún flujo no dispara el push puntual).
 *
 * PULL (Firestore → SQLite):
 *   Registros escritos desde el panel admin (con _pulled: false) se aplican
 *   al SQLite local cada 5 min automáticamente y se marcan _pulled: true en Firestore.
 *
 * ADMIN-POS (panel de administración):
 *   Sincroniza solo (pull + push en un mismo ciclo, "⬇⬆ Sincronizar" o
 *   automático cada 5 min, igual cadencia que el POS) desde 16/9/2026 —
 *   antes pull y push eran dos botones separados y manuales, así que un
 *   cambio hecho en Admin-POS podía quedar horas sin subir, ampliando la
 *   ventana en la que un pull entrante chocaba contra él (ver guarda
 *   anti-pisada más abajo) y se perdía en silencio.
 *   El pull de admin-pos trae por fecha (_synced_at > cursor), no por
 *   _pulled como el del POS — journal aparte por colección
 *   (admin_monitor_sync_at:<tabla> en localStorage).
 *   BUG del 16 al 18/9/2026: syncNow() en modo admin quedó llamando SOLO al
 *   pull (syncMonitoringData) — el push (pushToPos) se quedó sin ningún
 *   llamador automático dos días enteros, aunque el comentario de acá
 *   arriba y el botón ya decían "pull + push". Cualquier cambio de Admin-POS
 *   quedaba 'pending' local para siempre, sin llegar nunca al POS. Ver
 *   CLAUDE.md y tests/e2e/test_sync_admin_push_wired.py.
 *
 * GUARDA ANTI-PISADA Y SU RIESGO (fix 16/9/2026):
 *   Si al aplicar un documento entrante la copia local tiene un cambio
 *   propio sin subir, se descarta ese documento (gana lo local, que sale en
 *   el próximo push) — pero antes el cursor/marca de "ya lo traje" avanzaba
 *   igual, así que ese documento quedaba perdido para siempre en vez de
 *   reintentarse. Ahora ultimoSkipPorPendiente (seteado por
 *   tienePendienteLocal) hace que ni el cursor de syncMonitoringData ni el
 *   _pulled de pullFromFirestore avancen sobre un documento descartado —
 *   se vuelve a pedir en el próximo ciclo hasta que el cambio local se suba.
 *
 * USUARIOS: sincroniza igual que el resto (login/permisos), pero el login en sí
 *   siempre valida contra la base LOCAL — un dispositivo nuevo sin ningún usuario
 *   local todavía no puede loguearse para disparar ningún pull. Para arrancar un
 *   dispositivo desde cero hace falta restaurar un backup (botón 💾) primero.
 *
 * El POS se autentica en Firebase de forma anónima (sin login visible al cajero).
 * Si no hay internet o Firebase no está configurado, falla silenciosamente.
 */

(function() {
  'use strict';

  let firestoreDb = null;
  let syncIntervalId = null;
  let initialized = false;
  let lastSyncAt = null;

  // Seteado por tienePendienteLocal() cuando descarta un documento entrante
  // porque la copia local todavia tiene un cambio propio sin subir. Los dos
  // loops de pull (syncMonitoringData / pullFromFirestore) lo leen justo
  // despues de cada applyFn() para decidir si avanzan el cursor / marcan
  // _pulled: true, o si dejan el documento "sin resolver" para reintentarlo
  // en el proximo ciclo -- sin esto, un documento descartado por choque se
  // daba por "entregado" igual y se perdia para siempre (ver fix 16/9/2026).
  let ultimoSkipPorPendiente = false;

  const PULL_INTERVAL_MS  = 5 * 60 * 1000;  // 5 min — pull/push automático (POS y admin-pos)
  const BATCH_LIMIT = 50;

  // ─── PUSH: tablas SQLite → Firestore ─────────────────────────────────────────

  const SYNC_SOURCES = [
    { table: 'usuarios',          collection: 'usuarios',          pk: 'id',   denormalize: null },
    { table: 'producto_codigo_proveedor', collection: 'producto_codigo_proveedor', pk: null,
      compositeKey: ['proveedor_id', 'codigo'], denormalize: null },
    { table: 'ventas',            collection: 'ventas',            pk: 'id',   denormalize: denormalizeVenta },
    { table: 'sesiones_caja',     collection: 'sesiones_caja',     pk: 'id',   denormalize: null },
    { table: 'egresos_caja',      collection: 'egresos_caja',      pk: 'id',   denormalize: null },
    { table: 'ingresos_caja',     collection: 'ingresos_caja',     pk: 'id',   denormalize: null },
    { table: 'gastos',            collection: 'gastos',            pk: 'id',   denormalize: denormalizeGasto },
    { table: 'compras',           collection: 'compras',           pk: 'id',   denormalize: denormalizeCompra },
    // Los remitos viajan con sus items adentro, igual que compras y ordenes:
    // remito_items no tiene sync_status propio.
    { table: 'remitos',           collection: 'remitos',           pk: 'id',   denormalize: denormalizeRemito },
    { table: 'devoluciones',      collection: 'devoluciones',      pk: 'id',   denormalize: denormalizeDevolucion },
    // stock_ajustes es el historial de movimientos: lo escriben roturas,
    // vencimientos, consumo interno, los ajustes y las devoluciones del POS.
    { table: 'stock_ajustes',     collection: 'stock_ajustes',     pk: 'id',   denormalize: null },
    { table: 'gastos_pagos',      collection: 'gastos_pagos',      pk: 'id',   denormalize: null },
    // Clave propia: system_config se indexa por 'key' y flujo_liquidar por fecha.
    { table: 'system_config',     collection: 'system_config',     pk: 'key',  denormalize: null },
    { table: 'flujo_forecast',    collection: 'flujo_forecast',    pk: 'id',   denormalize: null },
    { table: 'flujo_liquidar',    collection: 'flujo_liquidar',    pk: 'fecha', denormalize: null },
    { table: 'flujo_pagos_prov',  collection: 'flujo_pagos_prov',  pk: 'id',   denormalize: null },
    { table: 'ordenes_compra',    collection: 'ordenes_compra',    pk: 'id',   denormalize: denormalizeOrden },
    { table: 'pagos_proveedores', collection: 'pagos_proveedores', pk: 'id',   denormalize: denormalizePagoProveedor },
    // 'stock' sigue subiendo (útil como foto para el bootstrap de un dispositivo nuevo,
    // ver ESSENTIAL_COLLECTIONS más abajo) pero YA NADIE LA APLICA en el ciclo continuo —
    // ver PULL_SOURCES/MONITOR_SOURCES. Lo que de verdad mueve el stock entre compus, sin
    // que el último que escribe pise al otro, es 'stock_movimientos' (etapa 2 del ledger,
    // 20/9/2026): cada fila es un hecho con id propio que nunca se pisa (INSERT OR IGNORE
    // en el receptor) — sumar todos los movimientos da siempre el mismo total sin importar
    // el orden en que lleguen desde cada compu.
    { table: 'stock',             collection: 'stock',             pk: null,   compositeKey: ['producto_id', 'sucursal_id'], denormalize: denormalizeStock },
    // adminPushWhereExtra (solo lo usa syncAdminSource, el push desde Admin-POS): el POS del
    // local es la fuente autoritativa del ANCLA del ledger de cada producto — el movimiento
    // con id DETERMINISTICO 'saldo_inicial:<producto>:<sucursal>' que crea backfillSaldoInicial
    // en db.js (filtra por el ID, NO por tipo='saldo_inicial': ese mismo texto también lo usa
    // seed.js para el stock de demostración, con un id al azar sin ningún riesgo — filtrar por
    // tipo bloquearía ESOS movimientos para siempre, sin ninguna razón). Si Admin-POS llegara a
    // subir su PROPIO ancla al mismo id determinístico, pisaría en Firestore el valor correcto
    // del POS (pueden ser distintos si los dos dispositivos no tenían el mismo stock.cantidad
    // al arrancar el ledger) — y como aplicar un movimiento es INSERT OR IGNORE, cualquier compu
    // que ya lo tenga localmente nunca adoptaría la corrección. Filtrando esto en el push, el
    // ganador en Firestore es siempre el mismo dispositivo, sin carrera por quién llega primero.
    { table: 'stock_movimientos', collection: 'stock_movimientos', pk: 'id',   denormalize: null,
      adminPushWhereExtra: "AND id NOT LIKE 'saldo_inicial:%'" },
    // Historial de cambios de costo/precio (9/11/2026). Append-only con id propio, igual que
    // stock_movimientos: el receptor es INSERT OR IGNORE, asi que dos compus que cambian el
    // precio del mismo producto no se pisan el registro. Lo escribe un trigger de productos
    // (db.js), que NO se dispara con el apply de productos (INSERT OR REPLACE) -- por eso no
    // hay duplicados: cada cambio se registra una sola vez, en la compu donde se hizo.
    { table: 'precios_historial', collection: 'precios_historial', pk: 'id',   denormalize: null },
    // Registro de inicios/cierres de sesion (19/11/2026). Append-only con id propio, igual que
    // precios_historial: el receptor es INSERT OR IGNORE, asi que POS y Admin-POS se pasan sus
    // eventos sin pisarse. Lo escribe auth.js (login/logout) via SGA_DB.registrarAcceso.
    { table: 'accesos_usuarios',  collection: 'accesos_usuarios',  pk: 'id',   denormalize: null },
    // Control de stock por tandas: se cuenta en el POS y se revisa en el POS o en Admin-POS.
    { table: 'ubicaciones_stock',    collection: 'ubicaciones_stock',    pk: 'id', denormalize: null },
    { table: 'control_stock_tandas', collection: 'control_stock_tandas', pk: 'id', denormalize: null },
    { table: 'control_stock_items',  collection: 'control_stock_items',  pk: 'id', denormalize: null },
    { table: 'categorias',        collection: 'categorias',        pk: 'id',   denormalize: null },
    // Las marcas de borrado viajan como cualquier otra tabla; del otro lado
    // applyEliminacion las convierte en el DELETE correspondiente.
    { table: 'eliminaciones',     collection: 'eliminaciones',     pk: 'id',   denormalize: null },
    { table: 'productos',         collection: 'productos',         pk: 'id',   denormalize: denormalizeProducto },
    { table: 'cuenta_corriente',  collection: 'cuenta_corriente',  pk: 'id',   denormalize: denormalizeCuentaCorriente },
    { table: 'clientes',          collection: 'clientes',          pk: 'id',   denormalize: null },
    { table: 'promociones',       collection: 'promociones',       pk: 'id',   denormalize: denormalizePromocion },
    { table: 'proveedores',       collection: 'proveedores',       pk: 'id',   denormalize: null },
    { table: 'consumo_interno',   collection: 'consumo_interno',   pk: 'id',   denormalize: null },
    // Borradores: se retoman desde otra caja y se ven desde Admin-POS. Su borrado
    // viaja con marca (registrarEliminacion), si no reaparecerian.
    { table: 'pedidos_abiertos',  collection: 'pedidos_abiertos',  pk: 'id',   denormalize: null },
    { table: 'compras_pausadas',  collection: 'compras_pausadas',  pk: 'id',   denormalize: null },
    // "Ajuste de precios" post-compra pausado: antes vivía solo en localStorage de
    // la compu donde se pausó, nunca se veía desde la otra (ver CLAUDE.md, 23/9/2026).
    { table: 'ajustes_precio_pendientes', collection: 'ajustes_precio_pendientes', pk: 'id', denormalize: null },
    // Buzón de consultas/sugerencias de las empleadas (14/10/2026). 'adjuntos'
    // viaja como una columna TEXT más (JSON de imágenes ya redimensionadas en
    // el cliente) — no hace falta tabla hija ni denormalize.
    { table: 'sugerencias',       collection: 'sugerencias',       pk: 'id', denormalize: null },
    // posPush:false — son admin-authoritative (solo se crean/editan desde ADMIN POS,
    // ver Configuración). El POS no debe re-pushear su copia local: si lo hiciera,
    // una fila local vieja podría pisar en Firestore un cambio recién hecho desde admin.
    { table: 'medios_cobro',      collection: 'medios_cobro',      pk: 'id',   denormalize: null, posPush: false },
    { table: 'sucursales',        collection: 'sucursales',        pk: 'id',   denormalize: null, posPush: false },
  ];

  // Admin-POS en un celular (<=768px) solo usa 5 áreas — Inicio, Productos,
  // Órdenes, Proveedores/Cta Cte, Informes (nada más que "Ventas por
  // Vendedor") — ver BACKLOG.md "Admin-POS responsive". Estas colecciones NO
  // las lee ningún módulo de esas 5 áreas (auditado módulo por módulo antes
  // de tocar esto, 17/9/2026) — en mobile se excluyen del pull inicial y del
  // sync periódico para no traer datos que ese dispositivo nunca va a
  // mostrar. A propósito quedan AFUERA de esta lista (siguen sincronizando
  // igual, en mobile también) compras/gastos/pagos_proveedores/ventas/
  // sesiones_caja/ordenes_compra/stock_ajustes: el saldo de un proveedor
  // (getSaldoProveedor) suma compras+gastos+pagos de TODA la vida, sin
  // filtro de fecha — acotarlas arriesgaba mostrar un saldo mal en el
  // celular, y eso ya causó plata invisible en caja antes (ver
  // CLAUDE.md, "medios de pago").
  const MOBILE_SKIP_COLLECTIONS = [
    'producto_codigo_proveedor', // matcheo de códigos de barra — flujo de escaneo/OCR, desktop
    'gastos_pagos',              // desglose de pagos de Gastos Generales — pantalla desktop-only
    'system_config',             // Configuración — desktop-only
    'flujo_forecast', 'flujo_liquidar', 'flujo_pagos_prov', // Flujo de Fondos — desktop-only (ROUTE_ADMIN_POS_ONLY)
    'cuenta_corriente',          // cta cte de CLIENTES (reporte Aging) — desktop-only, no confundir con proveedores
    'consumo_interno',           // pantalla desktop-only
    'pedidos_abiertos',          // ventas pausadas del POS — pantalla desktop-only
    'compras_pausadas',          // compras pausadas — pantalla desktop-only
    'ajustes_precio_pendientes', // ajuste de precios post-compra — mismo módulo Compras, desktop-only
    'clientes',                  // pedido explícito del usuario (17/9) — no lo necesita desde el celular
    'sugerencias',                // buzón de consultas/sugerencias — no es una de las 5 áreas mobile (BACKLOG.md)
    'precios_historial',          // pestaña "Historial de precios" del Editor de Producto — desktop-only
    'accesos_usuarios',           // registro de inicios/cierres de sesión — no lo lee ninguna de las 5 áreas mobile
    'ubicaciones_stock', 'control_stock_tandas', 'control_stock_items', // control de stock — solo POS y escritorio
  ];

  // window.innerWidth es estable durante la sesión (un celular no cambia de
  // ancho) — se chequea en el momento en vez de pasarlo como parámetro desde
  // cada llamador (login.html, app.js al iniciar, el timer de 5 min).
  function isMobileAdminPos() {
    return !!window.ADMIN_MODE && window.innerWidth <= 768;
  }

  // ─── PULL: colecciones Firestore → SQLite ─────────────────────────────────────
  // Cada entrada define cómo aplicar un documento admin al SQLite local.

  const PULL_SOURCES = [
    // Va primero a proposito: si en la misma tanda viene una marca de borrado y
    // ademas el documento viejo del registro, conviene borrar antes de que el
    // otro intente recrearlo (igual applyX consulta fueEliminado, esto es para
    // no hacer trabajo al pedo).
    { collection: 'eliminaciones',     applyFn: applyEliminacion },
    { collection: 'usuarios',          applyFn: applyUsuarioFull },
    { collection: 'producto_codigo_proveedor', applyFn: applyCodigoProveedorFull },
    { collection: 'compras',           applyFn: applyCompra },
    { collection: 'remitos',           applyFn: applyRemito },
    { collection: 'devoluciones',      applyFn: applyDevolucion },
    { collection: 'stock_ajustes',     applyFn: applyStockAjuste },
    { collection: 'gastos_pagos',      applyFn: applyGastoPago },
    { collection: 'system_config',     applyFn: applySystemConfig },
    { collection: 'flujo_forecast',    applyFn: applyFlujoForecast },
    { collection: 'flujo_liquidar',    applyFn: applyFlujoLiquidar },
    { collection: 'flujo_pagos_prov',  applyFn: applyFlujoPagoProv },
    { collection: 'ordenes_compra',    applyFn: applyOrdenCompra },
    { collection: 'pagos_proveedores', applyFn: applyPagoProveedor },
    { collection: 'gastos',            applyFn: applyGasto },
    { collection: 'categorias',        applyFn: applyCategoria },
    { collection: 'productos',         applyFn: applyProductoFull },
    { collection: 'promociones',       applyFn: applyPromocion },
    { collection: 'proveedores',       applyFn: applyProveedorFull },
    { collection: 'clientes',          applyFn: applyClienteFull },
    // 'stock' (valor absoluto) NO se aplica acá — solo se usa una vez, para el bootstrap de
    // un dispositivo nuevo (ver initialSyncFromFirestore). El ciclo continuo mueve el stock
    // por 'stock_movimientos' (ledger etapa 2): applyStockMovimiento es idempotente por id,
    // así que aplicar el mismo movimiento dos veces (reintento, doble pull) no duplica nada.
    { collection: 'stock_movimientos', applyFn: applyStockMovimiento },
    { collection: 'precios_historial', applyFn: applyPrecioHistorial },
    { collection: 'accesos_usuarios',  applyFn: applyAcceso },
    { collection: 'ubicaciones_stock',    applyFn: applyUbicacionStock },
    { collection: 'control_stock_tandas', applyFn: applyControlTanda },
    { collection: 'control_stock_items',  applyFn: applyControlItem },
    // Caja: el admin tambien escribe estas filas (pagar a un proveedor en efectivo
    // contra la caja abierta del local -> egresos_caja; cobrar la deuda de un
    // cliente -> ingresos_caja; una venta; un consumo interno). La caja esperada
    // se SUMA desde ellas (caja.js getTotalesSesion), asi que el POS tiene que
    // recibirlas: sin receptor, el pago no bajaba la caja del POS y el arqueo del
    // dia daba una diferencia inventada.
    { collection: 'sesiones_caja',     applyFn: applySesionCajaFull },
    { collection: 'egresos_caja',      applyFn: applyEgresoCajaFull },
    { collection: 'ingresos_caja',     applyFn: applyIngresoCaja },
    { collection: 'ventas',            applyFn: applyVentaFull },
    { collection: 'consumo_interno',   applyFn: applyConsumoInternoFull },
    { collection: 'pedidos_abiertos',  applyFn: applyPedidoAbierto },
    { collection: 'compras_pausadas',  applyFn: applyCompraPausada },
    { collection: 'ajustes_precio_pendientes', applyFn: applyAjustePrecioPendiente },
    { collection: 'sugerencias',       applyFn: applySugerencia },
    { collection: 'medios_cobro',      applyFn: applyMedioCobroFull },
    { collection: 'sucursales',        applyFn: applySucursalFull },
    { collection: 'cuenta_corriente',  applyFn: applyCuentaCorriente },
  ];

  // Receptores de Admin-POS (syncMonitoringData) — a nivel de módulo (no dentro
  // de la función) para que la auditoría de documentos huérfanos (más abajo)
  // pueda reusar la MISMA lista sin duplicarla a mano en otro lado.
  const MONITOR_SOURCES = [
    // Primero a proposito (igual que en PULL_SOURCES): un borrado hecho en el
    // POS (producto, promocion, orden...) tiene que llegar antes que el
    // documento viejo del registro, o applyX lo recrearia. Antes el admin
    // NUNCA bajaba las marcas de borrado del POS; 'categorias' tampoco: una
    // categoria creada en el POS no aparecia en Admin-POS.
    { name: 'eliminaciones',     applyFn: applyEliminacion },
    { name: 'categorias',        applyFn: applyCategoria },
    { name: 'usuarios',          applyFn: applyUsuarioFull },
    { name: 'producto_codigo_proveedor', applyFn: applyCodigoProveedorFull },
    { name: 'sesiones_caja',     applyFn: applySesionCajaFull },
    { name: 'egresos_caja',      applyFn: applyEgresoCajaFull },
    { name: 'ventas',            applyFn: applyVentaFull },
    { name: 'compras',           applyFn: applyCompra },
    { name: 'remitos',           applyFn: applyRemito },
    { name: 'devoluciones',      applyFn: applyDevolucion },
    { name: 'stock_ajustes',     applyFn: applyStockAjuste },
    { name: 'gastos_pagos',      applyFn: applyGastoPago },
    { name: 'system_config',     applyFn: applySystemConfig },
    { name: 'flujo_forecast',    applyFn: applyFlujoForecast },
    { name: 'flujo_liquidar',    applyFn: applyFlujoLiquidar },
    { name: 'flujo_pagos_prov',  applyFn: applyFlujoPagoProv },
    { name: 'ordenes_compra',    applyFn: applyOrdenCompra },
    { name: 'pagos_proveedores', applyFn: applyPagoProveedor },
    { name: 'gastos',            applyFn: applyGasto },
    { name: 'productos',         applyFn: applyProductoFull },
    { name: 'clientes',          applyFn: applyClienteFull },
    { name: 'proveedores',       applyFn: applyProveedorFull },
    // 'stock' (valor absoluto) NO se aplica acá — ver el mismo comentario en PULL_SOURCES.
    { name: 'stock_movimientos', applyFn: applyStockMovimiento },
    { name: 'precios_historial', applyFn: applyPrecioHistorial },
    { name: 'accesos_usuarios',  applyFn: applyAcceso },
    { name: 'ubicaciones_stock',    applyFn: applyUbicacionStock },
    { name: 'control_stock_tandas', applyFn: applyControlTanda },
    { name: 'control_stock_items',  applyFn: applyControlItem },
    { name: 'promociones',       applyFn: applyPromocion },
    { name: 'consumo_interno',   applyFn: applyConsumoInternoFull },
    { name: 'pedidos_abiertos',  applyFn: applyPedidoAbierto },
    { name: 'compras_pausadas',  applyFn: applyCompraPausada },
    { name: 'ajustes_precio_pendientes', applyFn: applyAjustePrecioPendiente },
    { name: 'sugerencias',       applyFn: applySugerencia },
    { name: 'ingresos_caja',     applyFn: applyIngresoCaja },
    { name: 'cuenta_corriente',  applyFn: applyCuentaCorriente },
  ];

  // ─── Inicialización ──────────────────────────────────────────────────────────

  async function initialize() {
    const cfg = window.FIREBASE_CONFIG;
    if (!cfg || cfg.apiKey.startsWith('REEMPLAZAR')) {
      console.log('⚠️ Firebase no configurado — sync deshabilitado.');
      updateSyncBadge('off');
      return;
    }

    try {
      if (!firebase.apps.length) firebase.initializeApp(cfg);
      firestoreDb = firebase.firestore();
      await firebase.auth().signInAnonymously();

      initialized = true;
      console.log('✅ Firebase Sync inicializado (bidireccional)');
      updateSyncBadge('pending');

      // Fix de una sola vez: en admin-pos, resetear pagos con caja_seamus/mercadopago
      // que quedaron como 'synced' con el CHECK constraint viejo, para que se re-pusheen.
      if (window.ADMIN_MODE && !localStorage.getItem('fix_ppm_check_repush_done')) {
        try {
          window.SGA_DB.run(`
            UPDATE pagos_proveedores SET sync_status = 'pending'
            WHERE id IN (
              SELECT pago_id FROM pagos_proveedores_metodos
              WHERE metodo IN ('caja_seamus', 'mercadopago')
            )
          `);
          localStorage.setItem('fix_ppm_check_repush_done', '1');
          console.log('🔧 Fix pagos_proveedores_metodos: pagos reseteados a pending para re-push');
        } catch(e) { console.warn('Fix pagos_proveedores_metodos:', e.message); }
      }

      // Fix de una sola vez: compras confirmadas ANTES de corregir el bug de
      // "compras.total quedaba con el subtotal sin IVA en vez del total de la
      // factura" (ver memoria) — total_factura siempre tuvo el valor correcto,
      // total no. Se recalcula desde ahí y se vuelve a marcar 'pending' para
      // que la corrección viaje también a la otra compu.
      if (!localStorage.getItem('fix_compras_total_v1_done')) {
        try {
          const ts = new Date().toISOString();
          window.SGA_DB.run(`
            UPDATE compras SET total = total_factura, sync_status = 'pending', updated_at = ?
            WHERE total_factura > 0 AND ABS(total - total_factura) > 0.01
          `, [ts]);
          localStorage.setItem('fix_compras_total_v1_done', '1');
          console.log('🔧 Fix compras.total: recalculado desde total_factura en compras anteriores al fix');
        } catch(e) { console.warn('Fix compras.total:', e.message); }
      }

      await syncNow();

      if (!window.ADMIN_MODE) {
        // POS: pull automático cada 5 minutos. El push es event-driven (se dispara
        // después de cada venta/compra/gasto/movimiento de caja), pero además
        // reforzamos con un push de respaldo en el mismo intervalo, por si algún
        // flujo nuevo no lo dispara — así nunca depende de que el cajero haga nada.
        syncIntervalId = setInterval(() => {
          pullFromFirestore()
            .then(n => { if (n > 0) { console.log(`⬇️  Pull auto: ${n} registros`); updateSyncBadge('ok'); } })
            .catch(() => {});
          pushPending().catch(() => {});
        }, PULL_INTERVAL_MS);
      } else {
        // Admin-pos: mismo respaldo automático que el POS, misma cadencia.
        // Antes esto era 100% manual (botones Pull / Push POS) — un cambio
        // hecho acá podía quedar horas sin subir si nadie apretaba el botón,
        // ampliando la ventana en la que un pull entrante lo pisaba (ver
        // guarda anti-pisada). No fuerza recarga de pantalla — eso sigue
        // siendo cosa del botón manual, para no interrumpir a quien esté
        // editando algo en medio del intervalo.
        syncIntervalId = setInterval(() => {
          syncNow().catch(() => {});
        }, PULL_INTERVAL_MS);
      }
    } catch (err) {
      console.warn('Firebase Sync no disponible:', err.message);
      updateSyncBadge('error');
    }
  }

  // ─── Ciclo principal ─────────────────────────────────────────────────────────

  async function syncNow() {
    if (!initialized || !firestoreDb) return;

    if (window.ADMIN_MODE) {
      // Admin-pos: un solo ciclo trae (pull, syncMonitoringData) Y manda
      // (push, pushToPos) los cambios propios — corre así tanto al apretar
      // "Sincronizar" como en el automático de cada 5 min (ver initialize()
      // más abajo). BUG real hasta el 18/9/2026: cuando el 16/9 se
      // unificaron los botones "Pull"/"Push POS" en uno solo, este código
      // se quedó llamando SOLO a syncMonitoringData() — pushToPos() quedó
      // sin ningún llamador automático. Cualquier cambio hecho en Admin-POS
      // (un pago a proveedor, una compra, etc.) quedaba 'pending' en la
      // base local para siempre: nunca llegaba a Firestore ni al POS del
      // local, aunque se "sincronizara" mil veces y el botón dijera "Al
      // día". Reportado por el usuario: el saldo de un proveedor no
      // coincidía entre su computadora y la del local pese a haber
      // sincronizado de los dos lados.
      const pulled = await syncMonitoringData();
      try {
        const pushed = await pushToPos();
        if (pushed > 0) console.log(`⬆️  Push a POS: ${pushed} registros enviados`);
      } catch (err) {
        console.warn('Push a POS (auto) falló:', err.message);
      }
      // BUG real (encontrado 22/9/2026): esta rama nunca tocaba el badge — quedaba
      // en 🟡 "Sincronizando..." para siempre en Admin-POS (initialize() lo pone en
      // 'pending' UNA vez al conectar, y nada lo volvía a mover salvo la rama POS de
      // más abajo). No afectaba la sincronización en sí (pull/push seguían corriendo
      // solos cada 5 min) — solo el indicador mentía.
      lastSyncAt = new Date();
      updateSyncBadge('ok');
      return pulled;
    } else {
      // POS: primero bajar cambios del admin, luego subir los del POS
      const pulled = await pullFromFirestore();
      let pushed = 0;
      for (const source of SYNC_SOURCES) {
        if (source.posPush === false) continue;
        try { pushed += await drainSource(source, syncSource); }
        catch (err) { console.warn(`Push error en ${source.table}:`, err.message); }
      }
      if (pulled > 0) console.log(`⬇️  Pull: ${pulled} registros aplicados desde admin`);
      if (pushed > 0) console.log(`⬆️  Push: ${pushed} registros enviados a Firestore`);

      lastSyncAt = new Date();
      updateSyncBadge('ok');
      return pulled;
    }
  }

  // ─── PUSH ────────────────────────────────────────────────────────────────────

  async function syncSource({ table, collection, pk, compositeKey, denormalize }) {
    let rows;
    try {
      rows = window.SGA_DB.query(
        `SELECT * FROM ${table} WHERE sync_status = 'pending' LIMIT ${BATCH_LIMIT}`
      );
    } catch (_) { return 0; }

    if (!rows || rows.length === 0) return 0;

    const batch = firestoreDb.batch();
    const sucursalId = window.SK_SUCURSAL_FIREBASE_ID || 'sucursal-1';

    for (const row of rows) {
      // Una "/" (ej. en un código de proveedor) partiría la ruta del documento en Firestore
      const docId = pk ? row[pk] : compositeKey.map(k => row[k]).join('_').replace(/\//g, '∕');
      if (!docId) continue;

      let data = denormalize ? denormalize(row) : { ...row };
      data._sucursal  = sucursalId;
      data._synced_at = new Date().toISOString();
      // Registros del POS NO llevan _pulled para no mezclarse con los del admin
      delete data._pulled;

      batch.set(firestoreDb.collection(collection).doc(docId), data, { merge: true });
    }

    await batch.commit();

    for (const row of rows) {
      try {
        if (pk) {
          window.SGA_DB.run(`UPDATE ${table} SET sync_status = 'synced' WHERE ${pk} = ?`, [row[pk]]);
        } else {
          window.SGA_DB.run(
            `UPDATE ${table} SET sync_status = 'synced' WHERE ${compositeKey.map(k => k + ' = ?').join(' AND ')}`,
            compositeKey.map(k => row[k])
          );
        }
      } catch (_) {}
    }

    return rows.length;
  }

  // ─── PUSH desde admin-pos (con _pulled:false para que POS los descargue) ───────

  async function syncAdminSource({ table, collection, pk, compositeKey, denormalize, adminPushWhereExtra }) {
    let rows;
    try {
      rows = window.SGA_DB.query(
        `SELECT * FROM ${table} WHERE sync_status = 'pending' ${adminPushWhereExtra || ''} LIMIT ${BATCH_LIMIT}`
      );
    } catch (_) { return 0; }

    if (!rows || rows.length === 0) return 0;

    const batch = firestoreDb.batch();
    const sucursalId = window.SK_SUCURSAL_FIREBASE_ID || 'sucursal-1';

    for (const row of rows) {
      // Una "/" (ej. en un código de proveedor) partiría la ruta del documento en Firestore
      const docId = pk ? row[pk] : compositeKey.map(k => row[k]).join('_').replace(/\//g, '∕');
      if (!docId) continue;

      let data = denormalize ? denormalize(row) : { ...row };
      data._sucursal  = sucursalId;
      data._synced_at = new Date().toISOString();
      data._pulled    = false; // POS filtra por este campo para descargar cambios del admin

      batch.set(firestoreDb.collection(collection).doc(docId), data, { merge: true });
    }

    await batch.commit();

    for (const row of rows) {
      try {
        if (pk) {
          window.SGA_DB.run(`UPDATE ${table} SET sync_status = 'synced' WHERE ${pk} = ?`, [row[pk]]);
        } else {
          window.SGA_DB.run(
            `UPDATE ${table} SET sync_status = 'synced' WHERE ${compositeKey.map(k => k + ' = ?').join(' AND ')}`,
            compositeKey.map(k => row[k])
          );
        }
      } catch (_) {}
    }

    return rows.length;
  }

  // Repite syncFn sobre la misma tabla hasta vaciar la cola de pendientes.
  // syncSource/syncAdminSource traen como mucho BATCH_LIMIT filas por llamada;
  // sin este loop, un alta masiva (ej. importación de productos) solo empuja
  // la primera tanda por ciclo y el resto queda pendiente indefinidamente si
  // la app se cierra antes del próximo ciclo automático.
  async function drainSource(source, syncFn) {
    let total = 0;
    let n;
    do {
      n = await syncFn(source);
      total += n;
    } while (n >= BATCH_LIMIT);
    return total;
  }

  // ─── PUSH event-driven desde POS (llamado por módulos al completar acciones) ──

  async function pushPending() {
    if (!initialized || !firestoreDb) return 0;

    // En Admin-POS esta función NO puede subir como el POS: syncSource borra la
    // marca `_pulled`, y el POS solo descarga los documentos con `_pulled:false`
    // (pullFromFirestore). Los módulos llaman pushPending() sin saber en qué
    // superficie corren (gastos.js, compras_v2.js, caja.js, aprobaciones_pendientes.js,
    // pos.js), así que la decisión vive acá: en modo admin, pushPending() ES
    // pushToPos(). Antes subía el gasto sin la marca Y dejaba la fila 'synced',
    // con lo cual ni el POS lo bajaba ni pushToPos() lo volvía a mandar
    // (caso real "Agua Belen", 18/9/2026: un gasto y la imputación de un pago
    // cargados en Admin-POS nunca llegaron al POS).
    if (window.ADMIN_MODE) return pushToPos();

    let pushed = 0;
    for (const source of SYNC_SOURCES) {
      if (source.posPush === false) continue;
      try { pushed += await drainSource(source, syncSource); }
      catch (err) { console.warn(`Push error (${source.table}):`, err.message); }
    }
    if (pushed > 0) {
      console.log(`⬆️  Push: ${pushed} registros enviados`);
      lastSyncAt = new Date();
      updateSyncBadge('ok');
    }
    return pushed;
  }

  // ─── PUSH desde admin-pos al POS ─────────────────────────────────────────────

  // Sube TODA fuente con filas pendientes, sin lista fija. Antes había una
  // lista (ADMIN_PUSH_TABLES) armada a mano que se iba completando cada vez que
  // aparecía un bug ("eliminaciones", "ingresos_caja", "remitos"...) y dejaba
  // afuera 8 tablas para las que el POS SÍ tiene receptor en PULL_SOURCES
  // (categorias, stock_ajustes, gastos_pagos, devoluciones, system_config,
  // flujo_*): el POS sabía recibirlas pero el admin nunca las mandaba. Una
  // fila solo está 'pending' si alguien la escribió acá y no se subió todavía,
  // así que no hay nada que "filtrar": lo que esté pendiente tiene que viajar.
  async function pushToPos() {
    if (!initialized || !firestoreDb) throw new Error('Firebase no conectado');

    let total = 0;
    for (const source of SYNC_SOURCES) {
      try { total += await drainSource(source, syncAdminSource); }
      catch (err) { console.warn(`Push error (${source.table}):`, err.message); }
    }
    if (total > 0) console.log(`⬆️  Push manual: ${total} registros enviados a Firestore`);
    return total;
  }

  // ─── PULL ────────────────────────────────────────────────────────────────────

  async function pullFromFirestore() {
    let total = 0;

    for (const { collection, applyFn } of PULL_SOURCES) {
      try {
        // Repetir hasta vaciar la cola: una tanda grande desde admin (ej. importación
        // masiva) puede superar los 50 documentos que trae cada get().
        let batchCount;
        do {
          const snap = await firestoreDb.collection(collection)
            .where('_pulled', '==', false)
            .limit(50)
            .get();

          batchCount = snap.size;
          if (batchCount === 0) break;

          let algunoAplicado = false;
          for (const doc of snap.docs) {
            try {
              ultimoSkipPorPendiente = false;
              applyFn(doc.data());
              if (ultimoSkipPorPendiente) {
                // Choco con un cambio local sin subir: NO se marca _pulled,
                // para volver a pedirlo en el proximo ciclo en vez de darlo
                // por entregado y perderlo si nunca se llega a aplicar.
                continue;
              }
              await doc.ref.update({ _pulled: true, _pulled_at: new Date().toISOString() });
              total++;
              algunoAplicado = true;
            } catch (err) {
              console.warn(`Pull apply error (${collection} ${doc.id}):`, err.message);
            }
          }
          // Si nada de esta tanda se pudo marcar, repetir la misma consulta
          // traeria los mismos documentos de nuevo sin avanzar -- cortar acá
          // y reintentar en el proximo ciclo (cada 5 min) en vez de loopear.
          if (!algunoAplicado) break;
        } while (batchCount >= 50);
      } catch (err) {
        // Índice faltante u otro error: no interrumpir el ciclo
        if (!err.message?.includes('index')) {
          console.warn(`Pull error (${collection}):`, err.message);
        }
      }
    }

    return total;
  }

  // ─── Apply functions (Firestore → SQLite) ────────────────────────────────────

  // ─── Guarda anti-pisada de cambios locales ───────────────────────────────────
  // Los applyX escriben con INSERT OR REPLACE y dejan la fila en 'synced'. Si esa
  // fila tenia un cambio local todavia sin subir, el pull lo pisaba Y encima la
  // sacaba de la cola de subida, con lo cual el cambio se perdia para siempre y
  // sin aviso. Antes de aplicar un documento se mira la copia local: si esta
  // 'pending', gana lo local, que se va a subir en el proximo push.
  //
  // Quedan afuera a proposito medios_cobro y sucursales: son admin-authoritative
  // (posPush:false), el POS nunca los sube y ahi el admin siempre tiene razon.
  function tienePendienteLocal(tabla, whereSql, params) {
    try {
      const row = window.SGA_DB.query(
        `SELECT sync_status FROM ${tabla} WHERE ${whereSql} LIMIT 1`, params
      )[0];
      if (row && row.sync_status === 'pending') {
        console.log(`⏭️  Pull: se conserva ${tabla} local con cambios sin sincronizar`, params);
        ultimoSkipPorPendiente = true;
        return true;
      }
    } catch (e) {
      console.warn(`tienePendienteLocal(${tabla}):`, e.message);
    }
    return false;
  }

  /**
   * Remito recibido de la otra maquina.
   *
   * Los items se reemplazan enteros, como en applyCompra: _items siempre trae
   * el set completo y actual, asi que reconstruir desde cero es seguro y
   * ademas hace que un item borrado del otro lado desaparezca de verdad.
   */
  // Booleano de SQLite (0/1) tal como llega en un documento: 0, 1, true, false,
  // '0' o ausente. NO usar `data.x !== false ? 1 : 0`: las columnas viajan como
  // el NUMERO 0 (no como false), y `0 !== false` es true — desactivar un
  // producto/proveedor/usuario/medio de cobro/sucursal/promocion en una compu
  // lo dejaba ACTIVO en la otra (y cada pull lo reactivaba). `def` es lo que
  // vale si el documento no trae el campo.
  function bool01(v, def = 1) {
    if (v === undefined || v === null) return def;
    return (v === false || v === 0 || v === '0') ? 0 : 1;
  }

  function applyDevolucion(data) {
    if (window.SGA_DB.fueEliminado('devoluciones', data.id)) return;
    if (tienePendienteLocal('devoluciones', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();

    // reintegro_tipo faltaba en esta lista: como INSERT OR REPLACE reescribe la
    // fila entera, del otro lado volvia a su default y se perdia si la
    // devolucion se habia reintegrado en efectivo o a cuenta corriente.
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO devoluciones
        (id, venta_id, sucursal_id, usuario_id, fecha, motivo, reintegro_tipo, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.venta_id || null, data.sucursal_id || null,
       data.usuario_id || null, data.fecha || null, data.motivo || null,
       data.reintegro_tipo ?? null, data.updated_at || now]
    );

    window.SGA_DB.run(`DELETE FROM devolucion_items WHERE devolucion_id = ?`, [data.id]);
    for (const it of (data._items || [])) {
      window.SGA_DB.run(`
        INSERT INTO devolucion_items
          (id, devolucion_id, producto_id, cantidad, precio_unitario)
        VALUES (?,?,?,?,?)`,
        [it.id, data.id, it.producto_id || null, it.cantidad || 0,
         it.precio_unitario || 0]
      );
    }
  }

  /**
   * Movimiento de stock (rotura, vencimiento, consumo, ajuste, devolucion).
   *
   * Es el historial que muestra el editor de producto y Operaciones de Stock.
   * Sin esto, desde la otra maquina el historial de un producto salia
   * incompleto: solo se veian los movimientos hechos en esa misma maquina.
   */
  function applyStockAjuste(data) {
    if (tienePendienteLocal('stock_ajustes', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO stock_ajustes
        (id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha,
         estado, aprobado_por, fecha_aprobacion, compra_id, costo_unitario, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.producto_id || null, data.sucursal_id || null,
       data.tipo || null, data.cantidad || 0, data.motivo || null,
       data.usuario_id || null, data.fecha || null,
       // estado distingue un ajuste aprobado de uno esperando aprobacion
       // (las devoluciones por producto vencido o defectuoso, y ahora los
       // pedidos de Compras-Revision, quedan pendientes hasta que el admin
       // los aprueba en Aprobaciones Pendientes).
       data.estado || 'aprobado', data.aprobado_por || null,
       data.fecha_aprobacion || null, data.compra_id || null,
       data.costo_unitario ?? null, data.updated_at || now]
    );
  }

  /** Pago de un gasto. Los gastos ya viajaban; sus pagos no. */
  /** Configuracion del negocio: tope de deuda por defecto, denominaciones. */
  function applySystemConfig(data) {
    if (!data.key) return;
    if (tienePendienteLocal('system_config', 'key = ?', [data.key])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO system_config (key, value, sync_status, updated_at)
      VALUES (?,?,'synced',?)`,
      [data.key, data.value ?? null, data.updated_at || new Date().toISOString()]
    );
  }

  // ── Flujo de fondos: planificacion del administrador ──────────────────────
  // Viaja para que ADMIN POS muestre lo mismo abierto desde la compu o desde el
  // telefono, que son bases distintas.

  function applyFlujoForecast(data) {
    if (tienePendienteLocal('flujo_forecast', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO flujo_forecast (id, fecha, tipo, monto, sync_status, updated_at)
      VALUES (?,?,?,?,'synced',?)`,
      [data.id, data.fecha || null, data.tipo || null, data.monto || 0,
       data.updated_at || new Date().toISOString()]
    );
  }

  function applyFlujoLiquidar(data) {
    if (!data.fecha) return;
    if (tienePendienteLocal('flujo_liquidar', 'fecha = ?', [data.fecha])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO flujo_liquidar (fecha, monto, sync_status, updated_at)
      VALUES (?,?,'synced',?)`,
      [data.fecha, data.monto || 0, data.updated_at || new Date().toISOString()]
    );
  }

  function applyFlujoPagoProv(data) {
    if (tienePendienteLocal('flujo_pagos_prov', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO flujo_pagos_prov
        (id, proveedor_id, fecha, monto, es_estimado, sync_status, updated_at)
      VALUES (?,?,?,?,?,'synced',?)`,
      [data.id, data.proveedor_id || null, data.fecha || null, data.monto || 0,
       data.es_estimado ? 1 : 0, data.updated_at || new Date().toISOString()]
    );
  }

  function applyGastoPago(data) {
    if (tienePendienteLocal('gastos_pagos', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO gastos_pagos
        (id, gasto_id, fecha, metodo_pago, monto, sync_status, updated_at)
      VALUES (?,?,?,?,?,'synced',?)`,
      [data.id, data.gasto_id || null, data.fecha || null,
       data.metodo_pago || null, data.monto || 0, data.updated_at || now]
    );
  }

  function applyRemito(data) {
    if (window.SGA_DB.fueEliminado('remitos', data.id)) return;
    if (tienePendienteLocal('remitos', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();

    window.SGA_DB.run(`
      INSERT OR REPLACE INTO remitos
        (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_remito,
         estado, compra_id, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.proveedor_id || null,
       data.usuario_id || null, data.fecha || null, data.numero_remito || null,
       // El estado es lo que decide si sigue apareciendo como pendiente de
       // factura: sin el, un remito ya facturado volveria a ofrecerse.
       data.estado || 'pendiente', data.compra_id || null,
       data.updated_at || now]
    );

    window.SGA_DB.run(`DELETE FROM remito_items WHERE remito_id = ?`, [data.id]);
    for (const item of (data._items || [])) {
      window.SGA_DB.run(`
        INSERT INTO remito_items
          (id, remito_id, producto_id, cantidad, unidad_compra, unidades_por_paquete)
        VALUES (?,?,?,?,?,?)`,
        [item.id, data.id, item.producto_id || null, item.cantidad || 0,
         item.unidad_compra || 'Unidad', item.unidades_por_paquete || 1]
      );
    }
  }

  function applyCompra(data) {
    if (tienePendienteLocal('compras', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO compras
        (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_factura, total,
         condicion_pago, estado, factura_pv, procesado_por,
         subtotal_neto, iva_105, iva_21, imp_interno, percepcion_iva, percepcion_iibb,
         total_factura, condicion_compra, sesion_caja_id,
         imagen_path, origen_carga, motivo_anulacion, anulada_en, anulada_por,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id, data.proveedor_id, data.usuario_id, data.fecha,
       data.numero_factura, data.total, data.condicion_pago || null,
       data.estado || 'confirmada', data.factura_pv || null,
       data.procesado_por || null,
       data.subtotal_neto || 0, data.iva_105 || 0, data.iva_21 || 0, data.imp_interno || 0,
       data.percepcion_iva || 0, data.percepcion_iibb || 0,
       data.total_factura || 0, data.condicion_compra || null, data.sesion_caja_id || null,
       data.imagen_path || null, data.origen_carga || null,
       data.motivo_anulacion || null, data.anulada_en || null, data.anulada_por || null,
       data.updated_at || now]
    );

    // Reemplazo completo de los ítems: se borran los que había localmente
    // para esta compra y se insertan de nuevo todos los del documento. Antes
    // esto solo hacía upsert (INSERT OR REPLACE) — si una edición borraba
    // una línea (ver compras_v2.js#commitCompraEdicion), esa línea quedaba
    // huérfana para siempre del otro lado, nunca se enteraba del borrado.
    // _items siempre trae el set COMPLETO y actual (denormalizeCompra
    // reconsulta compra_items entero en cada push), así que reconstruir
    // desde cero acá es seguro e idempotente.
    window.SGA_DB.run(`DELETE FROM compra_items WHERE compra_id = ?`, [data.id]);
    for (const item of (data._items || [])) {
      window.SGA_DB.run(`
        INSERT INTO compra_items
          (id, compra_id, producto_id, cantidad, costo_unitario, costo_anterior,
           subtotal, costo_modificado, unidad_compra, unidades_por_paquete,
           descuento_pct, descuento_monto, iva, tipo, concepto)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [item.id, data.id, item.producto_id, item.cantidad,
         item.costo_unitario, item.costo_anterior || null,
         item.subtotal, item.costo_modificado ? 1 : 0,
         item.unidad_compra || 'Unidad', item.unidades_por_paquete || 1,
         item.descuento_pct || 0, item.descuento_monto || 0, item.iva || null,
         item.tipo || 'producto', item.concepto || null]
      );

      // NO se actualiza productos.costo acá (bug real encontrado 3/10/2026,
      // reportado por el usuario con un caso concreto: Cebolla). Hasta hoy,
      // esta función re-derivaba el costo desde compra_items.costo_modificado
      // como un "mejor esfuerzo" -- pero SOLO tocaba `costo`, nunca
      // `costo_paquete` ni `precio_venta` ni `markup_fijo`, a diferencia de
      // commitCompra()/commitCompraEdicion() (ver compras_v2.js), que sí
      // actualizan las cuatro columnas juntas del lado que confirma la compra.
      // Peor: al marcar sync_status='pending' en esta máquina sin haber
      // habido ningún cambio real LOCAL, activaba el guard anti-pisada
      // (tienePendienteLocal) de applyProductoFull() -- la compra se aplica
      // ANTES que productos en SYNC_APPLY_ORDER (ver más abajo en este
      // archivo), así que el documento de producto COMPLETO y correcto que
      // venía en el mismo ciclo de sync quedaba descartado en silencio, y la
      // fila local quedaba con costo correcto pero costo_paquete/precio_venta
      // viejos -- y encima marcada 'pending', lista para pushear esa mezcla
      // corrupta de vuelta a Firestore en el próximo push. El costo (con las
      // cuatro columnas completas) ya viaja solo, correctamente, a través de
      // la sincronización propia de 'productos' (applyProductoFull) -- no
      // hace falta (ni conviene) que compras la duplique.
    }

    // La deuda del proveedor no se anota: se calcula desde la compra misma
    // (ver getSaldoProveedor en cuenta_corriente_proveedores.js). Aca se
    // escribia en cuenta_proveedor, tabla que nadie leia.
  }

  function applyOrdenCompra(data) {
    if (window.SGA_DB.fueEliminado('ordenes_compra', data.id)) return;
    if (tienePendienteLocal('ordenes_compra', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO ordenes_compra
        (id, sucursal_id, proveedor_id, usuario_id, fecha_creacion, fecha_entrega,
         estado, notas, revisada_en, confirmada_en, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id, data.proveedor_id, data.usuario_id,
       data.fecha_creacion, data.fecha_entrega || null,
       data.estado || 'borrador', data.notas || null,
       data.revisada_en || null, data.confirmada_en || null,
       data.updated_at || now]
    );

    // Reemplazo completo, igual que en applyCompra: si del otro lado sacaron un
    // item de la orden, con INSERT OR REPLACE solo se quedaba para siempre.
    window.SGA_DB.run(`DELETE FROM orden_compra_items WHERE orden_id = ?`, [data.id]);

    for (const item of (data._items || [])) {
      // Todas las columnas de la tabla. Antes se insertaban 8 y las otras 10
      // llegaban vacias: stock_actual, stock_minimo, cantidad_sugerida y
      // demas quedaban en cero del otro lado, asi que la orden se veia con
      // todos los productos en cero aunque el push las mandaba (oi.*).
      // notas y descripcion_libre faltaban del todo (bug real: un pull
      // pisaba con NULL cualquier comentario que la cajera hubiera tipeado
      // y borraba la descripcion de un producto fuera de catalogo).
      window.SGA_DB.run(`
        INSERT OR REPLACE INTO orden_compra_items
          (id, orden_id, producto_id, cantidad_pedida, cantidad_recibida, estado,
           costo_unitario, costo_anterior, codigo_proveedor,
           stock_actual, stock_minimo, cantidad_deseada,
           ventas_30d, ventas_prom_6m, dias_sin_stock_6m, dias_sin_stock_30d, vencidos_30d,
           cantidad_sugerida, cantidad_final, unidad_pedida,
           notas, descripcion_libre)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [item.id, data.id, item.producto_id,
         item.cantidad_pedida, item.cantidad_recibida || 0,
         item.estado || 'pendiente',
         item.costo_unitario || 0, item.costo_anterior || 0,
         item.codigo_proveedor ?? null,
         item.stock_actual ?? null, item.stock_minimo ?? null,
         item.cantidad_deseada ?? null,
         item.ventas_30d || 0, item.ventas_prom_6m || 0,
         item.dias_sin_stock_6m || 0,
         item.dias_sin_stock_30d ?? null,
         item.vencidos_30d ?? null,
         item.cantidad_sugerida ?? null, item.cantidad_final ?? null,
         item.unidad_pedida || 'unidad',
         item.notas ?? null, item.descripcion_libre ?? null]
      );
    }
  }

  function applyPagoProveedor(data) {
    // Un pago anulado (SGA_PagosProveedores.anularPago) deja marca de borrado:
    // sin este chequeo, un documento viejo que siga en Firestore lo resucita.
    if (window.SGA_DB.fueEliminado('pagos_proveedores', data.id)) return;
    if (tienePendienteLocal('pagos_proveedores', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    // REPLACE y no IGNORE: con IGNORE un cambio en el pago (ej. observaciones)
    // hecho en una compu nunca se reflejaba en la otra. tienePendienteLocal()
    // de arriba ya protege lo que esta sin subir.
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO pagos_proveedores
        (id, proveedor_id, fecha, observaciones, usuario_id,
         tipo, numero_comprobante, condicion_nc, compra_origen_id, nc_provisoria,
         subtotal_neto, iva_105, iva_21, imp_interno, percepcion_iva, percepcion_iibb, sucursal_id,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.proveedor_id, data.fecha,
       data.observaciones || null, data.usuario_id || null,
       // Lo propio de una nota de credito (un pago comun trae tipo 'pago' y el resto vacio).
       data.tipo || 'pago', data.numero_comprobante || null, data.condicion_nc || null,
       data.compra_origen_id || null, data.nc_provisoria ? 1 : 0,
       data.subtotal_neto || 0, data.iva_105 || 0, data.iva_21 || 0, data.imp_interno || 0,
       data.percepcion_iva || 0, data.percepcion_iibb || 0, data.sucursal_id || null,
       data.updated_at || now]
    );

    // sesion_caja_id faltaba: dice de que caja salio un pago en efectivo, y
    // sin el la otra compu no podia conciliar esa caja.
    for (const metodo of (data._metodos || [])) {
      window.SGA_DB.run(`
        INSERT OR REPLACE INTO pagos_proveedores_metodos
          (id, pago_id, metodo, monto, referencia, sesion_caja_id)
        VALUES (?,?,?,?,?,?)`,
        [metodo.id, data.id, metodo.metodo, metodo.monto, metodo.referencia || null,
         metodo.sesion_caja_id || null]
      );
    }

    // Lineas de una nota de credito: reemplazo completo del conjunto (una NC
    // provisoria puede ir sumando lineas). Un pago comun no trae _items.
    if (Array.isArray(data._items)) {
      window.SGA_DB.run(`DELETE FROM pagos_proveedores_items WHERE pago_id = ?`, [data.id]);
      for (const it of data._items) {
        window.SGA_DB.run(`
          INSERT INTO pagos_proveedores_items
            (id, pago_id, tipo, producto_id, concepto, cantidad, costo_unitario, subtotal, iva, mueve_stock)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [it.id, data.id, it.tipo || 'producto', it.producto_id || null, it.concepto || null,
           it.cantidad || 0, it.costo_unitario || 0, it.subtotal || 0, it.iva || null,
           // 0/1 tal cual viaja (un documento sin el campo = "baja stock", como el default)
           it.mueve_stock == null ? 1 : Number(it.mueve_stock)]
        );
      }
    }

    for (const imp of (data._imputaciones || [])) {
      // Una imputacion liberada al anular una compra deja marca de borrado: el
      // documento del pago que sigue en el otro lado no la puede revivir.
      if (imp.id && window.SGA_DB.fueEliminado('imputaciones_pagos', imp.id)) continue;
      // gasto_id viaja igual que compra_id: una imputacion puede aplicarse
      // contra un gasto de servicios cargado como "queda a pagar". Sin esta
      // columna, del otro lado el gasto seguia figurando impago.
      window.SGA_DB.run(`
        INSERT OR IGNORE INTO imputaciones_pagos
          (id, pago_id, compra_id, gasto_id, monto_imputado, fecha)
        VALUES (?,?,?,?,?,?)`,
        [imp.id, data.id, imp.compra_id || null, imp.gasto_id || null,
         imp.monto_imputado, imp.fecha || data.fecha]
      );
    }
  }

  function applyIngresoCaja(data) {
    if (window.SGA_DB.fueEliminado('ingresos_caja', data.id)) return;
    if (tienePendienteLocal('ingresos_caja', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO ingresos_caja
        (id, sesion_caja_id, monto, descripcion, fecha, usuario_id,
         medio, tipo, cliente_id, venta_id, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sesion_caja_id || null, data.monto || 0,
       data.descripcion || null, data.fecha || null, data.usuario_id || null,
       // Sin medio, del otro lado un cobro con tarjeta se contaba como
       // efectivo y descuadraba el arqueo de esa caja.
       data.medio || null, data.tipo || null, data.cliente_id || null, data.venta_id || null,
       data.updated_at || now]
    );
  }

  function applyCuentaCorriente(data) {
    if (window.SGA_DB.fueEliminado('cuenta_corriente', data.id)) return;
    if (tienePendienteLocal('cuenta_corriente', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO cuenta_corriente
        (id, cliente_id, sucursal_id, tipo, monto, venta_id, descripcion, fecha,
         usuario_id, medio_pago, sesion_caja_id, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.cliente_id, data.sucursal_id || null, data.tipo,
       data.monto, data.venta_id || null, data.descripcion || null,
       data.fecha, data.usuario_id || null,
       data.medio_pago || null, data.sesion_caja_id || null,
       data.updated_at || now]
    );
  }

  function applyGasto(data) {
    // Una nota de debito anulada deja marca de borrado: un documento viejo no la resucita.
    if (window.SGA_DB.fueEliminado('gastos', data.id)) return;
    if (tienePendienteLocal('gastos', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO gastos
        (id, sucursal_id, usuario_id, fecha, categoria, descripcion, monto,
         metodo_pago, proveedor_id, observaciones, periodo, subcategoria,
         comprobante, subtotal_neto, iva_alicuota, iva_monto, iibb_monto,
         tipo, condicion_nd, compra_origen_id, iva_105, iva_21, imp_interno, percepcion_iva,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id, data.usuario_id, data.fecha,
       data.categoria, data.descripcion, data.monto,
       data.metodo_pago || 'efectivo', data.proveedor_id || null,
       data.observaciones || null, data.periodo || null,
       data.subcategoria || null,
       data.comprobante || null, data.subtotal_neto ?? null,
       data.iva_alicuota || null, data.iva_monto ?? null, data.iibb_monto ?? null,
       data.tipo || null, data.condicion_nd || null, data.compra_origen_id || null,
       data.iva_105 ?? null, data.iva_21 ?? null, data.imp_interno ?? null, data.percepcion_iva ?? null,
       data.updated_at || now]
    );

    // Lineas de una nota de debito: reemplazo completo del conjunto.
    if (Array.isArray(data._items)) {
      window.SGA_DB.run(`DELETE FROM gastos_items WHERE gasto_id = ?`, [data.id]);
      for (const it of data._items) {
        window.SGA_DB.run(`
          INSERT INTO gastos_items
            (id, gasto_id, tipo, producto_id, concepto, cantidad, costo_unitario, subtotal, iva, mueve_stock)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [it.id, data.id, it.tipo || 'producto', it.producto_id || null, it.concepto || null,
           it.cantidad || 0, it.costo_unitario || 0, it.subtotal || 0, it.iva || null,
           it.mueve_stock == null ? 1 : Number(it.mueve_stock)]
        );
      }
    }
  }

  // Venta pausada en una caja (pos.js pausarVenta): se ve y se retoma desde otra
  // caja o desde Admin-POS. `items` es el carrito serializado a JSON (texto).
  function applyPedidoAbierto(data) {
    if (window.SGA_DB.fueEliminado('pedidos_abiertos', data.id)) return;
    if (tienePendienteLocal('pedidos_abiertos', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO pedidos_abiertos
        (id, sucursal_id, usuario_id, cliente_id, items, total, fecha, nombre,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.usuario_id || null, data.cliente_id || null,
       data.items ?? '[]', data.total || 0, data.fecha || now, data.nombre || null,
       data.updated_at || now]
    );
  }

  // Compra pausada (compras_v2.js pausar). `snapshot` es el estado del carrito en JSON.
  function applyCompraPausada(data) {
    if (window.SGA_DB.fueEliminado('compras_pausadas', data.id)) return;
    if (tienePendienteLocal('compras_pausadas', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO compras_pausadas
        (id, sucursal_id, usuario_id, snapshot, proveedor_nombre, num_items,
         total_estimado, created_at, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.usuario_id || null, data.snapshot ?? '{}',
       data.proveedor_nombre || null, data.num_items || 0, data.total_estimado || 0,
       data.created_at || now, data.updated_at || now]
    );
  }

  // Ajuste de precios post-compra pausado (compras_v2.js showSuccessScreen/
  // showResumenFinal). Un solo pendiente a la vez por sucursal — INSERT OR REPLACE
  // lo pisa igual que hacía la clave única de localStorage que reemplaza.
  function applyAjustePrecioPendiente(data) {
    if (window.SGA_DB.fueEliminado('ajustes_precio_pendientes', data.id)) return;
    if (tienePendienteLocal('ajustes_precio_pendientes', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO ajustes_precio_pendientes
        (id, sucursal_id, usuario_id, snapshot, created_at, updated_at, sync_status)
      VALUES (?,?,?,?,?,?,'synced')`,
      [data.id, data.sucursal_id || null, data.usuario_id || null, data.snapshot ?? '{}',
       data.created_at || now, data.updated_at || now]
    );
  }

  // Buzón de consultas/sugerencias: la misma fila la crea un lado (POS, al
  // cargar la consulta) y la termina de escribir el otro (Admin-POS, al
  // responderla) -- tienePendienteLocal es lo que evita que un pull le pise
  // a Admin-POS la respuesta que acaba de escribir y todavía no subió.
  function applySugerencia(data) {
    if (window.SGA_DB.fueEliminado('sugerencias', data.id)) return;
    if (tienePendienteLocal('sugerencias', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO sugerencias
        (id, sucursal_id, usuario_id, tipo, texto, adjuntos, estado, decision,
         respuesta, respondida_por, respondida_en, fecha, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.usuario_id || null, data.tipo || 'consulta',
       data.texto || '', data.adjuntos || null, data.estado || 'pendiente', data.decision || null,
       data.respuesta || null, data.respondida_por || null, data.respondida_en || null,
       data.fecha || now, data.updated_at || now]
    );
  }

  // ── Control de stock por tandas ──────────────────────────────────────────────
  function applyUbicacionStock(data) {
    if (tienePendienteLocal('ubicaciones_stock', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO ubicaciones_stock
        (id, sucursal_id, nombre, orden, activo, sync_status, updated_at)
      VALUES (?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.nombre || '', data.orden || 0,
       bool01(data.activo), data.updated_at || new Date().toISOString()]
    );
  }

  function applyControlTanda(data) {
    if (tienePendienteLocal('control_stock_tandas', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO control_stock_tandas
        (id, sucursal_id, usuario_id, fecha_inicio, fecha_cierre, estado, nota, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.usuario_id || null,
       data.fecha_inicio || new Date().toISOString(), data.fecha_cierre || null,
       data.estado || 'abierta', data.nota || null, data.updated_at || new Date().toISOString()]
    );
  }

  function applyControlItem(data) {
    if (tienePendienteLocal('control_stock_items', 'id = ?', [data.id])) return;
    // 'aprobado' ya movió stock: una copia vieja (pendiente o descartada) no puede pisarlo.
    const local = window.SGA_DB.query('SELECT estado FROM control_stock_items WHERE id = ?', [data.id])[0];
    if (local && local.estado === 'aprobado' && data.estado !== 'aprobado') return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO control_stock_items
        (id, tanda_id, producto_id, sucursal_id, stock_sistema, stock_contado, delta, contado_original,
         desglose, costo_unitario, precio_venta, usuario_id, fecha_conteo, estado, resuelto_por,
         fecha_resolucion, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.tanda_id || null, data.producto_id || null, data.sucursal_id || null,
       data.stock_sistema ?? null, data.stock_contado ?? null, data.delta ?? null,
       data.contado_original ?? null, data.desglose ?? null, data.costo_unitario ?? null,
       data.precio_venta ?? null, data.usuario_id || null, data.fecha_conteo || null,
       data.estado || 'pendiente', data.resuelto_por || null, data.fecha_resolucion || null,
       data.updated_at || new Date().toISOString()]
    );
  }

  function applyConsumoInternoFull(data) {
    if (tienePendienteLocal('consumo_interno', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO consumo_interno
        (id, producto_id, sucursal_id, usuario_id, registrado_por_usuario_id,
         cantidad, costo_unitario, precio_venta_unitario, motivo, observaciones, fecha,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.producto_id, data.sucursal_id, data.usuario_id,
       data.registrado_por_usuario_id || data.usuario_id,
       data.cantidad, data.costo_unitario || 0, data.precio_venta_unitario || 0,
       data.motivo || null, data.observaciones || null, data.fecha,
       data.updated_at || now]
    );
  }

  // applyProductoUpdate existió hasta el 13/5/2026 (d728902): hacía un UPDATE
  // PARCIAL de productos (incluía costo/precio_venta) y marcaba sync_status
  // ='pending' sin condición en cada aplicación. Se reemplazó por
  // applyProductoFull (abajo) en PULL_SOURCES ese mismo día y quedó sin
  // ningún llamador desde entonces -- pero el código seguía ahí, sin usarse.
  // Auditoría de sync.js del 4/10/2026 (tras el bug de Cebolla, ver CLAUDE.md
  // "BUG GRAVE DE PRECIOS"): es exactamente el mismo mecanismo que causó esa
  // corrupción -- un update parcial a productos marcando 'pending' sin que
  // hubiera un cambio local real, capaz de activar tienePendienteLocal() y
  // bloquear el apply completo de applyProductoFull si ambos corrieran en el
  // mismo ciclo. Dormido no hacía daño (igual que applyCompra antes de
  // 9313eb3), pero es una trampa para quien lo reconecte sin saberlo. Se
  // borra en vez de dejarlo "por si acaso": si en el futuro hace falta un
  // update parcial remoto de productos, hay que diseñarlo de nuevo con la
  // regla de CLAUDE.md (test de escenario con dos dispositivos, no solo
  // cobertura tabla por tabla).

  function applyPromocion(data) {
    if (window.SGA_DB.fueEliminado('promociones', data.id)) return;
    if (tienePendienteLocal('promociones', 'id = ?', [data.id])) return;
    const now = new Date().toISOString();
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO promociones
        (id, nombre, tipo, descripcion, fecha_desde, fecha_hasta,
         activa, aplica_a, valor_descuento, tipo_descuento,
         precio_combo, stock_maximo, stock_vendido, flexible,
         solo_clientes_registrados, cantidad_total_requerida, medios_permitidos,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.nombre, data.tipo || null, data.descripcion || null,
       data.fecha_desde || null, data.fecha_hasta || null,
       bool01(data.activa),
       data.aplica_a || null, data.valor_descuento || null,
       data.tipo_descuento || null,
       // Sin estas, un combo llegaba sin precio y sin sus reglas: no funcionaba.
       data.precio_combo || 0, data.stock_maximo || 0, data.stock_vendido || 0,
       data.flexible ? 1 : 0, data.solo_clientes_registrados ? 1 : 0,
       data.cantidad_total_requerida ?? null, data.medios_permitidos || null,
       data.updated_at || now]
    );

    // Reemplazar items de la promoción
    window.SGA_DB.run(`DELETE FROM promocion_items WHERE promocion_id = ?`, [data.id]);
    for (const item of (data._items || [])) {
      window.SGA_DB.run(`
        INSERT OR IGNORE INTO promocion_items (promocion_id, producto_id, cantidad_requerida)
        VALUES (?,?,?)`,
        [data.id, item.producto_id, item.cantidad_requerida || 1]
      );
    }
  }

  // ─── Denormalizadores (Push) ─────────────────────────────────────────────────

  // codigos_barras y producto_sustitutos son tablas propias (no columnas de
  // productos), así que sin esto el push de productos nunca los incluía —
  // applyProductoFull() ya sabía aplicarlos desde data.codigos_barras/
  // producto_sustitutos, pero nunca le llegaba nada porque el lado que
  // pushea (denormalize: null) solo mandaba las columnas propias de la fila.
  function denormalizeProducto(row) {
    const codigos = window.SGA_DB.query(
      `SELECT id, codigo, es_principal FROM codigos_barras WHERE producto_id = ?`,
      [row.id]
    );
    const sustitutos = window.SGA_DB.query(
      `SELECT sustituto_id, referencia_id, activo, fecha_asignacion FROM producto_sustitutos WHERE producto_id = ?`,
      [row.id]
    );
    return {
      ...row,
      codigos_barras: codigos,
      producto_sustitutos: sustitutos,
    };
  }

  function denormalizeVenta(venta) {
    const items = window.SGA_DB.query(
      `SELECT vi.*, p.nombre AS producto_nombre, p.costo AS costo_actual,
              cat.nombre AS categoria_nombre
       FROM venta_items vi
       LEFT JOIN productos p ON p.id = vi.producto_id
       LEFT JOIN categorias cat ON cat.id = p.categoria_id
       WHERE vi.venta_id = ?`,
      [venta.id]
    ) || [];

    const pagos = window.SGA_DB.query(
      `SELECT * FROM venta_pagos WHERE venta_id = ?`, [venta.id]
    ) || [];

    const cliente = venta.cliente_id
      ? (window.SGA_DB.query(`SELECT nombre, apellido FROM clientes WHERE id = ?`, [venta.cliente_id])[0] || null)
      : null;

    const usuario = venta.usuario_id
      ? (window.SGA_DB.query(`SELECT nombre FROM usuarios WHERE id = ?`, [venta.usuario_id])[0] || null)
      : null;

    // Las promociones aplicadas son parte de la venta, no una tabla suelta:
    // viajan con ella igual que los items y los pagos. Sin esto, el conteo de
    // uso de una promocion salia corto del otro lado.
    const promos = window.SGA_DB.query(
      `SELECT * FROM venta_promociones WHERE venta_id = ?`, [venta.id]
    );
    return {
      ...venta, items, pagos, promos,
      cliente_nombre: cliente ? `${cliente.nombre || ''} ${cliente.apellido || ''}`.trim() : null,
      usuario_nombre: usuario?.nombre || null,
    };
  }

  function denormalizeCompra(compra) {
    const items = window.SGA_DB.query(
      `SELECT ci.*, p.nombre AS producto_nombre
       FROM compra_items ci
       LEFT JOIN productos p ON p.id = ci.producto_id
       WHERE ci.compra_id = ?`,
      [compra.id]
    ) || [];
    const proveedor = compra.proveedor_id
      ? (window.SGA_DB.query(`SELECT razon_social FROM proveedores WHERE id = ?`, [compra.proveedor_id])[0] || null)
      : null;
    return { ...compra, _items: items, proveedor_nombre: proveedor?.razon_social || null };
  }

  /**
   * Un remito viaja con sus items adentro: remito_items no tiene sync_status
   * propio, asi que no se puede pushear por su cuenta.
   */
  /** Una devolucion viaja con sus items: devolucion_items no tiene sync propio. */
  function denormalizeDevolucion(dev) {
    const items = window.SGA_DB.query(
      `SELECT di.*, p.nombre AS producto_nombre
       FROM devolucion_items di
       LEFT JOIN productos p ON p.id = di.producto_id
       WHERE di.devolucion_id = ?`,
      [dev.id]
    ) || [];
    return { ...dev, _items: items };
  }

  function denormalizeRemito(remito) {
    const items = window.SGA_DB.query(
      `SELECT ri.*, p.nombre AS producto_nombre
       FROM remito_items ri
       LEFT JOIN productos p ON p.id = ri.producto_id
       WHERE ri.remito_id = ?`,
      [remito.id]
    ) || [];
    const proveedor = remito.proveedor_id
      ? (window.SGA_DB.query(`SELECT razon_social FROM proveedores WHERE id = ?`, [remito.proveedor_id])[0] || null)
      : null;
    return { ...remito, _items: items, proveedor_nombre: proveedor?.razon_social || null };
  }

  function denormalizeOrden(orden) {
    const items = window.SGA_DB.query(
      `SELECT oi.*, p.nombre AS producto_nombre
       FROM orden_compra_items oi
       LEFT JOIN productos p ON p.id = oi.producto_id
       WHERE oi.orden_id = ?`,
      [orden.id]
    ) || [];
    return { ...orden, _items: items };
  }

  function denormalizePagoProveedor(pago) {
    const metodos = window.SGA_DB.query(
      `SELECT * FROM pagos_proveedores_metodos WHERE pago_id = ?`, [pago.id]
    ) || [];
    const imputaciones = window.SGA_DB.query(
      `SELECT * FROM imputaciones_pagos WHERE pago_id = ?`, [pago.id]
    ) || [];
    const items = window.SGA_DB.query(
      `SELECT * FROM pagos_proveedores_items WHERE pago_id = ?`, [pago.id]
    ) || [];
    const proveedor = pago.proveedor_id
      ? (window.SGA_DB.query(`SELECT razon_social FROM proveedores WHERE id = ?`, [pago.proveedor_id])[0] || null)
      : null;
    return { ...pago, _metodos: metodos, _imputaciones: imputaciones, _items: items,
             proveedor_nombre: proveedor?.razon_social || null };
  }

  function denormalizeGasto(gasto) {
    const items = window.SGA_DB.query(
      `SELECT * FROM gastos_items WHERE gasto_id = ?`, [gasto.id]
    ) || [];
    return { ...gasto, _items: items };
  }

  function denormalizeCuentaCorriente(cc) {
    const cliente = cc.cliente_id
      ? (window.SGA_DB.query(`SELECT nombre, apellido, telefono FROM clientes WHERE id = ?`, [cc.cliente_id])[0] || null)
      : null;
    return {
      ...cc,
      cliente_nombre: cliente ? `${cliente.nombre || ''} ${cliente.apellido || ''}`.trim() : null,
      cliente_telefono: cliente?.telefono || null,
    };
  }

  function denormalizeStock(stockRow) {
    const producto = window.SGA_DB.query(
      `SELECT nombre, stock_minimo, stock_alerta FROM productos WHERE id = ?`,
      [stockRow.producto_id]
    )[0] || {};
    return {
      ...stockRow,
      producto_nombre: producto.nombre || null,
      stock_minimo: producto.stock_minimo || 0,
      stock_alerta: producto.stock_alerta || 0,
    };
  }

  function denormalizePromocion(promo) {
    const items = window.SGA_DB.query(
      `SELECT pi.*, p.nombre AS producto_nombre
       FROM promocion_items pi
       LEFT JOIN productos p ON p.id = pi.producto_id
       WHERE pi.promocion_id = ?`,
      [promo.id]
    ) || [];
    return { ...promo, _items: items };
  }

  // ─── Apply functions para sincronización inicial (todas las colecciones) ────────

  function applyUsuarioFull(data) {
    // Faltaba este chequeo (encontrado 13/10/2026, al limpiar usuarios
    // "admin" duplicados): sin él, borrar un usuario localmente no alcanzaba
    // para que el borrado viajara -- 'usuarios' tampoco estaba en HIJOS_DE
    // (db.js), así que ni siquiera se podía dejar la marca. Mismo patrón que
    // el bug de 'remitos' (10/10/2026), pero acá faltaban las DOS mitades.
    if (window.SGA_DB.fueEliminado('usuarios', data.id)) return;
    if (tienePendienteLocal('usuarios', 'id = ?', [data.id])) return;

    // No pisar una contraseña vigente con una vieja: POS y admin-pos tienen
    // cada uno su propia copia local de `usuarios`, y esta función aplica la
    // fila ENTERA que llega de Firestore — incluido su password_hash, aunque
    // el cambio que la disparó haya sido, por ejemplo, tocar un permiso desde
    // la otra compu. Si esa otra compu tenía guardado un password_hash viejo
    // (nunca se le canjeó por el vigente), lo terminaba re-subiendo y pisando
    // la contraseña que sí funcionaba. password_updated_at solo se actualiza
    // cuando de verdad se cambia la clave (ver usuarios.js): si lo que llega
    // no trae uno, o el local es igual o más nuevo, se conserva la contraseña
    // local tal cual.
    const local = window.SGA_DB.query(
      `SELECT password_hash, password_updated_at FROM usuarios WHERE id = ?`, [data.id]
    )[0];

    let passwordHash = data.password_hash || null;
    let passwordUpdatedAt = data.password_updated_at || null;
    if (local && !(passwordUpdatedAt && (!local.password_updated_at || passwordUpdatedAt > local.password_updated_at))) {
      passwordHash = local.password_hash;
      passwordUpdatedAt = local.password_updated_at;
    }

    // firebase_uid queda fuera a propósito: es un campo vestigial (login es local,
    // no usa Firebase Auth) y evita choques de UNIQUE entre usuarios "demo" viejos.
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO usuarios
        (id, nombre, rol, sucursal_id, activo, username, password_hash, password_updated_at, permisos_json,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.nombre || '?', data.rol || 'cajero', data.sucursal_id || null,
       bool01(data.activo), data.username || null, passwordHash, passwordUpdatedAt,
       data.permisos_json || null, data.updated_at || new Date().toISOString()]
    );
  }

  function applyCodigoProveedorFull(data) {
    if (tienePendienteLocal('producto_codigo_proveedor', 'proveedor_id = ? AND codigo = ?', [data.proveedor_id, data.codigo])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO producto_codigo_proveedor
        (proveedor_id, codigo, producto_id, unidades_por_precio, sync_status, updated_at)
      VALUES (?,?,?,?,'synced',?)`,
      [data.proveedor_id, data.codigo, data.producto_id ?? null, data.unidades_por_precio ?? 1,
       data.updated_at || new Date().toISOString()]
    );
  }

  function applyCategoria(data) {
    if (tienePendienteLocal('categorias', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO categorias (id, nombre, comision_pct, sync_status, updated_at)
      VALUES (?,?,?,'synced',?)`,
      [data.id, data.nombre || '?', data.comision_pct || 0, data.updated_at || null]
    );
  }

  function applyProveedorFull(data) {
    if (tienePendienteLocal('proveedores', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO proveedores
        (id, razon_social, cuit, telefono, email, contacto_nombre, condicion_pago,
         tipo_proveedor, alias, condicion_iva, agente_retencion_iva, agente_retencion_iibb,
         condicion_compra, order_day, dia_entrega, activo, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.razon_social || '?', data.cuit || null, data.telefono || null,
       data.email || null, data.contacto_nombre || null, data.condicion_pago || null,
       data.tipo_proveedor || 'mercaderia', data.alias || null,
       data.condicion_iva || null, data.agente_retencion_iva ? 1 : 0,
       data.agente_retencion_iibb ? 1 : 0, data.condicion_compra || null,
       data.order_day ?? null, data.dia_entrega ?? null,
       bool01(data.activo), data.updated_at || null]
    );
  }

  function applyProductoFull(data) {
    if (window.SGA_DB.fueEliminado('productos', data.id)) return;
    if (tienePendienteLocal('productos', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO productos
        (id, nombre, descripcion, categoria_id, proveedor_principal_id, proveedor_alternativo_id,
         producto_madre_id, es_madre, precio_independiente, costo, precio_venta,
         comision_pct_override, unidad_medida, stock_minimo, stock_alerta,
         cant_pedido, pedido_unidad, unidad_compra, unidades_por_paquete_compra,
         unidad_venta, costo_paquete, precio_lista_por, precio_lista_divisor,
         hereda_costo, hereda_precio, es_oferta, oferta_desde, oferta_hasta,
         activo, fecha_alta, iva, markup_fijo, imagen, fecha_modificacion,
         pedido_unidades_por_paquete, ultima_impresion_etiqueta, ultima_modificacion_precio, precio_revisado_en,
         pausa_reposicion, pausa_reposicion_hasta, pausa_reposicion_motivo, pausa_reposicion_desde,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.nombre || '?', data.descripcion || null,
       data.categoria_id || null, data.proveedor_principal_id || null, data.proveedor_alternativo_id || null,
       data.producto_madre_id || null, data.es_madre ? 1 : 0, data.precio_independiente ? 1 : 0,
       data.costo || 0, data.precio_venta || 0,
       data.comision_pct_override || null, data.unidad_medida || 'unidad',
       data.stock_minimo || 0, data.stock_alerta || 0,
       data.cant_pedido || 0, data.pedido_unidad || 'unidad',
       data.unidad_compra || 'Unidad', data.unidades_por_paquete_compra || 1,
       data.unidad_venta || 'Unidad', data.costo_paquete || 0,
       data.precio_lista_por || 'Por unidad de compra', data.precio_lista_divisor || 1,
       bool01(data.hereda_costo), bool01(data.hereda_precio),
       data.es_oferta ? 1 : 0, data.oferta_desde || null, data.oferta_hasta || null,
       bool01(data.activo), data.fecha_alta || null, data.iva || null,
       data.markup_fijo ?? null,
       data.imagen || null, data.fecha_modificacion || null,
       data.pedido_unidades_por_paquete ?? null,
       data.ultima_impresion_etiqueta || null,
       // ultima_modificacion_precio alimenta las etiquetas sugeridas: sin ella,
       // la maquina que recibe no se entera de que hay que reimprimir.
       data.ultima_modificacion_precio || null,
       data.precio_revisado_en || null,
       // Sin estas cuatro, pausabas un producto en el local y en la otra
       // maquina seguia apareciendo en las ordenes de compra.
       data.pausa_reposicion ? 1 : 0,
       data.pausa_reposicion_hasta || null,
       data.pausa_reposicion_motivo || null,
       data.pausa_reposicion_desde || null,
       data.updated_at || null]
    );

    // Reemplazo completo de codigos y sustitutos: sin esto, quitar un codigo de
    // barras o sacar un producto de su grupo no viajaba — el registro seguia
    // existiendo del otro lado porque solo se insertaba, nunca se borraba.
    if (Array.isArray(data.codigos_barras)) {
      window.SGA_DB.run(`DELETE FROM codigos_barras WHERE producto_id = ?`, [data.id]);
    }
    if (Array.isArray(data.producto_sustitutos)) {
      window.SGA_DB.run(`DELETE FROM producto_sustitutos WHERE producto_id = ?`, [data.id]);
    }

    for (const cb of (data.codigos_barras || [])) {
      try {
        window.SGA_DB.run(`
          INSERT OR IGNORE INTO codigos_barras (id, producto_id, codigo, es_principal)
          VALUES (?,?,?,?)`,
          [cb.id, data.id, cb.codigo, cb.es_principal ? 1 : 0]
        );
      } catch (_) {}
    }

    for (const s of (data.producto_sustitutos || [])) {
      try {
        window.SGA_DB.run(`
          INSERT OR REPLACE INTO producto_sustitutos (producto_id, sustituto_id, referencia_id, activo, fecha_asignacion)
          VALUES (?,?,?,?,?)`,
          [data.id, s.sustituto_id, s.referencia_id, s.activo ? 1 : 0, s.fecha_asignacion || null]
        );
      } catch (_) {}
    }
  }

  function applyClienteFull(data) {
    if (tienePendienteLocal('clientes', 'id = ?', [data.id])) return;

    // INSERT OR REPLACE reescribe la fila entera: cualquier columna que no se
    // liste vuelve a su DEFAULT. Aca se listaban 8 de 16, asi que cada pull
    // reseteaba tope_deuda a 10000, sacaba al cliente de su lote
    // (cliente_master_id / es_master) y borraba direccion, lote, observaciones,
    // ultima_visita y codigo_viejo. El limite de fiado no es que no viajaba: se
    // destruia al sincronizar.
    //
    // Ademas, si el documento que baja no trae un campo (quedo escrito por una
    // version anterior), se conserva el valor local en vez de pisarlo con null.
    const prev = window.SGA_DB.query(
      `SELECT * FROM clientes WHERE id = ?`, [data.id]
    )[0] || {};

    const val = (campo, def = null) => {
      if (data[campo] !== undefined && data[campo] !== null) return data[campo];
      if (prev[campo] !== undefined && prev[campo] !== null) return prev[campo];
      return def;
    };
    const flag = (campo, def) => {
      if (data[campo] !== undefined && data[campo] !== null) return data[campo] ? 1 : 0;
      if (prev[campo] !== undefined && prev[campo] !== null) return prev[campo] ? 1 : 0;
      return def;
    };

    window.SGA_DB.run(`
      INSERT OR REPLACE INTO clientes
        (id, nombre, apellido, telefono, email, dni, fecha_alta, activo,
         direccion, lote, tope_deuda, cliente_master_id, es_master,
         ultima_visita, codigo_viejo, observaciones,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, val('nombre', '?'), val('apellido'), val('telefono'),
       val('email'), val('dni'), val('fecha_alta'), flag('activo', 1),
       val('direccion'), val('lote'), val('tope_deuda', 10000),
       val('cliente_master_id'), flag('es_master', 0),
       val('ultima_visita'), val('codigo_viejo'), val('observaciones'),
       val('updated_at')]
    );
  }

  // SOLO se llama desde el bootstrap de un dispositivo nuevo (initialSyncFromFirestore,
  // ESSENTIAL_COLLECTIONS) — ver el comentario en PULL_SOURCES/MONITOR_SOURCES sobre por
  // qué 'stock' ya no se aplica en el ciclo continuo. La guarda anti-pisada sigue acá por
  // las dudas (un dispositivo nuevo no debería tener nada 'pending' todavía, pero si lo
  // tuviera, gana lo local igual que en cualquier otra tabla).
  function applyStockFull(data) {
    if (tienePendienteLocal('stock', 'producto_id = ? AND sucursal_id = ?', [data.producto_id, data.sucursal_id || (window.SK_SUCURSAL_FIREBASE_ID || 'sucursal-1')])) return;
    window.SGA_DB.bootstrapStockAbsoluto(
      data.producto_id, data.sucursal_id || (window.SK_SUCURSAL_FIREBASE_ID || 'sucursal-1'),
      data.cantidad || 0,
      { fechaModificacion: data.fecha_modificacion || null, updatedAt: data.updated_at || null }
    );
  }

  // Movimiento de stock que llega de la otra compu (ledger etapa 2). Append-only e
  // idempotente por id — nunca hay nada que "pisar", así que no hace falta la guarda
  // anti-pisada (tienePendienteLocal) que usa el resto de los applyX: dos compus pueden
  // mandar movimientos del MISMO producto al mismo tiempo sin que ninguno se pierda.
  function applyStockMovimiento(data) {
    window.SGA_DB.aplicarMovimientoStock(data);
  }

  // Historial de precios: solo INSERT OR IGNORE (ver db.js aplicarPrecioHistorial). A
  // proposito NO escribe en productos: el costo/precio actual ya viaja por la sync de
  // productos; esto es solo el registro de cambios.
  function applyPrecioHistorial(data) {
    window.SGA_DB.aplicarPrecioHistorial(data);
  }

  function applyAcceso(data) {
    window.SGA_DB.aplicarAcceso(data);
  }

  function applyMedioCobroFull(data) {
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO medios_cobro (id, nombre, icono, activo, orden, sync_status, updated_at)
      VALUES (?,?,?,?,?,'synced',?)`,
      [data.id, data.nombre || '?', data.icono || '', bool01(data.activo),
       data.orden || 0, data.updated_at || null]
    );
  }

  function applySucursalFull(data) {
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO sucursales (id, nombre, direccion, activa, sync_status, updated_at)
      VALUES (?,?,?,?,'synced',?)`,
      [data.id, data.nombre || '?', data.direccion || null,
       bool01(data.activa), data.updated_at || null]
    );
  }

  function applySesionCajaFull(data) {
    if (tienePendienteLocal('sesiones_caja', 'id = ?', [data.id])) return;

    // La sesion de caja la maneja UNA compu (la del local: abre, cuenta los
    // billetes y cierra). Ahora que el POS tambien recibe sesiones desde el admin,
    // una copia que llega puede estar VIEJA y no puede deshacer lo que ya paso
    // aca: ni reabrir una caja que ya se cerro (se perderia el cierre y la
    // diferencia), ni borrar el recuento de billetes que la cajera tiene en curso.
    // (La caja esperada no se lee de esta fila: se suma desde ventas/egresos/
    // ingresos, ver caja.js getTotalesSesion.)
    const local = window.SGA_DB.query(
      `SELECT estado, detalle_billetes FROM sesiones_caja WHERE id = ?`, [data.id]
    )[0];
    if (local && local.estado === 'cerrada' && (data.estado || 'abierta') !== 'cerrada') return;
    const detalleBilletes = data.detalle_billetes || local?.detalle_billetes || null;

    window.SGA_DB.run(`
      INSERT OR REPLACE INTO sesiones_caja
        (id, sucursal_id, usuario_apertura_id, usuario_cierre_id,
         fecha_apertura, fecha_cierre, saldo_inicial,
         total_efectivo, total_mercadopago, total_tarjeta,
         total_transferencia, total_cuenta_corriente,
         total_egresos, saldo_final_esperado, saldo_final_real,
         diferencia, detalle_billetes, estado, cierre_automatico,
         sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null,
       data.usuario_apertura_id || null, data.usuario_cierre_id || null,
       data.fecha_apertura || null, data.fecha_cierre || null,
       data.saldo_inicial || 0,
       data.total_efectivo || 0, data.total_mercadopago || 0,
       data.total_tarjeta || 0, data.total_transferencia || 0,
       data.total_cuenta_corriente || 0, data.total_egresos || 0,
       data.saldo_final_esperado || 0, data.saldo_final_real ?? null,
       data.diferencia ?? null, detalleBilletes,
       data.estado || 'abierta', data.cierre_automatico ? 1 : 0,
       data.updated_at || null]
    );
  }

  function applyEgresoCajaFull(data) {
    // El egreso de un pago en efectivo que se anulo con la caja abierta se
    // borra con marca (ver anularPago): que un documento viejo no lo reviva.
    if (window.SGA_DB.fueEliminado('egresos_caja', data.id)) return;
    if (tienePendienteLocal('egresos_caja', 'id = ?', [data.id])) return;
    window.SGA_DB.run(`
      INSERT OR REPLACE INTO egresos_caja
        (id, sesion_caja_id, monto, descripcion, fecha, usuario_id,
         tipo, proveedor_id, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sesion_caja_id || null,
       data.monto || 0, data.descripcion || null,
       data.fecha || null, data.usuario_id || null,
       // tipo distingue un pago a proveedor de un egreso comun; sin el, del
       // otro lado todos se veian igual.
       data.tipo || null, data.proveedor_id || null,
       data.updated_at || new Date().toISOString()]
    );
  }

  // Marca de borrado recibida del otro lado: se guarda la marca y se aplica el
  // DELETE. La marca queda para que un documento viejo que siga en Firestore no
  // reviva el registro (ver la consulta a fueEliminado en cada applyX).
  function applyEliminacion(data) {
    const tabla = data.tabla;
    const regId = data.registro_id;
    if (!tabla || !regId) return;

    window.SGA_DB.run(`
      INSERT OR REPLACE INTO eliminaciones
        (id, tabla, registro_id, fecha, usuario_id, sync_status, updated_at)
      VALUES (?,?,?,?,?, 'synced', ?)`,
      [data.id || (tabla + ':' + regId), tabla, regId,
       data.fecha || null, data.usuario_id || null,
       data.updated_at || new Date().toISOString()]
    );

    const ok = window.SGA_DB.aplicarEliminacion(tabla, regId);
    if (ok) console.log('🗑️  Borrado sincronizado:', tabla, regId);
  }

  function applyVentaFull(data) {
    if (tienePendienteLocal('ventas', 'id = ?', [data.id])) return;

    window.SGA_DB.run(`
      INSERT OR REPLACE INTO ventas
        (id, sucursal_id, sesion_caja_id, cliente_id, usuario_id,
         fecha, subtotal, descuento, descuento_redondeo, total, estado, sync_status, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'synced',?)`,
      [data.id, data.sucursal_id || null, data.sesion_caja_id || null,
       data.cliente_id || null, data.usuario_id || null,
       data.fecha, data.subtotal || 0, data.descuento || 0, data.descuento_redondeo || 0,
       data.total || 0, data.estado || 'completada', data.updated_at || null]
    );

    // Los hijos viajan como el conjunto COMPLETO y actual: hay que reemplazar, no
    // solo insertar. Al editar una venta en el POS (pos.js, "✏️ Editar") se
    // borran las lineas y se reinsertan con ids NUEVOS; sin este DELETE el otro
    // lado quedaba con las lineas viejas mas las nuevas (venta duplicada en
    // informes y en el desglose de pagos de la caja). Mismo criterio que
    // applyCompra / applyRemito / applyDevolucion.
    window.SGA_DB.run(`DELETE FROM venta_items WHERE venta_id = ?`, [data.id]);
    window.SGA_DB.run(`DELETE FROM venta_pagos WHERE venta_id = ?`, [data.id]);
    window.SGA_DB.run(`DELETE FROM venta_promociones WHERE venta_id = ?`, [data.id]);

    for (const item of (data.items || [])) {
      try {
        window.SGA_DB.run(`
          INSERT OR REPLACE INTO venta_items
            (id, venta_id, producto_id, cantidad, precio_unitario,
             costo_unitario, descuento_item, subtotal, comision_pct)
          VALUES (?,?,?,?,?,?,?,?,?)`,
          [item.id, data.id, item.producto_id || null,
           item.cantidad || 0, item.precio_unitario || 0,
           item.costo_unitario || item.costo_actual || 0,
           item.descuento_item || 0, item.subtotal || 0,
           item.comision_pct || 0]
        );
      } catch (_) {}
    }

    for (const pago of (data.pagos || [])) {
      try {
        window.SGA_DB.run(`
          INSERT OR REPLACE INTO venta_pagos (id, venta_id, medio, monto, referencia)
          VALUES (?,?,?,?,?)`,
          [pago.id, data.id, pago.medio, pago.monto || 0, pago.referencia || null]
        );
      } catch (_) {}
    }

    for (const promo of (data.promos || [])) {
      try {
        window.SGA_DB.run(`
          INSERT OR REPLACE INTO venta_promociones
            (id, venta_id, promocion_id, veces, descuento_aplicado, fecha,
             sync_status, updated_at)
          VALUES (?,?,?,?,?,?,'synced',?)`,
          [promo.id, data.id, promo.promocion_id || null, promo.veces || 1,
           promo.descuento_aplicado || 0, promo.fecha || null,
           promo.updated_at || new Date().toISOString()]
        );
      } catch (_) {}
    }
  }

  // ─── Sync incremental de datos de monitoreo (solo ADMIN_MODE) ────────────────

  // El cursor de syncMonitoringData (ver mas abajo) es compuesto: { synced_at, id }.
  // Un cursor VIEJO (de antes de este fix, 19/10/2026) es un string _synced_at suelto
  // en localStorage -- se interpreta como { synced_at: <ese valor>, id: '' }. '' ordena
  // antes que cualquier id real de Firestore, asi que el primer ciclo post-fix vuelve a
  // pedir (y reaplica -- inofensivo, INSERT OR IGNORE/REPLACE) cualquier documento
  // empatado justo en ese limite, en vez de arriesgarse a perderlo en la migracion.
  function leerCursorMonitor(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.synced_at) return parsed;
    } catch (_) { /* formato viejo: string suelto, cae al return de abajo */ }
    return { synced_at: raw, id: '' };
  }

  // El cursor avanza por _synced_at, que pone el reloj de la compu que SUBE. Un documento que llega a
  // la nube con una hora anterior al cursor (reloj atrasado, subida demorada por mala conexion) no se
  // pedia nunca mas. Por eso en cada ciclo se vuelve a leer lo de los ultimos minutos y, una vez por
  // dia, lo de los ultimos 3 dias. Reaplicar un documento ya aplicado no cambia nada.
  const RELEER_RECIENTE_MS = 20 * 60 * 1000;
  const BARRIDO_MS         = 72 * 60 * 60 * 1000;
  const BARRIDO_CADA_MS    = 24 * 60 * 60 * 1000;
  const BARRIDO_KEY        = 'admin_monitor_barrido_at';

  // Relee [desde, hasta] sin tocar el cursor. Devuelve cuantos registros NUEVOS aparecieron.
  async function releerAtrasados(name, applyFn, desde, hasta) {
    const existe = (id) => window.SGA_DB.query(`SELECT 1 AS x FROM ${name} WHERE id = ? LIMIT 1`, [id]).length > 0;
    let nuevos = 0, ultimo = null, cantidad;
    do {
      let q = firestoreDb.collection(name)
        .where('_synced_at', '>=', desde).where('_synced_at', '<=', hasta).orderBy('_synced_at');
      if (ultimo) q = q.startAfter(ultimo);
      const snap = await q.limit(200).get();
      cantidad = snap.size;
      for (const doc of snap.docs) {
        try {
          const estaba = existe(doc.id);
          applyFn(doc.data());
          if (!estaba && existe(doc.id)) nuevos++;
        } catch (err) { console.warn(`Monitor relectura (${name}):`, err.message); }
      }
      ultimo = snap.docs[snap.docs.length - 1];
    } while (cantidad >= 200);
    return nuevos;
  }

  async function syncMonitoringData() {
    if (!firestoreDb) return 0;

    const ahoraMs = Date.now();
    const tocaBarrido = ahoraMs - (Date.parse(localStorage.getItem(BARRIDO_KEY)) || 0) >= BARRIDO_CADA_MS;
    let barridoCompleto = true;

    // Cursor propio por coleccion (antes era uno solo compartido, pisado a
    // "ahora" al final de CADA corrida sin importar si algun documento se
    // habia descartado por choque local -- eso invalidaba en el acto la
    // proteccion de mas abajo: el proximo ciclo ya arrancaba despues de ese
    // documento y no volvia a pedirlo nunca mas. Con fallback al valor viejo
    // compartido para no re-traer 90 dias de golpe en el primer uso post-fix.
    const cursorViejoCompartido = leerCursorMonitor(localStorage.getItem('admin_monitor_sync_at'));
    let total = 0;

    // En un celular (ver MOBILE_SKIP_COLLECTIONS más arriba), saltear acá
    // también — sin esto, el sync periódico de cada 5 min iba a volver a
    // traer estas colecciones aunque el pre-login o el pull inicial ya las
    // hubieran salteado.
    const sources = isMobileAdminPos()
      ? MONITOR_SOURCES.filter(s => !MOBILE_SKIP_COLLECTIONS.includes(s.name))
      : MONITOR_SOURCES;

    for (const { name, applyFn } of sources) {
      const cursorKey = `admin_monitor_sync_at:${name}`;
      try {
        let cursor = leerCursorMonitor(localStorage.getItem(cursorKey)) || cursorViejoCompartido;
        if (!cursor) {
          // Primera vez: últimos 90 días
          const desde = new Date();
          desde.setDate(desde.getDate() - 90);
          cursor = { synced_at: desde.toISOString(), id: '' };
        }

        const desde = new Date(ahoraMs - (tocaBarrido ? BARRIDO_MS : RELEER_RECIENTE_MS)).toISOString();
        if (desde < cursor.synced_at) {
          try { total += await releerAtrasados(name, applyFn, desde, cursor.synced_at); }
          catch (err) { barridoCompleto = false; console.warn(`Monitor relectura skip (${name}):`, err.message); }
        }

        // Paginar con cursor real (orderBy + avanzar al ultimo _synced_at+id visto) en
        // vez de un solo limit(): un lote grande (ej. importacion masiva en POS) puede
        // superar los 200/500 de una sola tanda. Si no se agota aca, al mover el cursor
        // a "ahora" al final, lo que quedo afuera del batch se perderia para siempre.
        //
        // El desempate por id (FieldPath.documentId(), unico por definicion) es el fix
        // del 19/10/2026: varios documentos pueden compartir el MISMO _synced_at exacto
        // (ej. los movimientos de stock de una sola compra con varios items, todos
        // escritos en el mismo batch.commit()) -- un simple `where('_synced_at', '>',
        // cursor)` sobre un valor NO UNICO deja afuera PARA SIEMPRE a los que empatan con
        // el cursor ya guardado, sin ningun aviso (encontrado via auditarHuerfanosAdmin:
        // 20 stock_movimientos de 3 compras distintas nunca habian llegado a Admin-POS).
        // Sin id previo (primera corrida, o migrando un cursor viejo -- ver
        // leerCursorMonitor), startAfter(valor, '') tira un error de Firestore
        // ("document path invalido"): un id vacio no arma un path valido. Para
        // ese caso se filtra por '>=' en vez de dar un cursor -- no hace falta
        // desempatar un id que todavia no existe, y el campo del filtro
        // coincide con el primer orderBy (requisito de Firestore).
        let batchSize;
        do {
          let q = firestoreDb.collection(name);
          if (!cursor.id) q = q.where('_synced_at', '>=', cursor.synced_at);
          q = q.orderBy('_synced_at').orderBy(firebase.firestore.FieldPath.documentId());
          if (cursor.id) q = q.startAfter(cursor.synced_at, cursor.id);
          const snap = await q.limit(200).get();

          batchSize = snap.size;
          if (batchSize === 0) break;

          const cursorAntes = cursor;
          for (const doc of snap.docs) {
            try {
              ultimoSkipPorPendiente = false;
              applyFn(doc.data());
              total++;
              // Si choco con un cambio local sin subir, NO se avanza el
              // cursor mas alla de este punto -- se vuelve a pedir en el
              // proximo ciclo hasta que el cambio local se suba. Los
              // documentos mas nuevos de esta misma tanda igual se aplican
              // ahora (reaplicarlos despues es inofensivo, INSERT OR REPLACE).
              if (!ultimoSkipPorPendiente) cursor = { synced_at: doc.data()._synced_at, id: doc.id };
            }
            catch (err) { console.warn(`Monitor apply error (${name}):`, err.message); }
          }
          localStorage.setItem(cursorKey, JSON.stringify(cursor));
          // Si nada avanzo, repetir la misma consulta trae la misma tanda de
          // nuevo sin progreso -- cortar para no loopear dentro de esta corrida.
          if (cursor === cursorAntes) break;
        } while (batchSize >= 200);
      } catch (err) {
        console.warn(`Monitor sync skip (${name}):`, err.message);
      }
    }

    if (tocaBarrido && barridoCompleto) localStorage.setItem(BARRIDO_KEY, new Date(ahoraMs).toISOString());

    if (total > 0) console.log(`📡 Monitor sync: ${total} registros actualizados`);

    // Cerrar sesiones fantasma: abiertas localmente sin ventas, cuando otra sesión abierta sí tiene ventas
    closeOrphanSessions();

    return total;
  }

  function closeOrphanSessions() {
    if (!window.SGA_DB) return;
    try {
      // Si hay múltiples sesiones abiertas, cerrar las que no tienen ventas
      const openSessions = window.SGA_DB.query(
        `SELECT id FROM sesiones_caja WHERE estado = 'abierta'`
      );
      if (openSessions.length <= 1) return;

      // Sesiones abiertas con al menos una venta
      const withVentas = window.SGA_DB.query(
        `SELECT DISTINCT sesion_caja_id AS id FROM ventas
         WHERE sesion_caja_id IN (SELECT id FROM sesiones_caja WHERE estado = 'abierta')`
      );
      if (withVentas.length === 0) return;

      const keepIds = new Set(withVentas.map(r => r.id));
      const toClose = openSessions.filter(r => !keepIds.has(r.id));
      for (const { id } of toClose) {
        window.SGA_DB.run(
          `UPDATE sesiones_caja SET estado = 'cerrada' WHERE id = ?`, [id]
        );
        console.log(`🧹 Sesión fantasma cerrada en admin-pos: ${id}`);
      }
    } catch (e) {
      console.warn('closeOrphanSessions error:', e.message);
    }
  }

  // ─── Sincronización inicial completa (admin-pos primer arranque) ──────────────

  // Conecta a Firestore si todavía no hay una conexión abierta (initialSync
  // completo, pullUsuariosOnly, etc. la comparten). Separado de
  // initialSyncFromFirestore para poder conectar sin arrastrar las ~28
  // colecciones completas cuando solo hace falta una.
  async function ensureFirestoreConnected(report) {
    if (initialized && firestoreDb) return true;
    const cfg = window.FIREBASE_CONFIG;
    if (!cfg || cfg.apiKey.startsWith('REEMPLAZAR')) {
      report('Firebase no configurado — se omite sincronización inicial.');
      return false;
    }
    try {
      if (!firebase.apps.length) firebase.initializeApp(cfg);
      const db = firebase.firestore();
      if (!firebase.auth().currentUser) {
        await firebase.auth().signInAnonymously();
      }
      firestoreDb = db;
      initialized = true;
      return true;
    } catch (err) {
      report('Error conectando a Firebase: ' + err.message);
      throw err;
    }
  }

  // Trae una sola colección completa, página por página — el cuerpo del
  // loop que antes vivía inline en initialSyncFromFirestore, factorizado
  // para poder reusarlo también en pullUsuariosOnly() (ver más abajo).
  // Devuelve false si la colección no se pudo bajar entera (se corta la conexión, falla la consulta).
  async function syncCollectionFull(name, applyFn, label, report) {
    let count = 0;
    let lastDoc = null;
    let completa = true;

    while (true) {
      let q = firestoreDb.collection(name).orderBy('updated_at', 'desc').limit(500);
      if (lastDoc) q = q.startAfter(lastDoc);

      let snap;
      try {
        snap = await q.get();
      } catch (err) {
        // Si no hay índice u otro error, intentar sin orden
        try {
          let q2 = firestoreDb.collection(name).limit(500);
          if (lastDoc) q2 = q2.startAfter(lastDoc);
          snap = await q2.get();
        } catch (err2) {
          console.warn(`Sync skip (${name}):`, err2.message);
          completa = false;
          break;
        }
      }

      if (snap.empty) break;

      for (const doc of snap.docs) {
        try { applyFn(doc.data()); count++; }
        catch (err) { console.warn(`Apply error (${name} ${doc.id}):`, err.message); }
      }

      report(`${label}: ${count} registros...`);
      lastDoc = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < 500) break;
    }

    report(`✓ ${label}: ${count}`);
    return completa;
  }

  // Pull liviano de UNA sola colección (usuarios) — para el pre-login de
  // Admin-POS en un dispositivo nuevo (ver views/login.html). Antes ese
  // pre-login llamaba a initialSyncFromFirestore() completo: en una base
  // real, con meses de ventas/compras acumuladas, eso podía tardar minutos
  // en una conexión de celular ANTES de dejar ni siquiera intentar el
  // login. Acá solo hace falta la contraseña real, que viaja en
  // `usuarios` — el resto de las ~28 colecciones se sigue trayendo igual
  // que siempre, pero DESPUÉS de loguearse (admin-pos/index.html ya tiene
  // su propio overlay "Descargando datos..." para eso).
  async function pullUsuariosOnly(progressFn = () => {}) {
    const report = (msg) => { progressFn(msg); console.log('🔄 Pull usuarios:', msg); };
    const ok = await ensureFirestoreConnected(report);
    if (!ok) return;
    await syncCollectionFull('usuarios', applyUsuarioFull, 'Usuarios', report);
  }

  // soloHistorial: retoma una descarga que quedó cortada (se cerró o recargó la página). El
  // catálogo ya está, así que no se vuelve a bajar ni a bloquear la pantalla.
  async function initialSyncFromFirestore(progressFn = () => {}, { soloHistorial = false } = {}) {
    const report = (msg) => { progressFn(msg); console.log('🔄 Initial Sync:', msg); };
    const ok = await ensureFirestoreConnected(report);
    if (!ok) return;
    // La marca se pone ANTES de bajar nada: si se corta en cualquier punto, el próximo arranque lo sabe.
    if (!soloHistorial) await window.SGA_DB.marcarHistorialPendiente(true);

    const COLLECTIONS = [
      // Las marcas de borrado van PRIMERO: sin ellas un dispositivo nuevo bajaba
      // todos los documentos, incluso los de productos/promociones/ordenes ya
      // borrados (el documento sigue en Firestore), y los resucitaba.
      { name: 'eliminaciones',     applyFn: applyEliminacion,      label: 'Borrados' },
      { name: 'usuarios',          applyFn: applyUsuarioFull,      label: 'Usuarios' },
      { name: 'producto_codigo_proveedor', applyFn: applyCodigoProveedorFull, label: 'Matcheo códigos proveedor' },
      { name: 'categorias',        applyFn: applyCategoria,        label: 'Categorías' },
      { name: 'proveedores',       applyFn: applyProveedorFull,    label: 'Proveedores' },
      { name: 'productos',         applyFn: applyProductoFull,     label: 'Productos' },
      { name: 'clientes',          applyFn: applyClienteFull,      label: 'Clientes' },
      { name: 'stock',             applyFn: applyStockFull,        label: 'Stock' },
      { name: 'sesiones_caja',     applyFn: applySesionCajaFull,   label: 'Sesiones de caja' },
      { name: 'egresos_caja',      applyFn: applyEgresoCajaFull,   label: 'Egresos' },
      { name: 'ventas',            applyFn: applyVentaFull,        label: 'Ventas' },
      { name: 'compras',           applyFn: applyCompra,           label: 'Compras' },
      { name: 'remitos',           applyFn: applyRemito,           label: 'Remitos' },
      { name: 'devoluciones',      applyFn: applyDevolucion,       label: 'Devoluciones' },
      { name: 'stock_ajustes',     applyFn: applyStockAjuste,      label: 'Ajustes de stock' },
      // El ledger de movimientos (etapa 2): crece con el TIEMPO de uso, no con la cantidad
      // de productos — va al lote de fondo, igual que ventas/compras. 'stock' (arriba, en
      // ESSENTIAL_COLLECTIONS) ya le dio a este dispositivo un numero USABLE de entrada;
      // apenas llegue el primer movimiento de un producto, ese numero se recalcula desde
      // la suma real de movimientos (ver aplicarMovimientoStock en db.js).
      { name: 'stock_movimientos', applyFn: applyStockMovimiento,  label: 'Movimientos de stock' },
      // Crece con el tiempo de uso (historial) -> lote de fondo, como el resto.
      { name: 'precios_historial', applyFn: applyPrecioHistorial,  label: 'Historial de precios' },
      // Crece con el tiempo de uso (una fila por login/logout) -> lote de fondo.
      { name: 'accesos_usuarios',  applyFn: applyAcceso,           label: 'Accesos de usuarios' },
      { name: 'ubicaciones_stock',    applyFn: applyUbicacionStock, label: 'Ubicaciones de stock' },
      { name: 'control_stock_tandas', applyFn: applyControlTanda,   label: 'Tandas de control' },
      { name: 'control_stock_items',  applyFn: applyControlItem,    label: 'Conteos de stock' },
      { name: 'gastos_pagos',      applyFn: applyGastoPago,        label: 'Pagos de gastos' },
      { name: 'system_config',     applyFn: applySystemConfig,     label: 'Configuración' },
      { name: 'flujo_forecast',    applyFn: applyFlujoForecast,    label: 'Flujo — proyección' },
      { name: 'flujo_liquidar',    applyFn: applyFlujoLiquidar,    label: 'Flujo — a liquidar' },
      { name: 'flujo_pagos_prov',  applyFn: applyFlujoPagoProv,    label: 'Flujo — pagos a proveedores' },
      { name: 'ordenes_compra',    applyFn: applyOrdenCompra,      label: 'Órdenes' },
      { name: 'gastos',            applyFn: applyGasto,            label: 'Gastos' },
      { name: 'promociones',       applyFn: applyPromocion,        label: 'Promociones' },
      { name: 'pagos_proveedores', applyFn: applyPagoProveedor,    label: 'Pagos proveedores' },
      { name: 'consumo_interno',   applyFn: applyConsumoInternoFull, label: 'Consumo interno' },
      { name: 'pedidos_abiertos',  applyFn: applyPedidoAbierto,    label: 'Ventas pausadas' },
      { name: 'compras_pausadas',  applyFn: applyCompraPausada,    label: 'Compras pausadas' },
      { name: 'ajustes_precio_pendientes', applyFn: applyAjustePrecioPendiente, label: 'Ajustes de precio pendientes' },
      { name: 'sugerencias',       applyFn: applySugerencia,       label: 'Consultas y sugerencias' },
      { name: 'ingresos_caja',     applyFn: applyIngresoCaja,      label: 'Ingresos de caja' },
      { name: 'cuenta_corriente',  applyFn: applyCuentaCorriente,  label: 'Cuenta corriente' },
      { name: 'medios_cobro',      applyFn: applyMedioCobroFull,   label: 'Medios de pago' },
      { name: 'sucursales',        applyFn: applySucursalFull,     label: 'Cajas' },
    ];

    // En un celular, saltear las colecciones que ninguna de las 5 áreas
    // mobile usa (ver MOBILE_SKIP_COLLECTIONS) — no tiene sentido bajarlas
    // completas a un dispositivo que nunca las va a mostrar.
    const collectionsToSync = isMobileAdminPos()
      ? COLLECTIONS.filter(c => !MOBILE_SKIP_COLLECTIONS.includes(c.name))
      : COLLECTIONS;

    // Catálogo primero, bloqueante (17/9/2026): usuarios/categorías/
    // proveedores/productos/stock/medios_cobro/sucursales crecen con la
    // CANTIDAD de productos/proveedores, no con el tiempo — son chicas sin
    // importar cuántos años de historia tenga el negocio, así que siempre
    // son rápidas. El resto (ventas, compras, movimientos de stock, etc.)
    // es justamente lo que se vuelve enorme con meses/años de uso real —
    // antes bloqueaba la pantalla completa detrás de "Descargando datos..."
    // hasta terminar TODO, y en producción real eso podía tardar minutos
    // sin dejar ni siquiera entrar. Ahora ese resto sigue bajando solo,
    // en segundo plano, DESPUÉS de que quien llama a esta función ya
    // recibió el control (ver syncHistoricalInBackground más abajo) — el
    // usuario ya puede usar Productos/Inicio mientras tanto; recién
    // Proveedores/Órdenes/Informes pueden verse incompletos hasta que
    // termine (el saldo de un proveedor, por ejemplo, depende de compras/
    // gastos/pagos, que están en el lote de fondo).
    const essential  = collectionsToSync.filter(c => ESSENTIAL_COLLECTIONS.has(c.name));
    const historical = collectionsToSync.filter(c => !ESSENTIAL_COLLECTIONS.has(c.name));

    if (!soloHistorial) {
      for (const { name, applyFn, label } of essential) {
        report(`Descargando ${label}...`);
        await syncCollectionFull(name, applyFn, label, report);
      }
      report('Catálogo listo — el resto del historial sigue bajando de fondo.');
    }

    syncHistoricalInBackground(historical); // fire-and-forget a propósito, no se espera
  }

  // Colecciones "catálogo": su tamaño depende de CUÁNTOS productos/
  // proveedores existen, no de CUÁNTO TIEMPO lleva operando el negocio —
  // por eso son seguras de esperar antes de dejar entrar a la app.
  const ESSENTIAL_COLLECTIONS = new Set([
    'eliminaciones', 'usuarios', 'categorias', 'proveedores', 'productos', 'stock',
    'medios_cobro', 'sucursales',
  ]);

  let historicalSyncPromise = null;

  // El resto del catálogo (ventas, compras, movimientos de stock, etc.) —
  // corre DESPUÉS de que initialSyncFromFirestore ya le devolvió el control
  // a quien la llamó (la app ya está renderizada, el overlay bloqueante ya
  // se cerró). Usa el badge de sync existente (🟡 mientras corre, 🟢 al
  // terminar) en vez de un progressFn — ese ya no tiene overlay del otro
  // lado escuchándolo para cuando esto arranca.
  function syncHistoricalInBackground(historical) {
    if (!historical.length) return Promise.resolve();
    updateSyncBadge('pending');
    avisoDescarga(true);
    historicalSyncPromise = (async () => {
      let completo = true;
      for (const { name, applyFn, label } of historical) {
        try {
          const entera = await syncCollectionFull(name, applyFn, label,
            (msg) => console.log('🔄 Historial (fondo):', msg));
          if (!entera) completo = false;
        } catch (err) {
          completo = false;
          console.warn(`Historial de fondo (${name}) falló:`, err.message);
        }
      }
      closeOrphanSessions();
      avisoDescarga(false);
      if (completo) {
        await window.SGA_DB.marcarHistorialPendiente(false);
        updateSyncBadge('ok');
        console.log('✅ Historial completo sincronizado de fondo.');
      } else {
        updateSyncBadge('error');
        console.warn('⚠️ El historial quedó incompleto: se reintenta en el próximo arranque.');
      }
    })();
    return historicalSyncPromise;
  }

  // Mientras baja el historial el stock y los saldos se ven incompletos: tiene que notarse.
  function avisoDescarga(visible) {
    let aviso = document.getElementById('sga-aviso-descarga');
    if (!visible) { if (aviso) aviso.remove(); return; }
    if (aviso || !document.body) return;
    aviso = document.createElement('div');
    aviso.id = 'sga-aviso-descarga';
    aviso.setAttribute('role', 'status');
    aviso.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:6px;z-index:99999;background:#8d5300;' +
      'color:#fff;padding:6px 14px;border-radius:6px;font:600 13px system-ui,sans-serif;pointer-events:none;' +
      'max-width:92vw;text-align:center';
    aviso.textContent = '⏳ Descargando el historial: stock y saldos todavía incompletos. No cierres la página.';
    document.body.appendChild(aviso);
  }

  // ─── Badge visual ─────────────────────────────────────────────────────────────

  function updateSyncBadge(state) {
    const badge = document.getElementById('sync-badge');
    if (!badge) return;
    const states = {
      off:     { icon: '⚫', title: 'Sync deshabilitado' },
      pending: { icon: '🟡', title: 'Sincronizando...' },
      ok:      { icon: '🟢', title: `Último sync: ${lastSyncAt ? lastSyncAt.toLocaleTimeString() : '—'}` },
      error:   { icon: '🔴', title: 'Error de conexión con Firebase' },
    };
    const s = states[state] || states.off;
    badge.textContent = s.icon;
    badge.title = s.title;
  }

  // ─── Borrado remoto (herramienta de limpieza pre-migración) ───────────────────
  // No existía ningún borrado en Firestore hasta acá — solo lectura (pull) y
  // escritura (push/merge). Se usa una única vez para vaciar la nube de datos
  // de prueba antes de migrar el catálogo real. Excluye las colecciones que
  // deben conservarse (usuarios, cajas, medios de pago, proveedores).
  const WIPE_PRESERVE_COLLECTIONS = ['usuarios', 'sucursales', 'medios_cobro', 'proveedores'];

  async function wipeFirestoreCollections(onProgress) {
    if (!initialized || !firestoreDb) throw new Error('Firebase no conectado');

    const collections = [...new Set(SYNC_SOURCES.map(s => s.collection))]
      .filter(c => !WIPE_PRESERVE_COLLECTIONS.includes(c));

    let total = 0;
    for (const name of collections) {
      let batchSize;
      do {
        const snap = await firestoreDb.collection(name).limit(400).get();
        batchSize = snap.size;
        if (batchSize === 0) break;
        const batch = firestoreDb.batch();
        snap.docs.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
        total += batchSize;
        onProgress?.(name, total);
      } while (batchSize >= 400);
    }
    return total;
  }

  // ─── Auditoría de documentos huérfanos (23/9/2026) ────────────────────────────
  //
  // Riesgo anotado desde el 18/9 (ver memoria project_pulled_true_sin_aplicar_residual)
  // y confirmado real dos veces desde entonces (un pago de Arcor, un gasto de Hugo
  // Altamirano de $400.000): un documento puede quedar "marcado como entregado" sin
  // haberse aplicado NUNCA del otro lado, e invisible para siempre porque el ciclo
  // normal ya no lo vuelve a pedir. Pasa por dos mecanismos distintos según el sentido:
  //
  //  - Admin→POS: pullFromFirestore() filtra `_pulled == false`. Un documento con
  //    `_pulled: true` (aplicado mal, ej. tienePendienteLocal lo descartó ANTES del
  //    fix de ultimoSkipPorPendiente del 16/9) o directamente SIN el campo (de un
  //    push viejo, anterior a que existiera) nunca vuelve a matchear esa consulta.
  //  - POS→Admin: syncMonitoringData() avanza un cursor por `_synced_at`; si un
  //    applyFn tira una excepción real para un documento pero uno POSTERIOR de la
  //    misma tanda se aplica bien, el cursor igual avanza más allá del que falló.
  //
  // Herramientas de una sola vez, de solo lectura salvo que se pida explícitamente
  // reparar.
  // No cubren 'eliminaciones' (borrados, no hay "faltante" que auditar así) ni
  // 'producto_codigo_proveedor' (clave compuesta, no tiene un solo id). Tampoco
  // las colecciones sin tabla local propia o sin columna `id` (ej. system_config,
  // que es clave/valor): el barrido las lista aparte como "sin auditar".
  //
  // Cada documento se clasifica de dos formas (campo `tipo` de cada resultado):
  //  - 'falta':          no hay fila local (y tampoco una marca de borrado que lo
  //                      explique — un registro borrado a propósito no es huérfano).
  //  - 'desactualizado': la fila existe pero el `updated_at` del documento es
  //                      posterior al local, y la fila local no tiene cambios
  //                      propios sin subir. Es el caso de una modificación (ej. una
  //                      factura vinculada a un remito en Admin-POS antes del
  //                      arreglo del 18/9) cuyo documento quedó sin `_pulled:false`:
  //                      la fila YA existe, así que "falta" nunca lo ve (remitos de
  //                      Sueño verde y Maschwitz, 24/9/2026).
  //
  // Uso:
  //   1. En el POS:       await SGA_Sync.auditarHuerfanosPOS()
  //   2. En Admin-POS:    await SGA_Sync.auditarHuerfanosAdmin()
  //   3. Revisar la lista que devuelve cada una (arrays, [] = nada para reparar).
  //   4. Recién si hace falta reparar, en la MISMA compu donde se corrió el
  //      diagnóstico: await SGA_Sync.repararHuerfanosPOS(lista) /
  //      await SGA_Sync.repararHuerfanosAdmin(lista) — pasándole el array devuelto
  //      por el diagnóstico (o un subconjunto, si se quiere reparar de a poco).
  //
  // Costo de lectura: sin filtro, recorre TODAS las colecciones documento por
  // documento (paginado) — con meses de historial real (ventas, compras) puede
  // ser bastante lectura de Firestore (plan gratuito, cuota diaria). Si ya se
  // sospecha una tabla puntual (ej. después de una discrepancia de saldo),
  // pasar un array para acotar el barrido y gastar mucha menos cuota:
  //   await SGA_Sync.auditarHuerfanosPOS(['gastos'])
  //   await SGA_Sync.auditarHuerfanosAdmin(['remitos'])

  const AUDITORIA_EXCLUYE = new Set(['eliminaciones', 'producto_codigo_proveedor']);

  // Diferencia mínima para considerar "más nuevo" el documento: los relojes de
  // las dos compus y el redondeo de milisegundos no son un cambio real.
  const AUDITORIA_TOLERANCIA_MS = 1000;

  function fechaAMs(v) {
    if (!v) return NaN;
    if (typeof v.toDate === 'function') return v.toDate().getTime(); // Timestamp de Firestore
    let s = String(v);
    // datetime('now') de SQLite guarda UTC sin zona ("2026-09-11 22:11:51"): sin
    // esto Date.parse lo leería como hora local y correría el resultado horas.
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T') + 'Z';
    return Date.parse(s);
  }

  // window.SGA_DB.query() traga los errores y devuelve [] — una tabla que no
  // existe, o que no tiene columna `id` (system_config es clave/valor), se veía
  // igual que "no hay fila con ese id" y salía como falso faltante en cada
  // documento. PRAGMA table_info sí distingue (devuelve [] solo si no hay tabla).
  function columnasDeTabla(tabla) {
    return new Set(window.SGA_DB.query(`PRAGMA table_info(${tabla})`).map(c => c.name));
  }

  // Compara un documento de Firestore contra su fila local. null = no hay nada
  // que reportar; si no, { tipo: 'falta' | 'desactualizado', ... }.
  function clasificarDocumento(collection, cols, docId, data) {
    const comparaFechas = cols.has('updated_at') && cols.has('sync_status');
    const local = window.SGA_DB.query(
      `SELECT ${comparaFechas ? 'sync_status, updated_at' : '1 AS x'} FROM ${collection} WHERE id = ? LIMIT 1`,
      [docId]
    )[0];
    if (!local) {
      if (window.SGA_DB.fueEliminado(collection, docId)) return null; // borrado a propósito
      return { tipo: 'falta' };
    }
    if (!comparaFechas || local.sync_status === 'pending') return null; // pendiente = cambio propio sin subir, no se pisa
    const remoto = fechaAMs(data.updated_at);
    const propio = fechaAMs(local.updated_at);
    if (isNaN(remoto) || isNaN(propio) || remoto - propio <= AUDITORIA_TOLERANCIA_MS) return null;
    return { tipo: 'desactualizado', updated_at_local: local.updated_at };
  }

  // Resumen legible en consola además del array crudo — esto lo corre el dueño
  // a mano en DevTools, no tiene sentido devolverle solo JSON para que lo
  // procese él mismo. `escaneados` (colección → cantidad de documentos leídos)
  // también sirve para ver cuánta cuota de lectura gastó el barrido.
  function resumirHuerfanos(huerfanos, label, escaneados = {}, sinAuditar = []) {
    const colecciones = Object.keys(escaneados);
    const totalLeidos = colecciones.reduce((suma, c) => suma + escaneados[c], 0);
    console.log(`🔎 ${label}: se leyeron ${totalLeidos} documentos de ${colecciones.length} colecciones.`);
    if (sinAuditar.length) {
      console.log(`   Sin auditar (sin tabla local propia o sin columna id): ${sinAuditar.join(', ')}`);
    }
    if (huerfanos.length === 0) {
      console.log(`✅ ${label}: no se encontraron documentos huérfanos ni desactualizados.`);
      return;
    }
    const porColeccion = {};
    for (const h of huerfanos) {
      if (!porColeccion[h.collection]) porColeccion[h.collection] = { collection: h.collection, faltan: 0, desactualizados: 0 };
      if (h.tipo === 'desactualizado') porColeccion[h.collection].desactualizados++;
      else porColeccion[h.collection].faltan++;
    }
    console.log(`⚠️ ${label}: ${huerfanos.length} documento(s) para revisar:`);
    console.table(Object.values(porColeccion));
  }

  async function auditarHuerfanosPOS(soloColecciones = null) {
    if (window.ADMIN_MODE) {
      throw new Error('auditarHuerfanosPOS() se corre desde el POS — compara Firestore contra SU base local.');
    }
    if (!firestoreDb) throw new Error('Firebase no conectado');

    const huerfanos = [];
    const escaneados = {};
    const sinAuditar = [];
    for (const { collection } of PULL_SOURCES) {
      if (AUDITORIA_EXCLUYE.has(collection)) continue;
      if (soloColecciones && !soloColecciones.includes(collection)) continue;
      const cols = columnasDeTabla(collection);
      if (!cols.has('id')) { sinAuditar.push(collection); continue; } // sin tabla 1:1 local, o clave que no es `id`
      escaneados[collection] = 0;

      // orderBy('updated_at') en vez del pseudo-campo __name__: toda tabla
      // sincronizable tiene esta columna (convención del repo, a diferencia de
      // `_pulled`, que sí puede faltar en un push viejo), y sirve igual de bien
      // como cursor de paginación para un barrido de una sola vez.
      let lastDoc = null, batchSize;
      do {
        let q = firestoreDb.collection(collection).orderBy('updated_at').limit(300);
        if (lastDoc) q = q.startAfter(lastDoc);
        const snap = await q.get();
        batchSize = snap.size;
        for (const doc of snap.docs) {
          escaneados[collection]++;
          const data = doc.data();
          if (data._pulled === false) continue; // en cola normal, no es huérfano
          const c = clasificarDocumento(collection, cols, doc.id, data);
          if (c) {
            huerfanos.push({
              ...c, collection, id: doc.id,
              _pulled: data._pulled === undefined ? '(ausente)' : data._pulled,
              updated_at: data.updated_at || null,
            });
          }
        }
        lastDoc = snap.docs[snap.docs.length - 1];
      } while (batchSize >= 300);
    }
    resumirHuerfanos(huerfanos, 'POS', escaneados, sinAuditar);
    return huerfanos;
  }

  async function repararHuerfanosPOS(lista) {
    if (window.ADMIN_MODE) throw new Error('repararHuerfanosPOS() se corre desde el POS.');
    if (!firestoreDb) throw new Error('Firebase no conectado');
    let ok = 0;
    for (const item of lista) {
      try {
        await firestoreDb.collection(item.collection).doc(item.id).update({ _pulled: false });
        ok++;
      } catch (err) {
        console.warn(`No se pudo reparar ${item.collection}/${item.id}:`, err.message);
      }
    }
    console.log(`🔧 ${ok}/${lista.length} documentos marcados _pulled:false — el próximo pull los baja solo`);
    return ok;
  }

  async function auditarHuerfanosAdmin(soloColecciones = null) {
    if (!window.ADMIN_MODE) {
      throw new Error('auditarHuerfanosAdmin() se corre desde Admin-POS — compara Firestore contra SU base local.');
    }
    if (!firestoreDb) throw new Error('Firebase no conectado');

    const huerfanos = [];
    const escaneados = {};
    const sinAuditar = [];
    for (const { name: collection } of MONITOR_SOURCES) {
      if (AUDITORIA_EXCLUYE.has(collection)) continue;
      if (soloColecciones && !soloColecciones.includes(collection)) continue;
      const cols = columnasDeTabla(collection);
      if (!cols.has('id')) { sinAuditar.push(collection); continue; } // sin tabla 1:1 local, o clave que no es `id`
      escaneados[collection] = 0;

      // Solo interesan documentos con _synced_at YA VIEJO (más de 1 hora): uno
      // recién pusheado todavía no tuvo su ciclo normal, no es un huérfano.
      const haceUnaHora = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      let lastDoc = null, batchSize;
      do {
        let q = firestoreDb.collection(collection).orderBy('_synced_at').limit(300);
        if (lastDoc) q = q.startAfter(lastDoc);
        const snap = await q.get();
        batchSize = snap.size;
        for (const doc of snap.docs) {
          escaneados[collection]++;
          const data = doc.data();
          if (!data._synced_at || data._synced_at > haceUnaHora) continue;
          const c = clasificarDocumento(collection, cols, doc.id, data);
          if (c) {
            huerfanos.push({
              ...c, collection, id: doc.id,
              _synced_at: data._synced_at, updated_at: data.updated_at || null, data,
            });
          }
        }
        lastDoc = snap.docs[snap.docs.length - 1];
      } while (batchSize >= 300);
    }
    // El campo `data` (documento completo) viaja para que repararHuerfanosAdmin
    // pueda aplicarlo directo, sin tener que volver a pedirlo a Firestore.
    resumirHuerfanos(huerfanos, 'Admin-POS', escaneados, sinAuditar);
    return huerfanos;
  }

  async function repararHuerfanosAdmin(lista) {
    if (!window.ADMIN_MODE) throw new Error('repararHuerfanosAdmin() se corre desde Admin-POS.');
    const porColeccion = new Map(MONITOR_SOURCES.map(s => [s.name, s.applyFn]));
    let ok = 0;
    for (const item of lista) {
      const applyFn = porColeccion.get(item.collection);
      if (!applyFn || !item.data) continue;
      try {
        applyFn(item.data);
        ok++;
      } catch (err) {
        console.warn(`No se pudo aplicar ${item.collection}/${item.id}:`, err.message);
      }
    }
    console.log(`🔧 ${ok}/${lista.length} documentos aplicados localmente`);
    return ok;
  }

  // ─── Corte del ledger de stock (etapa 2, herramienta de una sola vez) ─────────
  //
  // Las dos compus corrieron backfillSaldoInicial() (etapa 1) POR SU CUENTA, cada una
  // con SU stock.cantidad de ese momento. El id de ese movimiento es determinístico
  // ('saldo_inicial:<producto>:<sucursal>', no un uuid al azar) — así que si en algún
  // producto los dos números no coincidían, hoy cada compu tiene un 'saldo_inicial'
  // propio y en conflicto, y nada lo resuelve solo: al sincronizar, applyStockMovimiento
  // hace INSERT OR IGNORE, así que el que ya existe LOCALMENTE gana para siempre.
  // Admin-POS nunca sube el suyo (ver adminPushWhereExtra en SYNC_SOURCES), así que en
  // Firestore siempre queda el del POS del local — el único lado que hay que arreglar
  // es la copia LOCAL de Admin-POS.
  //
  // Procedimiento (a mano, una sola vez, con las dos compus ya en esta versión):
  //   1. En cualquiera de las dos: await SGA_Sync.diagnosticarSaldoInicial() — []
  //      significa que los saldos YA COINCIDÍAN y no hace falta nada más.
  //   2. Si hay diferencias: en Admin-POS (nunca en el POS del local, que es la fuente
  //      autoritativa) → await SGA_Sync.prepararAdopcionLedger().
  //   3. Repetir el diagnóstico: debería dar [].

  async function diagnosticarSaldoInicial() {
    if (!initialized || !firestoreDb) throw new Error('Firebase no conectado');
    const locales = window.SGA_DB.query(`SELECT id, delta FROM stock_movimientos WHERE tipo = 'saldo_inicial'`);
    const porId = new Map(locales.map(r => [r.id, r.delta]));

    // Recorre TODA la colección paginando (mismo patrón que syncCollectionFull) y filtra
    // por el prefijo del id en el cliente — es una herramienta manual, de una sola vez,
    // no un canal de sync que necesite ser eficiente con meses de historial.
    const diffs = [];
    const vistos = new Set();
    let lastDoc = null, batchSize;
    do {
      let q = firestoreDb.collection('stock_movimientos').orderBy('fecha').limit(400);
      if (lastDoc) q = q.startAfter(lastDoc);
      const snap = await q.get();
      batchSize = snap.size;
      for (const doc of snap.docs) {
        if (typeof doc.id === 'string' && doc.id.startsWith('saldo_inicial:')) {
          vistos.add(doc.id);
          const remoto = doc.data().delta;
          const local = porId.get(doc.id);
          if (local === undefined || Math.abs((local || 0) - (remoto || 0)) > 0.0001) {
            diffs.push({ id: doc.id, local: local ?? null, remoto });
          }
        }
      }
      lastDoc = snap.docs[snap.docs.length - 1];
    } while (batchSize >= 400);

    for (const [id, local] of porId) {
      if (!vistos.has(id)) diffs.push({ id, local, remoto: null });
    }
    return diffs;
  }

  async function prepararAdopcionLedger() {
    if (!window.ADMIN_MODE) {
      throw new Error('prepararAdopcionLedger() se corre desde Admin-POS, adoptando el ledger '
        + 'del POS del local (la fuente autoritativa) — nunca al revés.');
    }
    const saldosAbandonadosLocal = window.SGA_DB.abandonarSaldoInicialLocal();
    const movimientosTraidos = await syncMonitoringData();
    return { saldosAbandonadosLocal, movimientosTraidos };
  }

  // ─── API pública ─────────────────────────────────────────────────────────────

  window.SGA_Sync = {
    initialize,
    syncNow,
    pushPending,
    pushToPos,
    initialSyncFromFirestore,
    pullUsuariosOnly,
    syncMonitoringData,
    wipeFirestoreCollections,
    auditarHuerfanosPOS,
    repararHuerfanosPOS,
    auditarHuerfanosAdmin,
    repararHuerfanosAdmin,
    diagnosticarSaldoInicial,
    prepararAdopcionLedger,
    getFirestore: () => firestoreDb,
    isInitialized: () => initialized,
    getStatus: () => ({ initialized, lastSyncAt }),
    // Expuesto para poder testear el merge de usuarios (guarda anti-pisada de
    // password_hash) contra un doc simulado, sin necesitar Firestore real.
    applyUsuarioFull,
    // Idem para testear la guarda anti-pisada general (tienePendienteLocal) y
    // la señal ultimoSkipPorPendiente que usan syncMonitoringData/
    // pullFromFirestore para no dar por "entregado" un documento descartado.
    applyOrdenCompra,
    __testUltimoSkipPorPendiente: () => ultimoSkipPorPendiente,
    // Los loops reales resetean la señal a false antes de cada applyFn() (ver
    // syncMonitoringData/pullFromFirestore) -- un test que llama applyOrdenCompra
    // directo, sin pasar por el loop, necesita el mismo reset para no arrastrar
    // el resultado de la llamada anterior.
    __testResetUltimoSkipPorPendiente: () => { ultimoSkipPorPendiente = false; },
    // Fuerza el estado "ya conectado" con un firestoreDb simulado, sin pasar
    // por Firebase real — para poder probar que syncNow() en modo admin
    // llama de verdad a pushToPos() (ver bug 18/9/2026: quedó sin ningún
    // llamador tras unificar los botones Pull/Push POS el 16/9) sin
    // depender de la red, bloqueada por block_firebase en el resto de la
    // suite.
    __testForceInitialized: (fakeFirestoreDb) => {
      initialized = true;
      firestoreDb = fakeFirestoreDb;
    },
    // Expuestos para poder testear el recorte de colecciones en Admin-POS
    // mobile sin depender de Firestore real (ver MOBILE_SKIP_COLLECTIONS).
    isMobileAdminPos,
    MOBILE_SKIP_COLLECTIONS,
    ESSENTIAL_COLLECTIONS,
    // Para poder esperar (en un test, o eventualmente una UI) a que el
    // historial de fondo termine, sin necesidad de pollear.
    getHistoricalSyncPromise: () => historicalSyncPromise,
    queueChange:     async () => {},
    syncPending:     syncNow,
    resolveConflict: (local) => local,
    getQueue:        () => [],
    clearQueue:      () => {},
  };
})();

/**
 * db.js — Database Layer (SQLite via sql.js + OPFS)
 * 
 * Provides:
 * - SQLite initialization via sql.js CDN with OPFS persistence
 * - LocalStorage fallback if OPFS not available
 * - Table creation and schema initialization
 * - Query and run methods for database operations
 */

(function() {
  'use strict';

  let SQL = null; // sql.js module
  let database = null; // SQLite database instance
  let fileHandle = null; // OPFS file handle
  let saveInProgress = null; // Promise of the save currently writing to disk
  let savePending = false;   // true if another save was requested mid-write
  let sinControl = false;    // true: otra pestaña tomo el control; esta ya no puede escribir el archivo
  let errorGuardado = null;  // mensaje del ultimo guardado fallido (null: el ultimo salio bien)

  const db = {
    isInitialized: false,
    usingOPFS: false,
    useFeature: 'opfs', // 'opfs' or 'localstorage'
  };

  /**
   * Load sql.js library from CDN
   */
  async function loadSQL() {
    if (SQL) return SQL;
    
    try {
      // Load sql.js from CDN via dynamic script
      window.SQL = await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.crossOrigin = 'anonymous'; // permite cachear offline sin opaque response (ver sw.js)
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.2/sql-wasm.js';
        script.onload = async () => {
          try {
            const sqlJs = await window.initSqlJs({
              locateFile: (f) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.2/${f}`
            });
            resolve(sqlJs);
          } catch (e) {
            reject(e);
          }
        };
        script.onerror = reject;
        document.head.appendChild(script);
      });
      
      SQL = window.SQL;
      console.log('✅ sql.js loaded from CDN');
      return SQL;
    } catch (error) {
      console.error('Failed to load sql.js:', error);
      throw error;
    }
  }

  /**
   * Try to initialize with OPFS, fall back to localStorage
   */
  async function initializeStorage() {
    try {
      // Check if OPFS is available
      if (!navigator.storage || !navigator.storage.getDirectory) {
        console.warn('⚠️ OPFS not available, using localStorage');
        db.useFeature = 'localstorage';
        return;
      }

      // Try to use OPFS
      const root = await navigator.storage.getDirectory();
      const dbFileName = window.ADMIN_MODE ? 'sga-admin.db' : 'sga.db';
      fileHandle = await root.getFileHandle(dbFileName, { create: true });
      db.usingOPFS = true;
      console.log('✅ OPFS storage initialized');
      pedirAlmacenamientoPersistente();
    } catch (error) {
      console.warn('⚠️ OPFS not available, using localStorage:', error);
      db.useFeature = 'localstorage';
    }
  }

  // Sin esto el navegador puede borrar la base local por su cuenta (limpieza, falta de espacio).
  // Se pide en cada arranque y no se espera: si lo niega, el sistema funciona igual.
  function pedirAlmacenamientoPersistente() {
    if (!navigator.storage || !navigator.storage.persist) return;
    navigator.storage.persist()
      .then(ok => console.log(ok ? '🔒 Almacenamiento persistente concedido' : '⚠️ El navegador no concedió almacenamiento persistente'))
      .catch(e => console.warn('storage.persist:', e.message));
  }

  // Estado de ESTE equipo, guardado en el encabezado del archivo (PRAGMA user_version): viaja con la
  // base y no es una tabla, así que no sincroniza.
  const NACIDA_VACIA = 1;          // la base se creó de cero acá (equipo nuevo o datos perdidos)
  const HISTORIAL_PENDIENTE = 2;   // la descarga del historial desde la nube todavía no terminó
  let baseRecienCreada = false;

  function leerMarcas() {
    const r = database.exec('PRAGMA user_version');
    return r.length ? Number(r[0].values[0][0]) : 0;
  }

  function ponerMarca(bit, activa) {
    const marcas = activa ? (leerMarcas() | bit) : (leerMarcas() & ~bit);
    database.run(`PRAGMA user_version = ${marcas}`);
  }

  function marcarHistorialPendiente(activa) {
    ponerMarca(HISTORIAL_PENDIENTE, activa);
    return saveDatabase();
  }

  // Lo que trae de fábrica una base nueva (admin, sucursal, medios de cobro...) NUNCA se sube: en un
  // equipo que perdió sus datos pisaría en la nube lo que el negocio ya tenía configurado.
  function noSubirDatosDeFabrica() {
    const tablas = database.exec("SELECT name FROM sqlite_master WHERE type = 'table'");
    for (const [tabla] of (tablas.length ? tablas[0].values : [])) {
      const cols = database.exec(`PRAGMA table_info("${tabla}")`);
      if (!cols.length || !cols[0].values.some(c => c[1] === 'sync_status')) continue;
      database.run(`UPDATE "${tabla}" SET sync_status = 'synced' WHERE sync_status = 'pending'`);
    }
  }

  // Funciones SQL propias. sql.js las pierde en cada database.export() (cierra y reabre la base),
  // asi que se vuelven a registrar al abrir una base y despues de cada export.
  function registrarFunciones() {
    database.create_function('sin_tildes', texto => window.SGA_Utils.sinTildes(texto));
  }

  function exportarBytes() {
    const data = database.export();
    registrarFunciones();
    return data;
  }

  /**
   * Load database from storage
   */
  async function loadDatabase() {
    try {
      if (db.usingOPFS && fileHandle) {
        const file = await fileHandle.getFile();
        const arrayBuffer = await file.arrayBuffer();
        if (arrayBuffer.byteLength > 0) {
          database = new SQL.Database(new Uint8Array(arrayBuffer));
          console.log('📥 Database loaded from OPFS');
          return;
        }
      }

      // Fall back to localStorage
      const stored = localStorage.getItem('sga_db');
      if (stored) {
        const bytes = JSON.parse(stored);
        database = new SQL.Database(new Uint8Array(bytes));
        console.log('📥 Database loaded from localStorage');
        return;
      }

      // Create new database
      database = new SQL.Database();
      baseRecienCreada = true;
      console.log('📦 New database created');
    } catch (error) {
      console.error('Failed to load database:', error);
      throw error;
    }
  }

  /**
   * Save database to storage.
   *
   * OPFS only allows one writable stream per file at a time. Callers of
   * run() don't await saveDatabase(), so bulk operations (ej. aplicar
   * cientos/miles de filas de un pull) pueden disparar muchas llamadas
   * casi simultáneas — sin coordinación, todas menos la primera fallan
   * con "Failed to create swap file" y esos cambios nunca llegan a disco
   * (quedan solo en memoria, se pierden al recargar). Acá se serializan:
   * si ya hay una escritura en curso, esta llamada solo marca que hace
   * falta una escritura más al terminar (coalesce), en vez de competir
   * por el mismo archivo.
   */
  async function saveDatabase() {
    if (!database || sinControl) return;

    if (saveInProgress) {
      savePending = true;
      return saveInProgress;
    }

    saveInProgress = (async () => {
      try {
        const data = exportarBytes();

        if (db.usingOPFS && fileHandle) {
          const writable = await fileHandle.createWritable();
          await writable.write(data);
          await writable.close();
        } else {
          localStorage.setItem('sga_db', JSON.stringify(Array.from(data)));
        }
        avisarErrorGuardado(null);
      } catch (error) {
        console.error('Failed to save database:', error);
        avisarErrorGuardado(error && error.message ? error.message : String(error));
      } finally {
        saveInProgress = null;
        if (savePending) {
          savePending = false;
          saveDatabase();
        }
      }
    })();

    return saveInProgress;
  }

  /**
   * Espera a que termine cualquier guardado a OPFS/localStorage en curso,
   * incluyendo los que queden encolados por el patrón coalesce de arriba
   * (savePending). run() dispara saveDatabase() sin esperarlo ("fire and
   * forget"), así que cualquier código que haga una escritura y DESPUÉS
   * navegue de forma dura (location.href=, location.reload()) debe hacer
   * `await window.SGA_DB.flush()` antes de navegar — si no, la página se
   * puede destruir a mitad del guardado y esos datos nunca llegan a disco
   * (quedan solo en memoria, se pierden). Ver ⬇ Pull / Sync en index.html
   * y admin-pos/index.html para el caso de uso real.
   */
  async function flush() {
    while (saveInProgress) {
      try { await saveInProgress; } catch (_) { /* ya logueado en saveDatabase */ }
    }
  }

  // Un guardado que falla deja los cambios SOLO en memoria: si se recarga, se pierden. Antes era
  // un console.error que nadie veia; ahora queda un cartel hasta que un guardado vuelva a salir bien.
  function avisarErrorGuardado(mensaje) {
    errorGuardado = mensaje;
    if (!document.body) return;
    let cartel = document.getElementById('sga-error-guardado');
    if (!mensaje) { if (cartel) cartel.remove(); return; }
    if (!cartel) {
      cartel = document.createElement('div');
      cartel.id = 'sga-error-guardado';
      cartel.setAttribute('role', 'alert');
      cartel.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:100000;background:#b71c1c;color:#fff;' +
        'padding:12px 16px;font:600 14px system-ui,sans-serif;text-align:center';
      document.body.appendChild(cartel);
    }
    cartel.textContent = '⚠️ No se pudo guardar en el disco. NO cierres ni recargues esta pestaña: ' +
      'lo último que cargaste se perdería. Avisá al administrador. (' + mensaje + ')';
  }

  // ─── Una sola pestaña por base ────────────────────────────────────────────────
  // Cada pestaña carga su propia copia de la base y al guardar escribe el archivo ENTERO: con dos
  // abiertas, la que guarda despues borra en silencio lo cargado en la otra. Un candado del
  // navegador (Web Locks) deja usar una sola por archivo (POS y Admin-POS son archivos distintos).

  // Resuelve true si consiguio el candado (se mantiene mientras viva la pagina).
  function pedirCandado(nombre, opciones) {
    return new Promise((resolve) => {
      let obtenido = false;
      navigator.locks.request(nombre, opciones, (candado) => {
        if (!candado) { resolve(false); return null; }
        obtenido = true;
        resolve(true);
        return new Promise(() => {});
      }).catch((e) => {
        if (obtenido) cederControl();   // otra pestaña lo tomo ("steal")
        else { console.warn('candado de pestaña:', e.message); resolve(true); }
      });
    });
  }

  // Esta pestaña dejo de ser la activa: termina lo que estaba guardando y se recarga (corta tambien
  // la sincronizacion de fondo, que no puede seguir aplicando datos que ya no se guardan).
  async function cederControl() {
    try { await flush(); } catch (_) { /* ya avisado */ }
    sinControl = true;
    sessionStorage.setItem('sga_pestana_cedida', '1');
    location.reload();
  }

  let tengoCandado = false;   // si la inicializacion falla y se reintenta, no pedirlo de nuevo
  async function asegurarPestanaUnica() {
    if (tengoCandado || !navigator.locks || !navigator.locks.request) return;
    const nombre = 'sga-pestana:' + (window.ADMIN_MODE ? 'sga-admin.db' : 'sga.db');
    // Reintentos: al navegar (login -> sistema) la pagina anterior tarda un instante en soltarlo.
    // La pestaña que acaba de ceder NO compite: la nueva suelta el candado un instante al ir al login.
    const cedida = sessionStorage.getItem('sga_pestana_cedida') === '1';
    sessionStorage.removeItem('sga_pestana_cedida');
    for (let i = 0; !cedida && i < 15; i++) {
      if (await pedirCandado(nombre, { ifAvailable: true })) { tengoCandado = true; return; }
      await new Promise(r => setTimeout(r, 200));
    }
    await new Promise((continuar) => {
      const capa = document.createElement('div');
      capa.id = 'sga-otra-pestana';
      capa.setAttribute('role', 'alertdialog');
      capa.style.cssText = 'position:fixed;inset:0;z-index:100001;background:#12233a;color:#fff;display:flex;' +
        'align-items:center;justify-content:center;padding:24px;font:15px/1.5 system-ui,sans-serif;text-align:center';
      capa.innerHTML =
        '<div style="max-width:520px">' +
          '<h2 style="margin:0 0 12px">El sistema ya está abierto en otra pestaña</h2>' +
          '<p>Para no perder datos se puede usar en una sola a la vez.<br>' +
          '<strong>Cerrá esta y seguí trabajando en la otra.</strong></p>' +
          '<button type="button" id="sga-usar-aca" style="margin-top:16px;padding:10px 18px;border:1px solid #fff;' +
          'border-radius:6px;background:transparent;color:#fff;font:inherit;cursor:pointer">Usar acá en su lugar</button>' +
        '</div>';
      document.body.appendChild(capa);
      const boton = capa.querySelector('#sga-usar-aca');
      boton.addEventListener('click', async () => {
        if (!confirm('La otra pestaña va a dejar de funcionar.\n\nLo que esté a medio cargar ahí (sin guardar) se pierde.\n\n¿Usar el sistema acá?')) return;
        boton.disabled = true;
        boton.textContent = 'Abriendo…';
        await pedirCandado(nombre, { steal: true });
        tengoCandado = true;
        await new Promise(r => setTimeout(r, 2500));   // que la otra termine de guardar
        capa.remove();
        continuar();
      });
    });
  }

  /**
   * Initialize database connection and create tables
   * 
   * @returns {Promise<void>}
   */
  // Varios llamadores en paralelo (app.js, auth.js) comparten UNA sola inicializacion: antes cada uno
  // cargaba la base por su cuenta, y con el candado de pestaña la segunda se bloqueaba a si misma.
  let iniciando = null;
  function initialize() {
    if (!iniciando) iniciando = inicializar().catch((e) => { iniciando = null; throw e; });
    return iniciando;
  }

  async function inicializar() {
    if (db.isInitialized) return;

    console.log('🔄 Initializing database...');
    
    try {
      // Load sql.js
      await loadSQL();
      
      // Antes de leer el archivo: ninguna otra pestaña puede estar usandolo
      await asegurarPestanaUnica();

      // Initialize storage
      await initializeStorage();
      
      // Load or create database
      await loadDatabase();
      registrarFunciones();
      
      // Create tables
      await createTables();
      
      db.isInitialized = true;
      console.log('✅ Database initialized');
    } catch (error) {
      console.error('❌ Database initialization failed:', error);
      throw error;
    }
  }

  /**
   * Create all tables in SQLite
   */
  async function createTables() {
    const tables = [
      `CREATE TABLE IF NOT EXISTS sucursales (
        id TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        direccion TEXT,
        activa INTEGER DEFAULT 1,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS usuarios (
        id TEXT PRIMARY KEY,
        firebase_uid TEXT UNIQUE,
        nombre TEXT NOT NULL,
        rol TEXT NOT NULL CHECK(rol IN ('admin','encargado','cajero')),
        sucursal_id TEXT REFERENCES sucursales(id),
        activo INTEGER DEFAULT 1,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS categorias (
        id TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        comision_pct REAL DEFAULT 0,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS proveedores (
        id TEXT PRIMARY KEY,
        razon_social TEXT NOT NULL,
        cuit TEXT,
        telefono TEXT,
        email TEXT,
        contacto_nombre TEXT,
        condicion_pago TEXT,
        activo INTEGER DEFAULT 1,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS productos (
        id TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        descripcion TEXT,
        categoria_id TEXT REFERENCES categorias(id),
        proveedor_principal_id TEXT REFERENCES proveedores(id),
        proveedor_alternativo_id TEXT REFERENCES proveedores(id),
        producto_madre_id TEXT REFERENCES productos(id),
        es_madre INTEGER DEFAULT 0,
        precio_independiente INTEGER DEFAULT 0,
        costo REAL NOT NULL DEFAULT 0,
        precio_venta REAL NOT NULL DEFAULT 0,
        comision_pct_override REAL,
        unidad_medida TEXT DEFAULT 'unidad',
        stock_minimo REAL DEFAULT 0,
        stock_alerta REAL DEFAULT 0,
        cant_pedido REAL DEFAULT 0,
        pedido_unidad TEXT DEFAULT 'unidad',
        unidad_compra TEXT DEFAULT 'Unidad',
        unidades_por_paquete_compra REAL DEFAULT 1,
        unidad_venta TEXT DEFAULT 'Unidad',
        costo_paquete REAL DEFAULT 0,
        precio_lista_por TEXT DEFAULT 'Por unidad de compra',
        precio_lista_divisor REAL DEFAULT 1,
        hereda_costo INTEGER DEFAULT 1,
        hereda_precio INTEGER DEFAULT 1,
        es_oferta INTEGER DEFAULT 0,
        oferta_desde TEXT,
        oferta_hasta TEXT,
        imagen TEXT,
        activo INTEGER DEFAULT 1,
        pausa_reposicion INTEGER DEFAULT 0,
        pausa_reposicion_hasta TEXT,
        pausa_reposicion_motivo TEXT,
        pausa_reposicion_desde TEXT,
        fecha_alta TEXT,
        fecha_modificacion TEXT,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS codigos_barras (
        id TEXT PRIMARY KEY,
        producto_id TEXT NOT NULL REFERENCES productos(id),
        codigo TEXT NOT NULL UNIQUE,
        es_principal INTEGER DEFAULT 0
      )`,

      `CREATE TABLE IF NOT EXISTS producto_sustitutos (
        producto_id TEXT REFERENCES productos(id),
        sustituto_id TEXT REFERENCES productos(id),
        referencia_id TEXT REFERENCES productos(id),
        activo INTEGER DEFAULT 1,
        fecha_asignacion TEXT,
        PRIMARY KEY (producto_id, sustituto_id)
      )`,

      `CREATE TABLE IF NOT EXISTS stock (
        producto_id TEXT REFERENCES productos(id),
        sucursal_id TEXT REFERENCES sucursales(id),
        cantidad REAL DEFAULT 0,
        fecha_modificacion TEXT,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT,
        PRIMARY KEY (producto_id, sucursal_id)
      )`,

      `CREATE TABLE IF NOT EXISTS clientes (
        id TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        apellido TEXT,
        telefono TEXT,
        email TEXT,
        dni TEXT,
        fecha_alta TEXT,
        activo INTEGER DEFAULT 1,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS cuenta_corriente (
        id TEXT PRIMARY KEY,
        cliente_id TEXT NOT NULL REFERENCES clientes(id),
        sucursal_id TEXT REFERENCES sucursales(id),
        tipo TEXT NOT NULL CHECK(tipo IN ('venta_fiada','pago','saldo_favor','ajuste')),
        monto REAL NOT NULL,
        venta_id TEXT,
        descripcion TEXT,
        fecha TEXT NOT NULL,
        usuario_id TEXT REFERENCES usuarios(id),
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS sesiones_caja (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT REFERENCES sucursales(id),
        usuario_apertura_id TEXT REFERENCES usuarios(id),
        usuario_cierre_id TEXT REFERENCES usuarios(id),
        fecha_apertura TEXT,
        fecha_cierre TEXT,
        saldo_inicial REAL DEFAULT 0,
        total_efectivo REAL DEFAULT 0,
        total_mercadopago REAL DEFAULT 0,
        total_tarjeta REAL DEFAULT 0,
        total_transferencia REAL DEFAULT 0,
        total_cuenta_corriente REAL DEFAULT 0,
        total_egresos REAL DEFAULT 0,
        saldo_final_esperado REAL DEFAULT 0,
        saldo_final_real REAL,
        diferencia REAL,
        detalle_billetes TEXT,
        estado TEXT DEFAULT 'abierta' CHECK(estado IN ('abierta','cerrada')),
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS egresos_caja (
        id TEXT PRIMARY KEY,
        sesion_caja_id TEXT REFERENCES sesiones_caja(id),
        monto REAL NOT NULL,
        descripcion TEXT,
        fecha TEXT,
        usuario_id TEXT REFERENCES usuarios(id)
      )`,

      `CREATE TABLE IF NOT EXISTS ventas (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT REFERENCES sucursales(id),
        sesion_caja_id TEXT REFERENCES sesiones_caja(id),
        cliente_id TEXT REFERENCES clientes(id),
        usuario_id TEXT REFERENCES usuarios(id),
        fecha TEXT NOT NULL,
        subtotal REAL,
        descuento REAL DEFAULT 0,
        total REAL,
        estado TEXT DEFAULT 'completada',
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS venta_items (
        id TEXT PRIMARY KEY,
        venta_id TEXT REFERENCES ventas(id),
        producto_id TEXT REFERENCES productos(id),
        cantidad REAL,
        precio_unitario REAL,
        costo_unitario REAL,
        descuento_item REAL DEFAULT 0,
        subtotal REAL,
        comision_pct REAL DEFAULT 0
      )`,

      `CREATE TABLE IF NOT EXISTS venta_pagos (
        id TEXT PRIMARY KEY,
        venta_id TEXT REFERENCES ventas(id),
        medio TEXT NOT NULL,
        monto REAL NOT NULL,
        referencia TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS compras (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT REFERENCES sucursales(id),
        proveedor_id TEXT REFERENCES proveedores(id),
        usuario_id TEXT REFERENCES usuarios(id),
        fecha TEXT,
        numero_factura TEXT,
        total REAL,
        imagen_path TEXT,
        procesado_por TEXT CHECK(procesado_por IN ('template_offline','claude_api')),
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS compra_items (
        id TEXT PRIMARY KEY,
        compra_id TEXT REFERENCES compras(id),
        producto_id TEXT REFERENCES productos(id),
        cantidad REAL,
        costo_unitario REAL,
        costo_anterior REAL,
        subtotal REAL,
        costo_modificado INTEGER DEFAULT 0,
        tipo TEXT DEFAULT 'producto',
        concepto TEXT
      )`,

      // Matcheo aprendido: código interno del proveedor → producto. Se completa
      // solo con el uso (carga por foto de factura) — no hace falta armarla a mano.
      `CREATE TABLE IF NOT EXISTS producto_codigo_proveedor (
        proveedor_id TEXT REFERENCES proveedores(id),
        codigo TEXT NOT NULL,
        producto_id TEXT REFERENCES productos(id),
        unidades_por_precio REAL DEFAULT 1,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT,
        PRIMARY KEY (proveedor_id, codigo)
      )`,

      `CREATE TABLE IF NOT EXISTS ordenes_compra (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT REFERENCES sucursales(id),
        proveedor_id TEXT REFERENCES proveedores(id),
        usuario_id TEXT REFERENCES usuarios(id),
        fecha_creacion TEXT,
        fecha_entrega TEXT,
        estado TEXT DEFAULT 'borrador' CHECK(estado IN ('borrador','enviada','recibiendo','recibida_parcial','cerrada','pendiente_pago')),
        notas TEXT,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS orden_compra_items (
        id TEXT PRIMARY KEY,
        orden_id TEXT REFERENCES ordenes_compra(id),
        producto_id TEXT REFERENCES productos(id),
        cantidad_pedida REAL,
        cantidad_recibida REAL DEFAULT 0,
        estado TEXT DEFAULT 'pendiente' CHECK(estado IN ('pendiente','recibido','recibido_parcial','no_entregado'))
      )`,

      `CREATE TABLE IF NOT EXISTS promociones (
        id TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT CHECK(tipo IN ('combo','descuento_cantidad','descuento_monto')),
        descripcion TEXT,
        fecha_desde TEXT,
        fecha_hasta TEXT,
        activa INTEGER DEFAULT 1,
        aplica_a TEXT,
        valor_descuento REAL,
        tipo_descuento TEXT CHECK(tipo_descuento IN ('porcentaje','monto_fijo')),
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS promocion_items (
        promocion_id TEXT REFERENCES promociones(id),
        producto_id TEXT REFERENCES productos(id),
        cantidad_requerida REAL DEFAULT 1,
        PRIMARY KEY (promocion_id, producto_id)
      )`,

      `CREATE TABLE IF NOT EXISTS pedidos_abiertos (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT REFERENCES sucursales(id),
        usuario_id TEXT REFERENCES usuarios(id),
        cliente_id TEXT REFERENCES clientes(id),
        items TEXT NOT NULL,
        total REAL NOT NULL,
        fecha TEXT NOT NULL,
        nombre TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS devoluciones (
        id TEXT PRIMARY KEY,
        venta_id TEXT REFERENCES ventas(id),
        sucursal_id TEXT REFERENCES sucursales(id),
        usuario_id TEXT REFERENCES usuarios(id),
        fecha TEXT NOT NULL,
        motivo TEXT,
        sync_status TEXT DEFAULT 'pending',
        updated_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS devolucion_items (
        id TEXT PRIMARY KEY,
        devolucion_id TEXT REFERENCES devoluciones(id),
        producto_id TEXT REFERENCES productos(id),
        cantidad REAL NOT NULL,
        precio_unitario REAL NOT NULL
      )`,
    ];

    for (const sql of tables) {
      try {
        database.run(sql);
      } catch (error) {
        console.warn('Table already exists:', error.message.substring(0, 50));
      }
    }

    // stock_ajustes — manual stock movements ledger
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS stock_ajustes (
          id TEXT PRIMARY KEY,
          producto_id TEXT REFERENCES productos(id),
          sucursal_id TEXT REFERENCES sucursales(id),
          tipo TEXT CHECK(tipo IN ('ajuste_positivo','ajuste_negativo','consumo_interno','rotura')),
          cantidad REAL,
          motivo TEXT,
          usuario_id TEXT,
          fecha TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('stock_ajustes:', e.message); }

    // stock_ajustes — add approval columns for pending devolucion adjustments
    const stockAjustesMigrations = [
      `ALTER TABLE stock_ajustes ADD COLUMN estado TEXT DEFAULT 'aprobado'`,
      `ALTER TABLE stock_ajustes ADD COLUMN aprobado_por TEXT`,
      `ALTER TABLE stock_ajustes ADD COLUMN fecha_aprobacion TEXT`,
      // De que compra salio el pedido (NULL para los 5 circuitos "instantaneos"
      // y para las devoluciones del POS) y el costo vigente en esa linea al
      // pedirlo -- para armar el consumo_interno en la aprobacion sin depender
      // del costo actual del producto, que puede haber cambiado para entonces.
      `ALTER TABLE stock_ajustes ADD COLUMN compra_id TEXT`,
      `ALTER TABLE stock_ajustes ADD COLUMN costo_unitario REAL`,
    ];
    for (const sql of stockAjustesMigrations) {
      try { database.run(sql); } catch(e) { /* column already exists */ }
    }

    // Migrate stock_ajustes: agregar 'vencimiento' al CHECK de tipo — vencimientos.js
    // insertaba ese valor desde siempre, pero fallaba en silencio por el CHECK viejo
    // (run() traga el error y no lo propaga, así que nunca se notó).
    try {
      const saStmt = database.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='stock_ajustes'`
      );
      let saRow = null;
      if (saStmt.step()) saRow = saStmt.getAsObject();
      saStmt.free();
      if (saRow && saRow.sql && !saRow.sql.includes('vencimiento')) {
        database.run(`ALTER TABLE stock_ajustes RENAME TO stock_ajustes_bak`);
        database.run(`CREATE TABLE stock_ajustes (
          id TEXT PRIMARY KEY,
          producto_id TEXT REFERENCES productos(id),
          sucursal_id TEXT REFERENCES sucursales(id),
          tipo TEXT CHECK(tipo IN ('ajuste_positivo','ajuste_negativo','consumo_interno','rotura','vencimiento')),
          cantidad REAL,
          motivo TEXT,
          usuario_id TEXT,
          fecha TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT,
          estado TEXT DEFAULT 'aprobado',
          aprobado_por TEXT,
          fecha_aprobacion TEXT
        )`);
        database.run(`INSERT INTO stock_ajustes
          (id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha, sync_status, updated_at, estado, aprobado_por, fecha_aprobacion)
          SELECT id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha, sync_status, updated_at, estado, aprobado_por, fecha_aprobacion
          FROM stock_ajustes_bak`);
        database.run(`DROP TABLE stock_ajustes_bak`);
      }
    } catch(e) { console.warn('stock_ajustes vencimiento migration:', e.message); }

    // devoluciones — add reintegro_tipo column
    try {
      database.run(`ALTER TABLE devoluciones ADD COLUMN reintegro_tipo TEXT`);
    } catch(e) { /* column already exists */ }

    // ingresos_caja — extra cash received during a session
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS ingresos_caja (
          id TEXT PRIMARY KEY,
          sesion_caja_id TEXT REFERENCES sesiones_caja(id),
          monto REAL NOT NULL,
          descripcion TEXT,
          fecha TEXT,
          usuario_id TEXT REFERENCES usuarios(id),
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('ingresos_caja:', e.message); }

    // Migrate ordenes_compra: expand estado constraint (add 'recibiendo','pendiente_pago')
    try {
      const schemaStmt = database.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='ordenes_compra'`
      );
      let schemaRow = null;
      if (schemaStmt.step()) schemaRow = schemaStmt.getAsObject();
      schemaStmt.free();
      if (schemaRow && schemaRow.sql && !schemaRow.sql.includes('recibiendo')) {
        database.run(`ALTER TABLE ordenes_compra RENAME TO ordenes_compra_bak`);
        database.run(`CREATE TABLE ordenes_compra (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          proveedor_id TEXT REFERENCES proveedores(id),
          usuario_id TEXT REFERENCES usuarios(id),
          fecha_creacion TEXT,
          fecha_entrega TEXT,
          estado TEXT DEFAULT 'borrador' CHECK(estado IN ('borrador','enviada','recibiendo','recibida_parcial','cerrada','pendiente_pago')),
          notas TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )`);
        database.run(`INSERT INTO ordenes_compra
          SELECT id,sucursal_id,proveedor_id,usuario_id,fecha_creacion,fecha_entrega,estado,notas,sync_status,updated_at
          FROM ordenes_compra_bak`);
        database.run(`DROP TABLE ordenes_compra_bak`);
      }
    } catch(e) { console.warn('ordenes_compra migration:', e.message); }

    // Migrate ordenes_compra: add 'revisada' and 'confirmada' to estado CHECK + new timestamp columns
    try {
      const ocStmt2 = database.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='ordenes_compra'`
      );
      let ocRow2 = null;
      if (ocStmt2.step()) ocRow2 = ocStmt2.getAsObject();
      ocStmt2.free();
      if (ocRow2 && ocRow2.sql && !ocRow2.sql.includes('revisada')) {
        database.run(`ALTER TABLE ordenes_compra RENAME TO ordenes_compra_bak2`);
        database.run(`CREATE TABLE ordenes_compra (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          proveedor_id TEXT REFERENCES proveedores(id),
          usuario_id TEXT REFERENCES usuarios(id),
          fecha_creacion TEXT,
          fecha_entrega TEXT,
          estado TEXT DEFAULT 'borrador' CHECK(estado IN ('borrador','revisada','confirmada','enviada','recibiendo','recibida_parcial','cerrada','pendiente_pago')),
          notas TEXT,
          revisada_en TEXT,
          confirmada_en TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )`);
        database.run(`INSERT INTO ordenes_compra
          (id,sucursal_id,proveedor_id,usuario_id,fecha_creacion,fecha_entrega,estado,notas,sync_status,updated_at)
          SELECT id,sucursal_id,proveedor_id,usuario_id,fecha_creacion,fecha_entrega,estado,notas,sync_status,updated_at
          FROM ordenes_compra_bak2`);
        database.run(`DROP TABLE ordenes_compra_bak2`);
      }
    } catch(e) { console.warn('ordenes_compra revisada migration:', e.message); }

    // Migrate venta_pagos: sacar el CHECK de "medio" por completo. Antes tenía
    // una lista fija (efectivo/mercadopago/tarjeta/transferencia/
    // cuenta_corriente/saldo_favor) — pero medios_cobro es una tabla que el
    // usuario edita libremente desde Configuración (cualquier medio nuevo que
    // agregue ahí, ej. "Link de pago", genera un id propio). Con el CHECK
    // fijo, cobrar con un medio custom hacía fallar este INSERT en silencio
    // (db().run() no tira excepción) — la venta se registraba igual pero sin
    // ningún rastro de cómo se cobró esa parte, y esa plata quedaba invisible
    // en el cierre de caja. Sin CHECK, cualquier id de medios_cobro entra bien.
    try {
      const vpStmt = database.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='venta_pagos'`
      );
      let vpRow = null;
      if (vpStmt.step()) vpRow = vpStmt.getAsObject();
      vpStmt.free();
      if (vpRow && vpRow.sql && vpRow.sql.includes('CHECK')) {
        database.run(`ALTER TABLE venta_pagos RENAME TO venta_pagos_bak`);
        database.run(`CREATE TABLE venta_pagos (
          id TEXT PRIMARY KEY,
          venta_id TEXT REFERENCES ventas(id),
          medio TEXT NOT NULL,
          monto REAL NOT NULL,
          referencia TEXT
        )`);
        database.run(`INSERT INTO venta_pagos SELECT * FROM venta_pagos_bak`);
        database.run(`DROP TABLE venta_pagos_bak`);
        console.log('✅ Migración venta_pagos: CHECK de "medio" eliminado (medios_cobro es dinámico)');
      }
    } catch(e) { console.warn('venta_pagos migration:', e.message); }

    // system_config — key/value store for app-wide settings
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS system_config (
          key TEXT PRIMARY KEY,
          value TEXT,
          updated_at TEXT
        )
      `);
      database.run(`INSERT OR IGNORE INTO system_config VALUES ('tope_deuda_default', '10000', datetime('now'))`);
    } catch(e) { console.warn('system_config:', e.message); }

    // cuenta_proveedor se elimina: era de un diseño anterior que llevaba el
    // saldo del proveedor acumulado en su propia tabla. Hoy el saldo se calcula
    // en vivo —compras + gastos menos lo pagado, ver getSaldoProveedor en
    // cuenta_corriente_proveedores.js—, que ademas se corrige solo cuando se
    // anula una compra. La tabla quedaba escribiendose sin que nadie la leyera,
    // y mas de una vez hizo creer que el saldo vivia ahi.
    try {
      database.run(`DROP TABLE IF EXISTS cuenta_proveedor`);
    } catch (e) { console.warn('DROP cuenta_proveedor:', e.message); }

    // Add new columns to existing databases (safe: fails silently if column exists)
    const columnAlterations = [
      'ALTER TABLE productos ADD COLUMN stock_alerta REAL DEFAULT 0',
      'ALTER TABLE productos ADD COLUMN cant_pedido REAL DEFAULT 0',
      "ALTER TABLE productos ADD COLUMN pedido_unidad TEXT DEFAULT 'unidad'",
      'ALTER TABLE productos ADD COLUMN hereda_costo INTEGER DEFAULT 1',
      'ALTER TABLE productos ADD COLUMN hereda_precio INTEGER DEFAULT 1',
      'ALTER TABLE productos ADD COLUMN imagen TEXT',
      'ALTER TABLE sesiones_caja ADD COLUMN cierre_automatico INTEGER DEFAULT 0',
      'ALTER TABLE egresos_caja ADD COLUMN tipo TEXT',
      "ALTER TABLE egresos_caja ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      'ALTER TABLE egresos_caja ADD COLUMN updated_at TEXT',
      'ALTER TABLE orden_compra_items ADD COLUMN costo_unitario REAL DEFAULT 0',
      'ALTER TABLE orden_compra_items ADD COLUMN costo_anterior REAL DEFAULT 0',
      'ALTER TABLE clientes ADD COLUMN direccion TEXT',
      'ALTER TABLE clientes ADD COLUMN lote TEXT',
      'ALTER TABLE clientes ADD COLUMN tope_deuda REAL DEFAULT 10000',
      'ALTER TABLE clientes ADD COLUMN cliente_master_id TEXT',
      'ALTER TABLE clientes ADD COLUMN es_master INTEGER DEFAULT 0',
      'ALTER TABLE clientes ADD COLUMN ultima_visita TEXT',
      // Migración de clientes: id del sistema anterior, para poder rastrear/matchear después
      'ALTER TABLE clientes ADD COLUMN codigo_viejo TEXT',
      'ALTER TABLE clientes ADD COLUMN observaciones TEXT',
      'ALTER TABLE productos ADD COLUMN pedido_unidades_por_paquete REAL DEFAULT NULL',
      // Fix: compras_v2 uses these columns that were missing from the original schema
      "ALTER TABLE compras ADD COLUMN condicion_pago TEXT",
      "ALTER TABLE compras ADD COLUMN estado TEXT DEFAULT 'confirmada'",
      "ALTER TABLE compras ADD COLUMN factura_pv TEXT",
      "ALTER TABLE compra_items ADD COLUMN unidad_compra TEXT DEFAULT 'Unidad'",
      "ALTER TABLE compra_items ADD COLUMN unidades_por_paquete REAL DEFAULT 1",
      // Fix: egresos_caja needs proveedor_id for pagos adelantados
      "ALTER TABLE egresos_caja ADD COLUMN proveedor_id TEXT REFERENCES proveedores(id)",
      // Clasificación de proveedor: mercaderia (default) o servicios
      "ALTER TABLE proveedores ADD COLUMN tipo_proveedor TEXT DEFAULT 'mercaderia'",
      // Gastos: período contable (YYYY-MM) y subcategoría (ej. tipo de sueldo)
      "ALTER TABLE gastos ADD COLUMN periodo TEXT",
      "ALTER TABLE gastos ADD COLUMN subcategoria TEXT",
      // Gastos: desglose factura A
      "ALTER TABLE gastos ADD COLUMN subtotal_neto REAL",
      "ALTER TABLE gastos ADD COLUMN iva_alicuota TEXT",
      "ALTER TABLE gastos ADD COLUMN iva_monto REAL",
      "ALTER TABLE gastos ADD COLUMN iibb_monto REAL",
      // Ordenes de compra — nuevo módulo
      "ALTER TABLE proveedores ADD COLUMN order_day INTEGER DEFAULT NULL",
      "ALTER TABLE proveedores ADD COLUMN alias TEXT",
      "ALTER TABLE proveedores ADD COLUMN condicion_iva TEXT",
      "ALTER TABLE proveedores ADD COLUMN agente_retencion_iva INTEGER DEFAULT 0",
      "ALTER TABLE proveedores ADD COLUMN agente_retencion_iibb INTEGER DEFAULT 0",
      "ALTER TABLE proveedores ADD COLUMN condicion_compra TEXT",
      // Compras v2 cabecera — campos de factura e IVA
      "ALTER TABLE compras ADD COLUMN subtotal_neto REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN iva_105 REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN iva_21 REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN imp_interno REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN percepcion_iva REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN percepcion_iibb REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN total_factura REAL DEFAULT 0",
      "ALTER TABLE compras ADD COLUMN condicion_compra TEXT",
      "ALTER TABLE ordenes_compra ADD COLUMN revisada_en TEXT",
      "ALTER TABLE ordenes_compra ADD COLUMN confirmada_en TEXT",
      // orden_compra_items — columnas para el nuevo flujo de sugerencia
      "ALTER TABLE orden_compra_items ADD COLUMN codigo_proveedor TEXT",
      "ALTER TABLE producto_codigo_proveedor ADD COLUMN unidades_por_precio REAL DEFAULT 1",
      "ALTER TABLE orden_compra_items ADD COLUMN stock_actual REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN stock_minimo REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN cantidad_deseada REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN ventas_30d REAL DEFAULT 0",
      "ALTER TABLE orden_compra_items ADD COLUMN ventas_prom_6m REAL DEFAULT 0",
      "ALTER TABLE orden_compra_items ADD COLUMN dias_sin_stock_6m INTEGER DEFAULT 0",  // ya no se usa
      // Sin DEFAULT a proposito: NULL = orden anterior a esta cuenta (se muestra "—", no 0).
      "ALTER TABLE orden_compra_items ADD COLUMN dias_sin_stock_30d INTEGER",
      "ALTER TABLE orden_compra_items ADD COLUMN vencidos_30d REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN cantidad_sugerida REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN cantidad_final REAL",
      "ALTER TABLE orden_compra_items ADD COLUMN unidad_pedida TEXT DEFAULT 'unidad'",
      // notas nunca tuvo su ALTER: la UI (ordenes.js) llevaba meses leyendo y
      // escribiendo esta columna como si existiera — el UPDATE fallaba en
      // silencio (db().run() traga el error) y el comentario que la cajera
      // tipeaba jamas se guardaba. Ver tambien applyOrdenCompra en sync.js.
      "ALTER TABLE orden_compra_items ADD COLUMN notas TEXT",
      // Producto pedido a un proveedor que todavia no existe en el catalogo
      // (una novedad). producto_id queda NULL y la descripcion vive aca.
      "ALTER TABLE orden_compra_items ADD COLUMN descripcion_libre TEXT",
      // etiquetas: auditoría de impresión y cambio de precio
      "ALTER TABLE productos ADD COLUMN ultima_impresion_etiqueta TEXT",
      "ALTER TABLE productos ADD COLUMN ultima_modificacion_precio TEXT",
      // Última vez que el dueño dio el OK al precio de venta (aunque no lo haya cambiado).
      "ALTER TABLE productos ADD COLUMN precio_revisado_en TEXT",
      // Promociones — campos para combos y flexibles
      "ALTER TABLE promociones ADD COLUMN precio_combo REAL DEFAULT 0",
      "ALTER TABLE promociones ADD COLUMN stock_maximo INTEGER DEFAULT 0",
      "ALTER TABLE promociones ADD COLUMN stock_vendido INTEGER DEFAULT 0",
      "ALTER TABLE promociones ADD COLUMN flexible INTEGER DEFAULT 0",
      "ALTER TABLE promociones ADD COLUMN solo_clientes_registrados INTEGER DEFAULT 0",
      "ALTER TABLE promociones ADD COLUMN cantidad_total_requerida INTEGER DEFAULT 1",
      "ALTER TABLE promociones ADD COLUMN medios_permitidos TEXT DEFAULT NULL",
      // IVA por producto (se completa/actualiza desde el carrito de compras, Factura A)
      "ALTER TABLE productos ADD COLUMN iva TEXT",
      // Markup fijo (%): con este seteado, confirmar una compra que actualiza
      // el costo recalcula precio_venta solo (costo * (1+markup/100)), sin
      // pasar por el paso de aceptar/ignorar precio sugerido. NULL = sigue el
      // comportamiento de siempre (sugerencia manual).
      "ALTER TABLE productos ADD COLUMN markup_fijo REAL",
      // Compra_items: descuento aplicado por línea + alícuota de IVA usada
      "ALTER TABLE compra_items ADD COLUMN descuento_pct REAL DEFAULT 0",
      "ALTER TABLE compra_items ADD COLUMN descuento_monto REAL DEFAULT 0",
      "ALTER TABLE compra_items ADD COLUMN iva TEXT",
      // Carga por foto (OCR con Claude Vision): de dónde vino la compra
      "ALTER TABLE compras ADD COLUMN origen_carga TEXT DEFAULT 'tradicional'",
      // medios_cobro: faltaban columnas de sincronización entre POS y ADMIN POS
      "ALTER TABLE medios_cobro ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      "ALTER TABLE medios_cobro ADD COLUMN updated_at TEXT",
      // consumo_interno: distinguir quién retira (usuario_id) de quién registra
      // (registrado_por_usuario_id), y guardar precio de venta del momento para informes
      "ALTER TABLE consumo_interno ADD COLUMN registrado_por_usuario_id TEXT",
      "ALTER TABLE consumo_interno ADD COLUMN precio_venta_unitario REAL DEFAULT 0",
      // Compra_items: líneas de ajuste (envío/descuento) sin producto real —
      // tipo distingue 'producto'/'envio'/'descuento', concepto es el texto
      // libre a mostrar cuando no hay producto_id (JOIN a productos da null)
      "ALTER TABLE compra_items ADD COLUMN tipo TEXT DEFAULT 'producto'",
      "ALTER TABLE compra_items ADD COLUMN concepto TEXT",
      // Qué sesión de caja estaba abierta cuando se cargó la compra — para
      // poder ofrecer "Editar" desde el POS solo sobre compras de la caja
      // actual (en ADMIN POS no aplica esta restricción).
      "ALTER TABLE compras ADD COLUMN sesion_caja_id TEXT",
      // Anular una compra cargada por error (operaciones_stock.js anularCompra): quien, cuando y por que.
      "ALTER TABLE compras ADD COLUMN motivo_anulacion TEXT",
      "ALTER TABLE compras ADD COLUMN anulada_en TEXT",
      "ALTER TABLE compras ADD COLUMN anulada_por TEXT",
      // Un pago a proveedor puede imputarse contra una compra o contra un gasto
      // de servicios cargado como "queda a pagar" (ver cuenta corriente).
      "ALTER TABLE imputaciones_pagos ADD COLUMN gasto_id TEXT",
      // Pausar reposicion: el producto deja de sugerirse al generar ordenes de
      // compra, pero se sigue vendiendo y su stock no se toca. Es distinto de
      // activo = 0, que ademas lo saca del POS. 'hasta' vacio significa hasta
      // que alguien lo despause; con fecha, se reanuda solo.
      "ALTER TABLE productos ADD COLUMN pausa_reposicion INTEGER DEFAULT 0",
      "ALTER TABLE productos ADD COLUMN pausa_reposicion_hasta TEXT",
      "ALTER TABLE productos ADD COLUMN pausa_reposicion_motivo TEXT",
      "ALTER TABLE productos ADD COLUMN pausa_reposicion_desde TEXT",
      // Estas cuatro nacieron sin columnas de sync y por eso nunca viajaron.
      // system_config guarda configuracion del negocio (tope de deuda por
      // defecto, denominaciones del arqueo), no del equipo. Las de flujo son la
      // planificacion del administrador, que tiene que estar tambien si abre
      // ADMIN POS desde el telefono.
      "ALTER TABLE system_config ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      "ALTER TABLE flujo_forecast ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      "ALTER TABLE flujo_liquidar ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      "ALTER TABLE flujo_pagos_prov ADD COLUMN sync_status TEXT DEFAULT 'pending'",
      // Cobros de cuenta corriente: con qué medio se cobró y en qué caja entró.
      // Antes el cobro solo bajaba la deuda del cliente y esa plata no figuraba
      // en ninguna caja, así que se perdía del arqueo.
      "ALTER TABLE cuenta_corriente ADD COLUMN medio_pago TEXT",
      "ALTER TABLE cuenta_corriente ADD COLUMN sesion_caja_id TEXT",
      // ingresos_caja nació asumiendo efectivo: su total entero se suma al
      // saldo esperado del arqueo. Con 'medio', un cobro por MercadoPago queda
      // registrado en el día sin inflar el efectivo que se cuenta a mano.
      // 'tipo' y 'cliente_id' son para distinguirlo de un ingreso suelto.
      "ALTER TABLE ingresos_caja ADD COLUMN medio TEXT",
      "ALTER TABLE ingresos_caja ADD COLUMN tipo TEXT",
      "ALTER TABLE ingresos_caja ADD COLUMN cliente_id TEXT",
      // De que venta salio (vuelto en efectivo que el cliente dejo a favor o con el que cancelo
      // deuda): anular o editar esa venta tiene que poder deshacer este ingreso.
      "ALTER TABLE ingresos_caja ADD COLUMN venta_id TEXT",
      // Descuento por redondeo de vuelto en efectivo (2/11/2026): aparte de
      // ventas.descuento (que sigue significando "descuento comercial" como
      // siempre) para poder ver en Informes cuánto costó específicamente el
      // redondeo, sin mezclarlo con otros descuentos. Ya está incluido DENTRO
      // de ventas.descuento/total (pos.js lo suma ahí también) — esta columna
      // es solo para el desglose, no cambia el total cobrado.
      "ALTER TABLE ventas ADD COLUMN descuento_redondeo REAL DEFAULT 0",
    ];
    // Las marcas de impresion de etiquetas se guardaban con un espacio donde va
    // la T ("2026-09-08 14:30:00"), mientras que ultima_modificacion_precio usa
    // toISOString(). Como se comparan como texto y ' ' < 'T', esas marcas viejas
    // pierden siempre contra un cambio de precio del mismo dia y el producto
    // sigue apareciendo como pendiente de imprimir.
    try {
      database.run(`
        UPDATE productos
        SET ultima_impresion_etiqueta = REPLACE(ultima_impresion_etiqueta, ' ', 'T')
        WHERE ultima_impresion_etiqueta LIKE '% %'
      `);
    } catch (e) { console.warn('normalizar ultima_impresion_etiqueta:', e.message); }

    // La referencia de un grupo de sustitutos tiene que tener su propia fila.
    // La importacion crea una fila por cada miembro apuntando a la referencia,
    // pero ninguna para la referencia misma, y entonces queda siendo referencia
    // de un grupo al que "no pertenece": las pantallas que preguntan por
    // producto_id no la encuentran, y —peor— stockEfectivo suma el stock de los
    // miembros sin contar el de ella, asi que un producto con mercaderia en
    // gondola se sigue sugiriendo para reponer.
    //
    // Solo completa las que faltan del todo: si la referencia ya tiene una fila
    // (aunque apunte a otro grupo) no se toca, para no dejarla con dos y que el
    // LIMIT 1 de las consultas devuelva cualquiera.
    try {
      database.run(`
        INSERT OR IGNORE INTO producto_sustitutos
          (producto_id, sustituto_id, referencia_id, activo, fecha_asignacion)
        SELECT DISTINCT ps.referencia_id, ps.referencia_id, ps.referencia_id, 1, ?
        FROM producto_sustitutos ps
        WHERE ps.referencia_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM productos p WHERE p.id = ps.referencia_id)
          AND NOT EXISTS (
            SELECT 1 FROM producto_sustitutos s WHERE s.producto_id = ps.referencia_id
          )
      `, [new Date().toISOString().slice(0, 10)]);
    } catch (e) { console.warn('autocompletar referencia de sustitutos:', e.message); }

    // es_madre: dejarla en 1 para todo producto que tenga hijos apuntandole.
    // Nada del sistema depende de esta bandera —todos los lugares que la miran
    // la combinan con los hijos reales— pero verla en 0 en un producto con
    // familia armada es confuso, y de hecho fue lo que despisto al diagnosticar
    // por que no se abria el wizard de familia. Corre en cada arranque, asi que
    // tambien cubre los hijos que se asignan desde la otra maquina.
    try {
      database.run(`
        UPDATE productos SET es_madre = 1
        WHERE COALESCE(es_madre, 0) != 1
          AND EXISTS (SELECT 1 FROM productos h WHERE h.producto_madre_id = productos.id)
      `);
    } catch(e) { console.warn('es_madre coherente:', e.message); }

    for (const sql of columnAlterations) {
      try { database.run(sql); } catch(e) { /* column already exists */ }
    }

    // ── eliminaciones — marcas de borrado que viajan por sync ────────────────
    // Un DELETE no se puede sincronizar: la fila deja de existir y el push solo
    // manda filas con sync_status='pending'. Sin esto, borrar una orden en una
    // maquina la dejaba viva en la otra para siempre, y peor: si la otra maquina
    // llegaba a pushear su copia, la resucitaba.
    // La PK es "tabla:registro_id" para que registrar dos veces el mismo borrado
    // no genere marcas duplicadas.
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS eliminaciones (
          id TEXT PRIMARY KEY,
          tabla TEXT NOT NULL,
          registro_id TEXT NOT NULL,
          fecha TEXT,
          usuario_id TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`CREATE INDEX IF NOT EXISTS idx_eliminaciones_reg
                    ON eliminaciones(tabla, registro_id)`);
    } catch(e) { console.warn('eliminaciones:', e.message); }

    // ── historial_stock — snapshot of stock per product+branch after every change ─
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS historial_stock (
          id TEXT PRIMARY KEY,
          producto_id TEXT NOT NULL REFERENCES productos(id),
          sucursal_id TEXT NOT NULL REFERENCES sucursales(id),
          stock_valor REAL NOT NULL,
          registrado_en TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      database.run(`
        CREATE INDEX IF NOT EXISTS idx_historial_stock
          ON historial_stock(producto_id, sucursal_id, registrado_en)
      `);
    } catch(e) { console.warn('historial_stock:', e.message); }

    // ── stock_movimientos — registro inmutable de CADA cambio de stock (ledger) ───
    // stock.cantidad es una CACHE: siempre igual a SUM(delta) de este registro (ver
    // moverStock / verificarIntegridadStock más abajo). Solo se agregan filas, nunca se
    // editan ni se borran: una correccion es un movimiento nuevo con signo contrario.
    // Etapa 2 (20/9/2026): sincroniza como cualquier tabla — es append-only con id propio
    // (uuid o 'saldo_inicial:<producto>:<sucursal>' para el arranque), asi que aplicar un
    // movimiento que llega es siempre INSERT OR IGNORE (nunca pisa uno que ya esta) — no hay
    // "ultimo que escribe gana" posible. Ver sync.js applyStockMovimiento.
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS stock_movimientos (
          id TEXT PRIMARY KEY,
          producto_id TEXT NOT NULL,
          sucursal_id TEXT NOT NULL,
          delta REAL NOT NULL,
          tipo TEXT NOT NULL,
          ref_tipo TEXT,
          ref_id TEXT,
          motivo TEXT,
          usuario_id TEXT,
          fecha TEXT NOT NULL,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`CREATE INDEX IF NOT EXISTS idx_stock_mov_prod
                    ON stock_movimientos(producto_id, sucursal_id, fecha)`);
      database.run(`CREATE INDEX IF NOT EXISTS idx_stock_mov_ref
                    ON stock_movimientos(ref_tipo, ref_id)`);
      // Bases que ya tenian la tabla de la etapa 1 (sin estas columnas): agregarlas.
      // OJO, bug real encontrado antes de promover esto (confirmado con sync_sim.py y
      // contra dev-kalulu): en SQLite, `ALTER TABLE ... ADD COLUMN col DEFAULT 'pending'`
      // le pone ese default a TODAS las filas que ya existian, no solo a las nuevas. En
      // una base de etapa 1, ese historial viejo incluye movimientos tipo 'sync' que
      // aplicarStockSync (ya eliminada) creaba SOLO para que la cache local siguiera
      // cuadrando con la suma de movimientos cuando llegaba el valor absoluto de `stock`
      // por el canal viejo — no son un hecho de negocio nuevo, son el reflejo local de
      // algo que YA viajo. Si ese historial queda 'pending', el push generico de esta
      // tabla lo sube por primera vez y la otra compu lo aplica (INSERT OR IGNORE +
      // recalculo de cache) como si fuera un movimiento REAL nuevo — descontando dos
      // veces algo que ya estaba reflejado en su numero actual (un stock real de 7
      // termino en 4 en las dos compus). Por eso, en el mismo try y ANTES de que
      // cualquier otra cosa de esta carga de la app pueda crear un movimiento nuevo,
      // marcamos 'synced' todo lo que el ALTER recien dejo en 'pending': en este punto
      // exacto lo unico que puede estar pending es ese historial viejo backfilleado por
      // el DEFAULT de arriba (un movimiento de esta sesion todavia no existe). Una base
      // NUEVA ya trae sync_status en el CREATE TABLE de arriba: el ALTER tira "column
      // already exists" de una y ni este UPDATE ni el ALTER de updated_at llegan a
      // correr — correcto, una base nueva no tiene historial viejo que corregir.
      try {
        database.run(`ALTER TABLE stock_movimientos ADD COLUMN sync_status TEXT DEFAULT 'pending'`);
        database.run(`UPDATE stock_movimientos SET sync_status = 'synced' WHERE sync_status = 'pending'`);
        database.run(`ALTER TABLE stock_movimientos ADD COLUMN updated_at TEXT`);
      } catch(e) { /* las columnas ya existen: esta migracion ya corrio antes */ }
      // En una base que nació vacía el stock llega de la nube junto con sus movimientos: generar un
      // saldo inicial con una descarga a medias contaría dos veces y se subiría como si fuera real.
      if (!baseRecienCreada && !(leerMarcas() & NACIDA_VACIA)) backfillSaldoInicial();
    } catch(e) { console.warn('stock_movimientos:', e.message); }

    // ── precios_historial — registro inmutable de CADA cambio de costo / precio ───
    // (pedido del usuario, 9/11/2026: "cualquiera sea el camino, debe quedar registro").
    // Mismo diseno que stock_movimientos: solo se agregan filas (nunca se editan ni se
    // borran), con id propio, y al sincronizar se aplican con INSERT OR IGNORE -- dos
    // compus pueden cambiar el precio del mismo producto sin pisarse el registro.
    //
    // QUIEN lo escribe es un TRIGGER de SQLite sobre productos, no el codigo de cada
    // pantalla: hay ~10 lugares que tocan costo/precio_venta (editor, compra, edicion de
    // compra, familia, markup fijo, historial de compras, reporte de precios, importacion,
    // edicion rapida...) y algunos arman el UPDATE dinamicamente; anotar cada uno a mano
    // deja el riesgo de olvidarse uno (ya paso con sync_status). El trigger ve TODOS.
    //
    //  - Dispara solo con AFTER UPDATE (no con INSERT OR REPLACE): el apply de sync.js
    //    reemplaza la fila entera, y ese cambio ya quedo registrado en la compu de origen
    //    (llega por la coleccion 'precios_historial'). Si el trigger tambien viera el
    //    apply, cada compu duplicaria el registro del cambio de la otra.
    //  - Solo registra si el valor CAMBIA de verdad (el editor reescribe todas las
    //    columnas en cada guardado).
    //  - El origen/referencia se pasa por la tabla de una fila _hist_ctx (un trigger no
    //    recibe parametros): ver conOrigenCambio(). Sin contexto queda origen='otro', y el
    //    test e2e test_precios_historial.py falla si algun camino conocido cae ahi.
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS precios_historial (
          id TEXT PRIMARY KEY,
          producto_id TEXT NOT NULL,
          fecha TEXT NOT NULL,
          costo_anterior REAL,
          costo_nuevo REAL,
          costo_paquete_anterior REAL,
          costo_paquete_nuevo REAL,
          precio_anterior REAL,
          precio_nuevo REAL,
          origen TEXT NOT NULL,
          ref_tipo TEXT,
          ref_id TEXT,
          detalle TEXT,
          usuario_id TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`CREATE INDEX IF NOT EXISTS idx_precios_hist_prod ON precios_historial(producto_id, fecha)`);
      database.run(`
        CREATE TABLE IF NOT EXISTS _hist_ctx (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          origen TEXT, ref_tipo TEXT, ref_id TEXT, detalle TEXT, usuario_id TEXT
        )
      `);
      // Una fila fija. El contexto NUNCA debe sobrevivir a un arranque (si la app se cerro a
      // mitad de una operacion quedaria pegado y mal-etiquetaria los cambios siguientes).
      database.run(`INSERT OR IGNORE INTO _hist_ctx (id) VALUES (1)`);
      database.run(`UPDATE _hist_ctx SET origen = NULL, ref_tipo = NULL, ref_id = NULL, detalle = NULL WHERE id = 1`);
      // DROP + CREATE en cada arranque: si cambia la definicion, no queda una version vieja.
      database.run(`DROP TRIGGER IF EXISTS trg_productos_historial_precios`);
      database.run(`
        CREATE TRIGGER trg_productos_historial_precios
        AFTER UPDATE OF costo, costo_paquete, precio_venta ON productos
        WHEN ABS(COALESCE(OLD.costo, 0) - COALESCE(NEW.costo, 0)) > 0.0001
          OR ABS(COALESCE(OLD.costo_paquete, 0) - COALESCE(NEW.costo_paquete, 0)) > 0.0001
          OR ABS(COALESCE(OLD.precio_venta, 0) - COALESCE(NEW.precio_venta, 0)) > 0.0001
        BEGIN
          INSERT INTO precios_historial
            (id, producto_id, fecha, costo_anterior, costo_nuevo, costo_paquete_anterior,
             costo_paquete_nuevo, precio_anterior, precio_nuevo, origen, ref_tipo, ref_id,
             detalle, usuario_id, sync_status, updated_at)
          SELECT lower(hex(randomblob(16))), NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 OLD.costo, NEW.costo, OLD.costo_paquete, NEW.costo_paquete,
                 OLD.precio_venta, NEW.precio_venta,
                 COALESCE(c.origen, 'otro'), c.ref_tipo, c.ref_id, c.detalle, c.usuario_id,
                 'pending', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM (SELECT 1) LEFT JOIN _hist_ctx c ON c.id = 1;
        END
      `);
    } catch(e) { console.warn('precios_historial:', e.message); }

    // ── accesos_usuarios — quién inició y quién cerró sesión (19/11/2026) ─────
    // Registro inmutable, una fila por evento, id UUID propio (nunca se reusa ni se edita):
    // sincroniza como stock_movimientos / precios_historial (INSERT OR IGNORE al recibir),
    // así que POS y Admin-POS convergen sin pisarse. Lo escriben auth.js (login/logout) vía
    // registrarAcceso(). evento: 'login' | 'logout' (botón Salir) | 'logout_auto' (la sesión
    // venció por cambio de jornada, ver auth.js). `superficie` = 'pos' | 'admin-pos' y
    // `dispositivo_id` identifica el navegador (localStorage), para saber QUÉ compu generó
    // cada evento aunque las dos tablas se mezclen. Cerrar la pestaña/apagar la compu NO deja
    // evento (el navegador no avisa de forma confiable): un 'login' sin 'logout' posterior del
    // mismo dispositivo y superficie significa "se cerró sin pasar por Salir".
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS accesos_usuarios (
          id TEXT PRIMARY KEY,
          usuario_id TEXT,
          evento TEXT NOT NULL,
          fecha TEXT NOT NULL,
          superficie TEXT,
          dispositivo_id TEXT,
          motivo TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`CREATE INDEX IF NOT EXISTS idx_accesos_fecha ON accesos_usuarios(fecha)`);
    } catch(e) { console.warn('accesos_usuarios:', e.message); }

    // ── Control de stock por tandas (13/12/2026) ───────────────────────────────
    // Toda lectura/escritura pasa por js/modules/control_stock_motor.js. Se guarda lo contado y
    // la DIFERENCIA contra el stock de ese momento (delta), nunca un stock a imponer: las ventas
    // posteriores al conteo se conservan solas. Ninguna fila se borra (una línea reemplazada queda
    // 'descartado'). Sin CHECK a propósito: run() traga los errores y fallaría en silencio.
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS ubicaciones_stock (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT,
          nombre TEXT NOT NULL,
          orden INTEGER DEFAULT 0,
          activo INTEGER DEFAULT 1,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`
        CREATE TABLE IF NOT EXISTS control_stock_tandas (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT,
          usuario_id TEXT,
          fecha_inicio TEXT NOT NULL,
          fecha_cierre TEXT,
          estado TEXT DEFAULT 'abierta',
          nota TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`
        CREATE TABLE IF NOT EXISTS control_stock_items (
          id TEXT PRIMARY KEY,
          tanda_id TEXT,
          producto_id TEXT,
          sucursal_id TEXT,
          stock_sistema REAL,
          stock_contado REAL,
          delta REAL,
          contado_original REAL,
          desglose TEXT,
          costo_unitario REAL,
          precio_venta REAL,
          usuario_id TEXT,
          fecha_conteo TEXT,
          estado TEXT DEFAULT 'pendiente',
          resuelto_por TEXT,
          fecha_resolucion TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`CREATE INDEX IF NOT EXISTS idx_control_items_producto ON control_stock_items(producto_id, estado)`);
      database.run(`CREATE INDEX IF NOT EXISTS idx_control_items_tanda ON control_stock_items(tanda_id)`);
    } catch(e) { console.warn('control_stock:', e.message); }

    // ── venta_promociones — historial de uso de cada promoción ────────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS venta_promociones (
          id TEXT PRIMARY KEY,
          venta_id TEXT REFERENCES ventas(id),
          promocion_id TEXT REFERENCES promociones(id),
          veces INTEGER DEFAULT 1,
          descuento_aplicado REAL DEFAULT 0,
          fecha TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('venta_promociones:', e.message); }

    // ── Cuenta Corriente Proveedores ──────────────────────────────────────────
    // pagos_proveedores: payment header (who, when, notes)
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS pagos_proveedores (
          id TEXT PRIMARY KEY,
          proveedor_id TEXT NOT NULL REFERENCES proveedores(id),
          fecha TEXT NOT NULL,
          observaciones TEXT,
          usuario_id TEXT REFERENCES usuarios(id),
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('pagos_proveedores:', e.message); }

    // pagos_proveedores_metodos: breakdown by payment method (one payment can have multiple)
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS pagos_proveedores_metodos (
          id TEXT PRIMARY KEY,
          pago_id TEXT NOT NULL REFERENCES pagos_proveedores(id),
          metodo TEXT NOT NULL CHECK(metodo IN ('efectivo','transferencia','caja_seamus','mercadopago','nota_credito')),
          monto REAL NOT NULL,
          referencia TEXT,
          sesion_caja_id TEXT REFERENCES sesiones_caja(id)
        )
      `);
    } catch(e) { console.warn('pagos_proveedores_metodos:', e.message); }

    // Migración: ampliar CHECK constraint de pagos_proveedores_metodos (caja_seamus, mercadopago y, desde las
    // notas de credito de proveedor, 'nota_credito': una NC es un credito imputable, igual que un pago)
    try {
      const ppmSchema = database.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='pagos_proveedores_metodos'`
      );
      let ppmSql = '';
      if (ppmSchema.step()) ppmSql = ppmSchema.getAsObject().sql || '';
      ppmSchema.free();
      if (ppmSql && !ppmSql.includes('nota_credito')) {
        database.run(`ALTER TABLE pagos_proveedores_metodos RENAME TO pagos_proveedores_metodos_bak`);
        database.run(`
          CREATE TABLE pagos_proveedores_metodos (
            id TEXT PRIMARY KEY,
            pago_id TEXT NOT NULL REFERENCES pagos_proveedores(id),
            metodo TEXT NOT NULL CHECK(metodo IN ('efectivo','transferencia','caja_seamus','mercadopago','nota_credito')),
            monto REAL NOT NULL,
            referencia TEXT,
            sesion_caja_id TEXT REFERENCES sesiones_caja(id)
          )
        `);
        database.run(`INSERT INTO pagos_proveedores_metodos SELECT * FROM pagos_proveedores_metodos_bak`);
        database.run(`DROP TABLE pagos_proveedores_metodos_bak`);
        console.log('✅ Migración pagos_proveedores_metodos: CHECK constraint ampliado');
      }
    } catch(e) { console.warn('migración pagos_proveedores_metodos:', e.message); }

    // imputaciones_pagos: links a payment (or portion) to a specific compra
    // compra_id NULL means the credit is "orphan" (paid in advance, not yet matched)
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS imputaciones_pagos (
          id TEXT PRIMARY KEY,
          pago_id TEXT NOT NULL REFERENCES pagos_proveedores(id),
          compra_id TEXT REFERENCES compras(id),
          monto_imputado REAL NOT NULL,
          fecha TEXT NOT NULL
        )
      `);
    } catch(e) { console.warn('imputaciones_pagos:', e.message); }

    // ── Notas de credito de proveedor ─────────────────────────────────────────
    // Una NC es un pago con metodo 'nota_credito' (su credito, sus imputaciones y el
    // saldo salen solos de las mismas cuentas que ya usan los pagos). Estas columnas
    // y la tabla de lineas guardan lo propio de la NC; los pagos comunes quedan con
    // tipo='pago' y el resto en NULL/0.
    const ncMigrations = [
      "ALTER TABLE pagos_proveedores ADD COLUMN tipo TEXT DEFAULT 'pago'",
      "ALTER TABLE pagos_proveedores ADD COLUMN numero_comprobante TEXT",
      "ALTER TABLE pagos_proveedores ADD COLUMN condicion_nc TEXT",
      "ALTER TABLE pagos_proveedores ADD COLUMN compra_origen_id TEXT",
      "ALTER TABLE pagos_proveedores ADD COLUMN nc_provisoria INTEGER DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN subtotal_neto REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN iva_105 REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN iva_21 REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN imp_interno REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN percepcion_iva REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN percepcion_iibb REAL DEFAULT 0",
      "ALTER TABLE pagos_proveedores ADD COLUMN sucursal_id TEXT",
    ];
    for (const sql of ncMigrations) {
      try { database.run(sql); } catch(e) { /* column already exists */ }
    }
    // Lineas de una NC: 'producto' (devolucion: baja stock salvo mueve_stock=0) o
    // 'concepto' (descuento / bonificacion: solo plata). subtotal va NETO de IVA.
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS pagos_proveedores_items (
          id TEXT PRIMARY KEY,
          pago_id TEXT NOT NULL REFERENCES pagos_proveedores(id),
          tipo TEXT NOT NULL DEFAULT 'producto',
          producto_id TEXT,
          concepto TEXT,
          cantidad REAL DEFAULT 0,
          costo_unitario REAL DEFAULT 0,
          subtotal REAL DEFAULT 0,
          iva TEXT,
          mueve_stock INTEGER DEFAULT 1
        )
      `);
    } catch(e) { console.warn('pagos_proveedores_items:', e.message); }

    // ── Remitos — albaranes de entrega sin factura ────────────────────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS remitos (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          proveedor_id TEXT REFERENCES proveedores(id),
          usuario_id TEXT REFERENCES usuarios(id),
          fecha TEXT NOT NULL,
          numero_remito TEXT,
          estado TEXT DEFAULT 'pendiente' CHECK(estado IN ('pendiente','facturado')),
          compra_id TEXT REFERENCES compras(id),
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('remitos:', e.message); }

    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS remito_items (
          id TEXT PRIMARY KEY,
          remito_id TEXT NOT NULL REFERENCES remitos(id),
          producto_id TEXT REFERENCES productos(id),
          cantidad REAL NOT NULL,
          unidad_compra TEXT DEFAULT 'Unidad',
          unidades_por_paquete REAL DEFAULT 1
        )
      `);
    } catch(e) { console.warn('remito_items:', e.message); }

    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS compras_pausadas (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          usuario_id TEXT REFERENCES usuarios(id),
          snapshot TEXT NOT NULL,
          proveedor_nombre TEXT,
          num_items INTEGER DEFAULT 0,
          total_estimado REAL DEFAULT 0,
          created_at TEXT,
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('compras_pausadas:', e.message); }

    try {
      // "Ajuste de precios" post-compra pausado (compras_v2.js showSuccessScreen/
      // showResumenFinal): antes vivía SOLO en localStorage de la compu donde se
      // pausó ("Podés retomarlo desde Operaciones de Stock" — nunca desde otra
      // compu). Un solo pendiente a la vez por sucursal (mismo comportamiento que
      // tenía la clave única de localStorage): id determinístico, INSERT OR
      // REPLACE lo pisa si ya había uno.
      database.run(`
        CREATE TABLE IF NOT EXISTS ajustes_precio_pendientes (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          usuario_id TEXT REFERENCES usuarios(id),
          snapshot TEXT NOT NULL,
          created_at TEXT,
          updated_at TEXT,
          sync_status TEXT DEFAULT 'pending'
        )
      `);
    } catch(e) { console.warn('ajustes_precio_pendientes:', e.message); }

    try {
      // Buzón de consultas y sugerencias de las empleadas (14/10/2026): cualquier
      // usuario logueado puede cargar una (POS o Admin-POS); el admin las revisa
      // y responde desde Admin-POS. `adjuntos` guarda un JSON ([{base64,
      // mediaType}, ...], ya redimensionadas en el cliente) — viaja como
      // cualquier columna TEXT, no hace falta tabla hija.
      // `decision` solo aplica a tipo='sugerencia' (aceptada/con_cambios/rechazada);
      // una consulta queda simplemente 'respondida'.
      database.run(`
        CREATE TABLE IF NOT EXISTS sugerencias (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          usuario_id TEXT REFERENCES usuarios(id),
          tipo TEXT CHECK(tipo IN ('consulta','sugerencia')),
          texto TEXT NOT NULL,
          adjuntos TEXT,
          estado TEXT DEFAULT 'pendiente' CHECK(estado IN ('pendiente','respondida')),
          decision TEXT CHECK(decision IN ('aceptada','con_cambios','rechazada')),
          respuesta TEXT,
          respondida_por TEXT REFERENCES usuarios(id),
          respondida_en TEXT,
          fecha TEXT,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('sugerencias:', e.message); }

    // Los borradores (ventas pausadas del POS y compras pausadas) ahora se
    // sincronizan: se pueden retomar desde OTRA caja y verse desde Admin-POS. Para
    // eso necesitan sync_status/updated_at. Las filas que ya existian quedan
    // 'pending' (default) y se suben una vez.
    for (const sql of [
      `ALTER TABLE pedidos_abiertos ADD COLUMN sync_status TEXT DEFAULT 'pending'`,
      `ALTER TABLE pedidos_abiertos ADD COLUMN updated_at TEXT`,
      `ALTER TABLE compras_pausadas ADD COLUMN sync_status TEXT DEFAULT 'pending'`,
    ]) {
      try { database.run(sql); } catch(e) { /* la columna ya existe */ }
    }

    // ── Usuarios — autenticación local (username + password_hash) ─────────────
    const usuariosMigrations = [
      `ALTER TABLE usuarios ADD COLUMN username TEXT`,
      `ALTER TABLE usuarios ADD COLUMN password_hash TEXT`,
      `ALTER TABLE usuarios ADD COLUMN permisos_json TEXT`,
      // Sello de "cuándo cambió la contraseña de verdad" (ver sync.js
      // applyUsuarioFull) — sin esto, tocar cualquier otro campo del usuario
      // desde la otra compu (ej. un permiso) repisaba la contraseña vigente
      // con la copia local vieja que esa compu tenía guardada.
      `ALTER TABLE usuarios ADD COLUMN password_updated_at TEXT`,
    ];
    for (const sql of usuariosMigrations) {
      try { database.run(sql); } catch(e) { /* column already exists */ }
    }

    // Migración: poblar username para usuarios legacy (creados sin username)
    // Usamos database.prepare() directamente (query() exige isInitialized=true, que aún es false aquí)
    try {
      database.run(
        `UPDATE usuarios SET username = 'admin' WHERE (username IS NULL OR username = '') AND firebase_uid = 'dev-admin'`
      );
      // Para cualquier otro usuario sin username, generar uno desde el nombre
      const stmtSinUser = database.prepare(
        `SELECT id, nombre FROM usuarios WHERE username IS NULL OR username = ''`
      );
      const sinUsername = [];
      while (stmtSinUser.step()) sinUsername.push(stmtSinUser.getAsObject());
      stmtSinUser.free();

      for (const u of sinUsername) {
        const generated = (u.nombre || 'usuario')
          .toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]/g, '.').replace(/\.+/g, '.').replace(/^\.|\.$/g, '');
        database.run(
          `UPDATE usuarios SET username = ? WHERE id = ?`,
          [generated || u.id.slice(0, 8), u.id]
        );
      }
    } catch(e) { console.warn('username migration:', e.message); }

    // Migración: asignar contraseña por defecto ('kalulu123') a usuarios sin password_hash
    try {
      const stmtSinPass = database.prepare(
        `SELECT id FROM usuarios WHERE password_hash IS NULL OR password_hash = ''`
      );
      const sinPass = [];
      while (stmtSinPass.step()) sinPass.push(stmtSinPass.getAsObject());
      stmtSinPass.free();

      if (sinPass.length > 0) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('kalulu123'));
        const defaultHash = Array.from(new Uint8Array(buf))
          .map(b => b.toString(16).padStart(2, '0')).join('');
        for (const u of sinPass) {
          database.run(
            `UPDATE usuarios SET password_hash = ? WHERE id = ?`,
            [defaultHash, u.id]
          );
        }
        console.log(`🔑 ${sinPass.length} usuario(s) sin contraseña recibieron la clave por defecto: kalulu123`);
      }
    } catch(e) { console.warn('password_hash migration:', e.message); }

    // Migración: expandir permisos legacy (can_productos, can_proveedores,
    // can_operaciones_stock) a los permisos nuevos y más granulares
    // (can_ver_productos/can_editar_productos/can_ver_costos,
    // can_cta_cte_proveedores, can_roturas_vencimientos — ver auth.js).
    // Preserva el acceso que el usuario ya tenía (si podía gestionar
    // productos antes, ahora puede ver+editar+ver costos; nunca se le saca
    // acceso al actualizar). Idempotente: solo toca usuarios que todavía no
    // tienen la clave nueva seteada.
    try {
      const stmtPerm = database.prepare(
        `SELECT id, permisos_json FROM usuarios WHERE permisos_json IS NOT NULL AND permisos_json != ''`
      );
      const conPermisos = [];
      while (stmtPerm.step()) conPermisos.push(stmtPerm.getAsObject());
      stmtPerm.free();

      let migrados = 0;
      for (const u of conPermisos) {
        let permisos;
        try { permisos = JSON.parse(u.permisos_json); } catch { continue; }
        if (!permisos || typeof permisos !== 'object') continue;

        let cambio = false;
        if (permisos.can_productos !== undefined && permisos.can_ver_productos === undefined) {
          permisos.can_ver_productos    = !!permisos.can_productos;
          permisos.can_editar_productos = !!permisos.can_productos;
          permisos.can_ver_costos       = !!permisos.can_productos;
          cambio = true;
        }
        if (permisos.can_proveedores !== undefined && permisos.can_cta_cte_proveedores === undefined) {
          permisos.can_cta_cte_proveedores = !!permisos.can_proveedores;
          cambio = true;
        }
        if (permisos.can_operaciones_stock !== undefined && permisos.can_roturas_vencimientos === undefined) {
          permisos.can_roturas_vencimientos = !!permisos.can_operaciones_stock;
          cambio = true;
        }
        // can_informes se desglosó en un permiso por informe (21/10/2026, ver
        // auth.js) — un usuario que ya tenía can_informes=true (o false) NO
        // pierde ni gana acceso: se le replica ese mismo valor en los 10
        // permisos nuevos, igual criterio que las expansiones de arriba.
        if (permisos.can_informes !== undefined && permisos.can_informes_ventas_producto === undefined) {
          const valInf = !!permisos.can_informes;
          permisos.can_informes_ventas_producto    = valInf;
          permisos.can_informes_analitica_producto = valInf;
          permisos.can_informes_ventas_transaccion = valInf;
          permisos.can_informes_quiebres_stock     = valInf;
          permisos.can_informes_ventas_vendedor    = valInf;
          permisos.can_informes_aging_cc           = valInf;
          permisos.can_informes_resumen_diario     = valInf;
          permisos.can_informes_stock_muerto       = valInf;
          permisos.can_informes_salidas_stock      = valInf;
          permisos.can_informes_sustitutos_grupos  = valInf;
          cambio = true;
        }

        if (cambio) {
          database.run(`UPDATE usuarios SET permisos_json = ? WHERE id = ?`, [JSON.stringify(permisos), u.id]);
          migrados++;
        }
      }
      if (migrados > 0) console.log(`🔐 ${migrados} usuario(s) migrados a los permisos granulares nuevos`);
    } catch(e) { console.warn('permisos_json migration:', e.message); }

    // Migración: un producto no debería tener más de un código de barras
    // marcado es_principal=1 — nada en el schema lo impedía, y en el JOIN de
    // Órdenes de Compra (y varios otros módulos que hacen el mismo JOIN) un
    // producto así aparecía DOS VECES: misma fila de orden, mismo id,
    // duplicada. Ademas de verse mal, eso trababa la navegación con flechas
    // (mismo id repetido en la lista → el "siguiente" nunca avanzaba del
    // par duplicado). Se conserva el más antiguo (menor rowid) y se le saca
    // la marca a los demás — no se borran, siguen sirviendo como código
    // alternativo.
    try {
      const dupStmt = database.prepare(`
        SELECT producto_id FROM codigos_barras
        WHERE es_principal = 1
        GROUP BY producto_id
        HAVING COUNT(*) > 1
      `);
      const dupProductos = [];
      while (dupStmt.step()) dupProductos.push(dupStmt.getAsObject().producto_id);
      dupStmt.free();

      for (const productoId of dupProductos) {
        database.run(`
          UPDATE codigos_barras SET es_principal = 0
          WHERE producto_id = ? AND es_principal = 1
            AND rowid NOT IN (
              SELECT MIN(rowid) FROM codigos_barras
              WHERE producto_id = ? AND es_principal = 1
            )
        `, [productoId, productoId]);
      }
      if (dupProductos.length > 0) {
        console.log(`🏷️ ${dupProductos.length} producto(s) tenían más de un código de barras "principal" — corregido`);
      }
    } catch(e) { console.warn('codigos_barras es_principal dedup migration:', e.message); }

    // ── Consumo Interno — tabla dedicada para mayor trazabilidad ──────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS consumo_interno (
          id TEXT PRIMARY KEY,
          producto_id TEXT NOT NULL REFERENCES productos(id),
          sucursal_id TEXT REFERENCES sucursales(id),
          usuario_id TEXT NOT NULL REFERENCES usuarios(id),
          registrado_por_usuario_id TEXT REFERENCES usuarios(id),
          cantidad REAL NOT NULL,
          costo_unitario REAL DEFAULT 0,
          precio_venta_unitario REAL DEFAULT 0,
          motivo TEXT,
          observaciones TEXT,
          fecha TEXT NOT NULL,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('consumo_interno:', e.message); }

    // ── Pagos de Gastos — pagos parciales o múltiples por gasto ─────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS gastos_pagos (
          id TEXT PRIMARY KEY,
          gasto_id TEXT NOT NULL REFERENCES gastos(id),
          fecha TEXT NOT NULL,
          metodo_pago TEXT NOT NULL,
          monto REAL NOT NULL,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('gastos_pagos:', e.message); }

    // ── Gastos Generales — facturas de servicios, sueldos, etc. ──────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS gastos (
          id TEXT PRIMARY KEY,
          sucursal_id TEXT REFERENCES sucursales(id),
          usuario_id TEXT REFERENCES usuarios(id),
          fecha TEXT NOT NULL,
          categoria TEXT NOT NULL,
          descripcion TEXT NOT NULL,
          monto REAL NOT NULL,
          metodo_pago TEXT DEFAULT 'efectivo',
          comprobante TEXT,
          proveedor_id TEXT REFERENCES proveedores(id),
          observaciones TEXT,
          periodo TEXT,
          subcategoria TEXT,
          subtotal_neto REAL,
          iva_alicuota TEXT,
          iva_monto REAL,
          iibb_monto REAL,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('gastos:', e.message); }

    // Nota de debito de proveedor: es un gasto "queda a pagar" (suma deuda y se paga como una
    // factura) marcado con tipo 'nota_debito', con su desglose fiscal y sus lineas.
    // subtotal_neto, iva_monto e iibb_monto (percepcion IIBB) ya existian.
    for (const sql of [
      "ALTER TABLE gastos ADD COLUMN tipo TEXT",
      "ALTER TABLE gastos ADD COLUMN condicion_nd TEXT",
      "ALTER TABLE gastos ADD COLUMN compra_origen_id TEXT",
      "ALTER TABLE gastos ADD COLUMN iva_105 REAL",
      "ALTER TABLE gastos ADD COLUMN iva_21 REAL",
      "ALTER TABLE gastos ADD COLUMN imp_interno REAL",
      "ALTER TABLE gastos ADD COLUMN percepcion_iva REAL",
    ]) {
      try { database.run(sql); } catch(e) { /* column already exists */ }
    }
    // Lineas de una ND: 'producto' (ingresa stock salvo mueve_stock=0) o 'concepto' (solo plata).
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS gastos_items (
          id TEXT PRIMARY KEY,
          gasto_id TEXT NOT NULL REFERENCES gastos(id),
          tipo TEXT NOT NULL DEFAULT 'producto',
          producto_id TEXT,
          concepto TEXT,
          cantidad REAL DEFAULT 0,
          costo_unitario REAL DEFAULT 0,
          subtotal REAL DEFAULT 0,
          iva TEXT,
          mueve_stock INTEGER DEFAULT 1
        )
      `);
    } catch(e) { console.warn('gastos_items:', e.message); }

    // (18/9/2026) La tabla caja_admin ("Caja Seamus", fondo personal del admin) se
    // dejo de crear: la funcion no se usaba y sus retiros/pagos ya no se registran.
    // En bases existentes la tabla y su historial siguen ahi, sin tocar (no se hace
    // DROP a proposito); si la funcion vuelve, se reimplementa desde cero.

    // ── Flujo de Fondos — proyecciones manuales de ingresos / egresos ─────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS flujo_forecast (
          id TEXT PRIMARY KEY,
          fecha TEXT NOT NULL,
          tipo TEXT NOT NULL CHECK(tipo IN ('ingreso','egreso')),
          monto REAL NOT NULL DEFAULT 0,
          updated_at TEXT,
          UNIQUE(fecha, tipo)
        )
      `);
    } catch(e) { console.warn('flujo_forecast:', e.message); }

    try {
      database.run(`ALTER TABLE proveedores ADD COLUMN dia_entrega INTEGER DEFAULT NULL`);
    } catch(e) { /* columna ya existe */ }

    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS flujo_liquidar (
          fecha TEXT PRIMARY KEY,
          monto REAL NOT NULL DEFAULT 0,
          updated_at TEXT
        )
      `);
    } catch(e) { console.warn('flujo_liquidar:', e.message); }

    // ── Medios de Cobro — configurable payment methods ────────────────────────
    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS medios_cobro (
          id TEXT PRIMARY KEY,
          nombre TEXT NOT NULL,
          icono TEXT DEFAULT '',
          activo INTEGER DEFAULT 1,
          orden INTEGER DEFAULT 0,
          sync_status TEXT DEFAULT 'pending',
          updated_at TEXT
        )
      `);
      database.run(`INSERT OR IGNORE INTO medios_cobro (id, nombre, icono, activo, orden) VALUES ('efectivo', 'Efectivo', '💵', 1, 0)`);
      database.run(`INSERT OR IGNORE INTO medios_cobro (id, nombre, icono, activo, orden) VALUES ('mercadopago', 'Mercado Pago', '📲', 1, 1)`);
    } catch(e) { console.warn('medios_cobro:', e.message); }

    try {
      database.run(`
        CREATE TABLE IF NOT EXISTS flujo_pagos_prov (
          id TEXT PRIMARY KEY,
          proveedor_id TEXT NOT NULL,
          fecha TEXT NOT NULL,
          monto REAL NOT NULL DEFAULT 0,
          es_estimado INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT,
          UNIQUE(proveedor_id, fecha)
        )
      `);
    } catch(e) { console.warn('flujo_pagos_prov:', e.message); }

    // Primera vez: si no hay usuarios, crear sucursal y admin por defecto
    try {
      const stmt = database.prepare('SELECT COUNT(*) as count FROM usuarios');
      let count = 0;
      if (stmt.step()) count = stmt.getAsObject().count;
      stmt.free();

      if (count === 0) {
        database.run(
          `INSERT OR IGNORE INTO sucursales (id, nombre, activa, sync_status, updated_at)
           VALUES ('1', 'Kalulu', 1, 'pending', datetime('now'))`
        );
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('kalulu123'));
        const hash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
        const uid = crypto.randomUUID();
        database.run(
          `INSERT INTO usuarios (id, firebase_uid, nombre, username, password_hash, rol, sucursal_id, activo, sync_status, updated_at)
           VALUES (?, 'dev-admin', 'Admin', 'admin', ?, 'admin', '1', 1, 'pending', datetime('now'))`,
          [uid, hash]
        );
        console.log('✅ Primera instalación: usuario admin / kalulu123 creado');
      }
    } catch(e) { console.warn('init admin:', e.message); }

    if (baseRecienCreada) {
      noSubirDatosDeFabrica();
      ponerMarca(NACIDA_VACIA, true);
      baseRecienCreada = false;
    }

    await saveDatabase();
    console.log('✅ All tables created');
  }

  /**
   * Execute a SELECT query
   * @param {string} sql - SQL query
   * @param {Array} params - Query parameters
   * @returns {Array} Array of row objects
   */
  function query(sql, params = []) {
    if (!db.isInitialized || !database) {
      throw new Error('Database not initialized');
    }

    try {
      const stmt = database.prepare(sql);
      stmt.bind(params);
      
      const result = [];
      while (stmt.step()) {
        result.push(stmt.getAsObject());
      }
      stmt.free();
      return result;
    } catch (error) {
      console.error('Query error:', error, sql);
      return [];
    }
  }

  /**
   * Execute an INSERT/UPDATE/DELETE statement
   * @param {string} sql - SQL statement
   * @param {Array} params - Statement parameters
   * @returns {Object} {lastID, changes}
   */
  let batchMode = false;

  // Ultimo error SQL de run(). run() a proposito NO propaga excepciones (hay
  // muchos flujos que dependen de que no lo haga), asi que sin esto un INSERT
  // roto —por ejemplo una columna que falta porque db.js quedo cacheado— queda
  // solo como un console.error y el llamador no tiene con que explicarle al
  // usuario que fue lo que paso.
  let lastRunError = null;

  function getLastError() {
    return lastRunError;
  }

  function run(sql, params = []) {
    if (!db.isInitialized || !database) {
      throw new Error('Database not initialized');
    }

    try {
      // Quien hizo el cambio de costo/precio (precios_historial, ver el trigger): se toma
      // del usuario logueado para CUALQUIER UPDATE a productos, venga de donde venga.
      if (/^\s*UPDATE\s+productos\b/i.test(sql)) {
        try {
          database.run(`UPDATE _hist_ctx SET usuario_id = ? WHERE id = 1`,
                       [window.SGA_Auth?.getCurrentUser?.()?.id || null]);
        } catch (e) { /* sin tabla de contexto: el trigger registra sin usuario */ }
      }
      const stmt = database.prepare(sql);
      stmt.bind(params);
      stmt.step();
      stmt.free();

      if (!batchMode) saveDatabase();

      lastRunError = null;
      return {
        lastID: null,
        changes: 1
      };
    } catch (error) {
      lastRunError = {
        message: error.message,
        sql: String(sql).trim().replace(/\s+/g, ' ').slice(0, 160),
        at: new Date().toISOString(),
      };
      console.error('Run error:', error, sql);
      return { lastID: null, changes: 0 };
    }
  }

  // Tablas cuyo borrado se propaga, y sus hijos. Es una lista blanca: el nombre
  // de tabla llega desde un documento de Firestore y se interpola en el SQL.
  const HIJOS_DE = {
    ordenes_compra: [['orden_compra_items', 'orden_id']],
    compras:        [['compra_items', 'compra_id']],
    productos:      [['codigos_barras', 'producto_id'],
                     ['producto_sustitutos', 'producto_id'],
                     ['producto_sustitutos', 'sustituto_id']],
    promociones:    [['promocion_items', 'promocion_id']],
    ventas:         [['venta_items', 'venta_id'], ['venta_pagos', 'venta_id']],
    clientes:       [],
    proveedores:    [],
    gastos:         [['gastos_items', 'gasto_id']],
    cuenta_corriente: [],
    ingresos_caja:    [],
    // Anular un pago a proveedor (SGA_PagosProveedores.anularPago): se borra el
    // pago con sus medios e imputaciones, y —si salio efectivo de una caja
    // abierta— el egreso que lo espejaba en esa caja.
    pagos_proveedores: [['pagos_proveedores_metodos', 'pago_id'], ['imputaciones_pagos', 'pago_id'],
                        ['pagos_proveedores_items', 'pago_id']],
    egresos_caja:      [],
    // Anular una compra libera lo que un pago le habia imputado: se borra SOLO la
    // imputacion (el pago sigue, su credito vuelve a estar disponible).
    imputaciones_pagos: [],
    // Borradores: se retoman/borran desde cualquier caja o desde Admin-POS.
    pedidos_abiertos: [],
    compras_pausadas: [],
    ajustes_precio_pendientes: [],
    // Remito cargado por error (duplicado, proveedor equivocado, etc.): el
    // receptor (applyRemito, sync.js) ya chequeaba fueEliminado desde que se
    // creó esta tabla, pero nunca se podía REGISTRAR el borrado porque
    // 'remitos' no estaba en este mapa -- registrarEliminacion() tiraba un
    // warn y no hacía nada. Encontrado 10/10/2026 al necesitar borrar un
    // remito mal cargado. El stock que sumó al cargarse NO se revierte acá
    // (no hay forma genérica de saber si corresponde): quien borra el
    // remito tiene que revertirlo aparte, ver stock_movimientos con
    // ref_tipo='remitos' y ref_id=<este id>.
    remitos: [['remito_items', 'remito_id']],
    // Usuario "admin" duplicado (bootstrap local de un dispositivo que nunca
    // sincronizó con otro antes de crear el suyo propio): mismo gap que
    // 'remitos', pero más profundo -- acá faltaba TANTO el registro de este
    // lado (este mapa) COMO el chequeo fueEliminado del lado que recibe
    // (applyUsuarioFull, sync.js), que ni siquiera lo tenía. Encontrado
    // 13/10/2026 al limpiar usuarios "admin" repetidos.
    usuarios: [],
    // Buzón de consultas/sugerencias: registrado desde el vamos (sin esperar
    // a que haga falta de verdad) — ver el comentario de 'usuarios' arriba
    // sobre por qué este gap se descubre siempre demasiado tarde.
    sugerencias: [],
  };

  /**
   * Deja constancia de que un registro se borro, para que el borrado viaje.
   * Llamar SIEMPRE junto al DELETE, no en lugar de el.
   */
  function registrarEliminacion(tabla, registroId) {
    if (!HIJOS_DE[tabla]) {
      console.warn('registrarEliminacion: tabla no habilitada:', tabla);
      return;
    }
    try {
      const ts  = new Date().toISOString();
      const uid = window.SGA_Auth?.getCurrentUser?.()?.id || null;
      database.run(
        `INSERT OR REPLACE INTO eliminaciones
           (id, tabla, registro_id, fecha, usuario_id, sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [tabla + ':' + registroId, tabla, registroId, ts, uid, ts]
      );
      if (!batchMode) saveDatabase();
    } catch (e) {
      console.warn('registrarEliminacion:', e.message);
    }
  }

  /** Borra un registro y sus hijos. Lo usa el sync al recibir una marca. */
  function aplicarEliminacion(tabla, registroId) {
    const hijos = HIJOS_DE[tabla];
    if (!hijos) {
      console.warn('aplicarEliminacion: tabla no habilitada:', tabla);
      return false;
    }
    try {
      for (const [tablaHija, campo] of hijos) {
        database.run(`DELETE FROM ${tablaHija} WHERE ${campo} = ?`, [registroId]);
      }
      database.run(`DELETE FROM ${tabla} WHERE id = ?`, [registroId]);
      if (!batchMode) saveDatabase();
      return true;
    } catch (e) {
      console.warn('aplicarEliminacion:', e.message);
      return false;
    }
  }

  /** True si ese registro figura como borrado. Evita que un documento viejo lo reviva. */
  function fueEliminado(tabla, registroId) {
    try {
      const r = query(
        `SELECT 1 AS x FROM eliminaciones WHERE tabla = ? AND registro_id = ? LIMIT 1`,
        [tabla, registroId]
      );
      return Array.isArray(r) && r.length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * Insert a snapshot of the current stock into historial_stock.
   * Call this immediately after any UPDATE/INSERT to the `stock` table.
   * @param {string} productoId
   * @param {string} sucursalId
   */
  function registrarHistorialStock(productoId, sucursalId) {
    try {
      const rows = query(
        'SELECT cantidad FROM stock WHERE producto_id = ? AND sucursal_id = ?',
        [productoId, sucursalId]
      );
      if (!rows.length) return;
      const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2) + Date.now().toString(36);
      run(
        `INSERT INTO historial_stock (id, producto_id, sucursal_id, stock_valor, registrado_en)
         VALUES (?, ?, ?, ?, datetime('now'))`,
        [id, productoId, sucursalId, rows[0].cantidad]
      );
    } catch(e) {
      console.warn('registrarHistorialStock error:', e.message);
    }
  }

  // ─── Movimientos de stock (ledger): el UNICO punto de escritura de stock ──────
  // Ningun otro archivo escribe la tabla stock (regla estatica que corre
  // tests/e2e/test_stock_ledger.py). Cada cambio deja un movimiento inmutable y
  // actualiza la cache stock.cantidad en la MISMA transaccion, asi que
  // stock.cantidad == SUM(stock_movimientos.delta) siempre (verificarIntegridadStock).

  function nuevoUuid() {
    return (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  /**
   * Cambia el stock de un producto en una sucursal por `delta` (+ suma, - resta).
   *
   * @param {Object}  o
   * @param {string}  o.productoId
   * @param {string}  o.sucursalId
   * @param {number}  o.delta
   * @param {string}  o.tipo            venta | anulacion_venta | devolucion | compra | remito | ajuste_positivo | rotura | ...
   * @param {string=} o.refTipo         tabla del documento que origino el movimiento (ventas, compras, remitos, stock_ajustes...)
   * @param {string=} o.refId           id de ese documento
   * @param {string=} o.motivo
   * @param {string=} o.usuarioId       por defecto, el usuario logueado
   * @param {string=} o.id              id fijo del movimiento, para que dos compus que aplican la MISMA
   *                                    operacion no la sumen dos veces (el receptor es INSERT OR IGNORE)
   * @param {boolean} o.crearSiNoExiste por defecto true. En false, si el producto no tiene fila de stock no
   *                                    se hace nada (asi funcionaban la venta, la anulacion y la devolucion).
   * @returns {string|null} id del movimiento, o null si no hubo cambio.
   * Tira si los datos son invalidos: antes los errores de escritura se tragaban en silencio.
   */
  function moverStock(o) {
    o = o || {};
    const delta = Number(o.delta);
    if (!o.productoId || !o.sucursalId) throw new Error('moverStock: falta el producto o la sucursal');
    if (!o.tipo) throw new Error('moverStock: falta el tipo de movimiento');
    if (!Number.isFinite(delta)) throw new Error('moverStock: delta invalido (' + o.delta + ')');
    if (Math.abs(delta) < 1e-9) return null;

    const crear = o.crearSiNoExiste !== false;
    const ts = o.fecha || new Date().toISOString();
    const usuario = o.usuarioId !== undefined
      ? o.usuarioId
      : ((window.SGA_Auth && window.SGA_Auth.getCurrentUser && window.SGA_Auth.getCurrentUser() || {}).id || null);

    const existe = query(
      'SELECT 1 AS x FROM stock WHERE producto_id = ? AND sucursal_id = ?',
      [o.productoId, o.sucursalId]
    ).length > 0;
    if (!existe && !crear) return null;

    const loteMio = !batchMode;
    if (loteMio) beginBatch();
    try {
      const id = o.id || nuevoUuid();
      database.run(
        `INSERT INTO stock_movimientos
           (id, producto_id, sucursal_id, delta, tipo, ref_tipo, ref_id, motivo, usuario_id, fecha,
            sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [id, o.productoId, o.sucursalId, delta, o.tipo, o.refTipo || null, o.refId || null,
         o.motivo || null, usuario, ts, ts]
      );
      if (existe) {
        database.run(
          `UPDATE stock SET cantidad = cantidad + ?, fecha_modificacion = ?, sync_status = 'pending', updated_at = ?
           WHERE producto_id = ? AND sucursal_id = ?`,
          [delta, ts, ts, o.productoId, o.sucursalId]
        );
      } else {
        database.run(
          `INSERT INTO stock (producto_id, sucursal_id, cantidad, fecha_modificacion, sync_status, updated_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`,
          [o.productoId, o.sucursalId, delta, ts, ts]
        );
      }
      registrarHistorialStock(o.productoId, o.sucursalId);
      if (loteMio) commitBatch();
      return id;
    } catch (e) {
      if (loteMio) rollbackBatch();
      throw e;
    }
  }

  /**
   * "Poner el stock en N" (editor de producto, importacion): se registra como UN movimiento
   * por la diferencia contra lo que hay ahora. Si el producto no tenia fila y N es 0, igual
   * se crea la fila en 0 (sin movimiento), como hacia el codigo anterior.
   */
  function setStockAbsoluto(o) {
    o = o || {};
    const nueva = Number(o.cantidad);
    if (!o.productoId || !o.sucursalId) throw new Error('setStockAbsoluto: falta el producto o la sucursal');
    if (!Number.isFinite(nueva)) throw new Error('setStockAbsoluto: cantidad invalida (' + o.cantidad + ')');
    const fila = query(
      'SELECT cantidad FROM stock WHERE producto_id = ? AND sucursal_id = ?',
      [o.productoId, o.sucursalId]
    )[0];
    const actual = fila ? (Number(fila.cantidad) || 0) : 0;
    const delta = nueva - actual;
    if (Math.abs(delta) < 1e-9) {
      if (!fila) {
        const ts = new Date().toISOString();
        database.run(
          `INSERT INTO stock (producto_id, sucursal_id, cantidad, fecha_modificacion, sync_status, updated_at)
           VALUES (?, ?, 0, ?, 'pending', ?)`,
          [o.productoId, o.sucursalId, ts, ts]
        );
        if (!batchMode) saveDatabase();
      }
      return null;
    }
    return moverStock({
      productoId: o.productoId, sucursalId: o.sucursalId, delta,
      tipo: o.tipo || 'ajuste_conteo', refTipo: o.refTipo, refId: o.refId,
      motivo: o.motivo, usuarioId: o.usuarioId, fecha: o.fecha,
    });
  }

  /**
   * SOLO para el arranque de un dispositivo NUEVO (initialSyncFromFirestore, base local
   * vacia): escribe `stock.cantidad` directo, SIN movimiento, como valor provisorio hasta
   * que lleguen los movimientos de verdad (stock_movimientos, que baja de fondo por ser
   * historico — ver ESSENTIAL_COLLECTIONS en sync.js). Es la UNICA escritura de `stock` que
   * no pasa por moverStock/setStockAbsoluto: un dispositivo recien instalado no tiene
   * movimientos locales con los que este numero pueda chocar. `verificarIntegridadStock()`
   * puede marcar estas filas como inconsistentes mientras tanto — es transitorio y
   * esperado, se resuelve solo apenas llega el primer movimiento real de ese producto
   * (aplicarMovimientoStock recalcula la cache desde CERO sumando TODOS los movimientos,
   * pisando este valor provisorio).
   *
   * NUNCA usar esto para un dispositivo que ya esta en uso: crearia una fila 'synced' sin
   * respaldo en el registro, y volveria a aparecer como inconsistencia para siempre.
   */
  function bootstrapStockAbsoluto(productoId, sucursalId, cantidad, extra) {
    extra = extra || {};
    database.run(
      `INSERT OR REPLACE INTO stock
         (producto_id, sucursal_id, cantidad, fecha_modificacion, sync_status, updated_at)
       VALUES (?, ?, ?, ?, 'synced', ?)`,
      [productoId, sucursalId, Number(cantidad) || 0, extra.fechaModificacion || null, extra.updatedAt || null]
    );
    if (!batchMode) saveDatabase();
  }

  /**
   * Movimiento que LLEGA de la otra compu por sincronizacion (sync.js applyStockMovimiento).
   * Append-only real: si el id ya existe LOCALMENTE (mismo movimiento bajado antes, o —
   * caso `saldo_inicial:<producto>:<sucursal>` — el mismo movimiento creado independientemente
   * en las dos puntas) se IGNORA, nunca se pisa. Después, se recalcula la cache completa
   * desde CERO sumando TODOS los movimientos que haya localmente para ese (producto,
   * sucursal) — no un incremento sobre el valor anterior — así da lo mismo en que orden
   * lleguen los movimientos de las dos compus: el resultado final es siempre la misma suma.
   */
  function aplicarMovimientoStock(mov) {
    const loteMio = !batchMode;
    if (loteMio) beginBatch();
    try {
      database.run(
        `INSERT OR IGNORE INTO stock_movimientos
           (id, producto_id, sucursal_id, delta, tipo, ref_tipo, ref_id, motivo, usuario_id, fecha,
            sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?)`,
        [mov.id, mov.producto_id, mov.sucursal_id, mov.delta, mov.tipo,
         mov.ref_tipo || null, mov.ref_id || null, mov.motivo || null, mov.usuario_id || null,
         mov.fecha, mov.updated_at || new Date().toISOString()]
      );
      const suma = query(
        `SELECT COALESCE(SUM(delta), 0) AS s FROM stock_movimientos WHERE producto_id = ? AND sucursal_id = ?`,
        [mov.producto_id, mov.sucursal_id]
      )[0].s;
      const ts = new Date().toISOString();
      database.run(
        `INSERT OR REPLACE INTO stock (producto_id, sucursal_id, cantidad, fecha_modificacion, sync_status, updated_at)
         VALUES (?, ?, ?, ?, 'synced', ?)`,
        [mov.producto_id, mov.sucursal_id, suma, ts, ts]
      );
      registrarHistorialStock(mov.producto_id, mov.sucursal_id);
      if (loteMio) commitBatch();
    } catch (e) {
      if (loteMio) rollbackBatch();
      throw e;
    }
  }

  /**
   * Filas donde la cache stock.cantidad NO coincide con la suma de sus movimientos.
   * Vacio = todo cuadra. Cada elemento: { producto_id, sucursal_id, cache, movimientos }.
   */
  function verificarIntegridadStock() {
    return query(`
      SELECT s.producto_id AS producto_id, s.sucursal_id AS sucursal_id,
             s.cantidad AS cache, COALESCE(m.suma, 0) AS movimientos
      FROM stock s
      LEFT JOIN (SELECT producto_id, sucursal_id, SUM(delta) AS suma
                 FROM stock_movimientos GROUP BY producto_id, sucursal_id) m
        ON m.producto_id = s.producto_id AND m.sucursal_id = s.sucursal_id
      WHERE ABS(COALESCE(s.cantidad, 0) - COALESCE(m.suma, 0)) > 0.0001
      UNION ALL
      SELECT m.producto_id, m.sucursal_id, 0, m.suma
      FROM (SELECT producto_id, sucursal_id, SUM(delta) AS suma
            FROM stock_movimientos GROUP BY producto_id, sucursal_id) m
      LEFT JOIN stock s ON s.producto_id = m.producto_id AND s.sucursal_id = m.sucursal_id
      WHERE s.producto_id IS NULL AND ABS(m.suma) > 0.0001
    `);
  }

  /**
   * Una sola vez: si ya hay stock cargado y NO hay ningun movimiento, cada fila con cantidad
   * distinta de 0 recibe un 'saldo_inicial' (el punto de partida del registro). Solo corre con
   * el registro vacio: si corriera siempre, taparia cualquier escritura que se saltee moverStock.
   * @returns {number} cantidad de saldos iniciales creados
   */
  function backfillSaldoInicial() {
    const st = database.prepare('SELECT COUNT(*) AS n FROM stock_movimientos');
    st.step();
    const n = st.getAsObject().n;
    st.free();
    if (n > 0) return 0;
    // El id determinístico ('saldo_inicial:<producto>:<sucursal>', no un uuid) es a propósito:
    // es el ancla del ledger de ESTE dispositivo. Si esta compu es la autoritativa (ver
    // SGA_Sync.prepararAdopcionLedger), su saldo_inicial es el que las demás van a adoptar.
    database.run(
      `INSERT INTO stock_movimientos
         (id, producto_id, sucursal_id, delta, tipo, ref_tipo, ref_id, motivo, usuario_id, fecha,
          sync_status, updated_at)
       SELECT 'saldo_inicial:' || producto_id || ':' || sucursal_id, producto_id, sucursal_id, cantidad,
              'saldo_inicial', NULL, NULL, 'Saldo al empezar a registrar movimientos', NULL, ?,
              'pending', ?
       FROM stock WHERE ABS(COALESCE(cantidad, 0)) > 0.0001`,
      [new Date().toISOString(), new Date().toISOString()]
    );
    const c = database.prepare('SELECT COUNT(*) AS n FROM stock_movimientos');
    c.step();
    const creados = c.getAsObject().n;
    c.free();
    if (creados > 0 && !batchMode) saveDatabase();
    return creados;
  }

  /**
   * CORTE del ledger de stock, una sola vez, en el dispositivo NO autoritativo (ver
   * SGA_Sync.prepararAdopcionLedger, que llama a esto desde Admin-POS): borra los
   * 'saldo_inicial' que ESTE dispositivo generó solo (backfillSaldoInicial, con su propio
   * stock.cantidad de ese momento, que puede no coincidir con el de la otra compu) para que,
   * al sincronizar, se puedan adoptar los 'saldo_inicial' de la compu autoritativa en su lugar
   * (mismo id determinístico → si el local ya existe, INSERT OR IGNORE nunca lo reemplaza).
   *
   * Deja el stock de los productos afectados en un estado TRANSITORIO (cache sin su ancla,
   * hasta que el próximo sync traiga la versión autoritativa) — a propósito: es preferible a
   * que la pisada quede escondida. verificarIntegridadStock() los va a marcar mientras tanto.
   * @returns {number} saldos iniciales borrados
   */
  function abandonarSaldoInicialLocal() {
    // Filtra por el ID determinístico, NO por tipo='saldo_inicial': ese mismo texto también lo
    // usa seed.js para el stock de demostración (con un id al azar, sin ningún riesgo) — filtrar
    // por tipo borraría esos movimientos también, sin ninguna razón (mismo bug que ya se corrigió
    // en adminPushWhereExtra, sync.js).
    const afectados = query(`SELECT DISTINCT producto_id, sucursal_id FROM stock_movimientos WHERE id LIKE 'saldo_inicial:%'`);
    if (!afectados.length) return 0;
    beginBatch();
    try {
      database.run(`DELETE FROM stock_movimientos WHERE id LIKE 'saldo_inicial:%'`);
      const ts = new Date().toISOString();
      for (const { producto_id, sucursal_id } of afectados) {
        const suma = query(
          `SELECT COALESCE(SUM(delta), 0) AS s FROM stock_movimientos WHERE producto_id = ? AND sucursal_id = ?`,
          [producto_id, sucursal_id]
        )[0].s;
        database.run(
          `UPDATE stock SET cantidad = ?, fecha_modificacion = ?, sync_status = 'synced', updated_at = ?
           WHERE producto_id = ? AND sucursal_id = ?`,
          [suma, ts, ts, producto_id, sucursal_id]
        );
      }
      commitBatch();
      return afectados.length;
    } catch (e) {
      rollbackBatch();
      throw e;
    }
  }

  /** Historial de movimientos de un producto (mas nuevo primero). */
  function getMovimientosStock(productoId, sucursalId, limite) {
    const params = [productoId];
    let where = 'producto_id = ?';
    if (sucursalId) { where += ' AND sucursal_id = ?'; params.push(sucursalId); }
    params.push(limite || 200);
    return query(
      `SELECT * FROM stock_movimientos WHERE ${where} ORDER BY fecha DESC, rowid DESC LIMIT ?`, params
    );
  }

  // ── precios_historial: contexto de origen, alta y apply de sync ──────────────────
  //
  // conOrigenCambio({ origen, refTipo, refId, detalle }, fn): ejecuta fn() con ese contexto,
  // de modo que cualquier cambio de costo/precio que haga (el trigger de productos lo ve)
  // quede registrado con ESE origen (y no 'otro'). Acepta fn sincrona o que devuelva una
  // promesa (el contexto se restaura al terminar). Se anidan bien: restaura el anterior.
  //   origen: 'editor' | 'compra' | 'compra_edicion' | 'markup_fijo' | 'familia' |
  //           'informe_precios' | 'historial_compras' | 'productos_rapido' | 'importacion' ...
  function setHistCtx(c) {
    try {
      database.run(
        `UPDATE _hist_ctx SET origen = ?, ref_tipo = ?, ref_id = ?, detalle = ?, usuario_id = ? WHERE id = 1`,
        [c.origen || null, c.refTipo || null, c.refId || null, c.detalle || null,
         window.SGA_Auth?.getCurrentUser?.()?.id || null]
      );
    } catch (e) { /* sin tabla de contexto: se registra igual, como 'otro' */ }
  }

  function conOrigenCambio(ctx, fn) {
    let prev = null;
    try { prev = query(`SELECT origen, ref_tipo, ref_id, detalle FROM _hist_ctx WHERE id = 1`)[0] || null; }
    catch (e) { /* sin tabla */ }
    setHistCtx(ctx || {});
    const restaurar = () => setHistCtx(prev
      ? { origen: prev.origen, refTipo: prev.ref_tipo, refId: prev.ref_id, detalle: prev.detalle }
      : {});
    let r;
    try { r = fn(); }
    catch (e) { restaurar(); throw e; }
    if (r && typeof r.then === 'function') return r.finally(restaurar);
    restaurar();
    return r;
  }

  // Alta de un producto: deja una primera fila (anteriores en NULL) para que la pestana
  // "Historial de precios" muestre con que costo/precio nacio. El trigger no la crea porque
  // solo mira UPDATEs.
  function registrarAltaPrecio(productoId, origen, refTipo, refId) {
    const p = query(`SELECT costo, costo_paquete, precio_venta FROM productos WHERE id = ?`, [productoId])[0];
    if (!p) return;
    const ts = new Date().toISOString();
    run(
      `INSERT INTO precios_historial
         (id, producto_id, fecha, costo_anterior, costo_nuevo, costo_paquete_anterior, costo_paquete_nuevo,
          precio_anterior, precio_nuevo, origen, ref_tipo, ref_id, usuario_id, sync_status, updated_at)
       VALUES (?, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, 'pending', ?)`,
      [window.SGA_Utils.generateUUID(), productoId, ts, p.costo, p.costo_paquete, p.precio_venta,
       origen || 'alta', refTipo || null, refId || null,
       window.SGA_Auth?.getCurrentUser?.()?.id || null, ts]
    );
  }

  // Receptor de sync: siempre INSERT OR IGNORE (un registro con ese id que ya esta NUNCA se
  // pisa), y NO toca productos -- el costo/precio ya viaja por la sync propia de productos.
  function aplicarPrecioHistorial(h) {
    database.run(
      `INSERT OR IGNORE INTO precios_historial
         (id, producto_id, fecha, costo_anterior, costo_nuevo, costo_paquete_anterior, costo_paquete_nuevo,
          precio_anterior, precio_nuevo, origen, ref_tipo, ref_id, detalle, usuario_id, sync_status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?)`,
      [h.id, h.producto_id, h.fecha,
       h.costo_anterior ?? null, h.costo_nuevo ?? null,
       h.costo_paquete_anterior ?? null, h.costo_paquete_nuevo ?? null,
       h.precio_anterior ?? null, h.precio_nuevo ?? null,
       h.origen || 'otro', h.ref_tipo || null, h.ref_id || null, h.detalle || null,
       h.usuario_id || null, h.updated_at || h.fecha]
    );
    if (!batchMode) saveDatabase();
  }

  // ── accesos_usuarios: registrar un inicio/cierre de sesión y apply de sync ─────
  // Id del navegador: se genera una vez y queda en localStorage (no en sessionStorage: tiene
  // que sobrevivir al cierre de la pestaña para reconocer "la misma compu" al otro día).
  function getDispositivoId() {
    try {
      let id = localStorage.getItem('sga_device_id');
      if (!id) { id = window.SGA_Utils.generateUUID(); localStorage.setItem('sga_device_id', id); }
      return id;
    } catch (e) { return null; }
  }

  // Nunca tira: un fallo del registro no puede impedir entrar ni salir del sistema.
  // El llamador (auth.js) hace `await flush()` después, porque login/logout navegan enseguida.
  function registrarAcceso(evento, usuarioId, motivo) {
    try {
      const ts = new Date().toISOString();
      run(
        `INSERT INTO accesos_usuarios
           (id, usuario_id, evento, fecha, superficie, dispositivo_id, motivo, sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [window.SGA_Utils.generateUUID(), usuarioId || null, evento, ts,
         window.ADMIN_MODE ? 'admin-pos' : 'pos', getDispositivoId(), motivo || null, ts]
      );
    } catch (e) { console.warn('registrarAcceso:', e.message); }
  }

  // Receptor de sync: siempre INSERT OR IGNORE (un evento ya recibido NUNCA se pisa).
  function aplicarAcceso(a) {
    database.run(
      `INSERT OR IGNORE INTO accesos_usuarios
         (id, usuario_id, evento, fecha, superficie, dispositivo_id, motivo, sync_status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'synced', ?)`,
      [a.id, a.usuario_id || null, a.evento || 'login', a.fecha, a.superficie || null,
       a.dispositivo_id || null, a.motivo || null, a.updated_at || a.fecha]
    );
    if (!batchMode) saveDatabase();
  }

  function beginBatch() {
    batchMode = true;
    database.run('BEGIN TRANSACTION');
  }

  function commitBatch() {
    database.run('COMMIT');
    batchMode = false;
    saveDatabase();
  }

  function rollbackBatch() {
    database.run('ROLLBACK');
    batchMode = false;
  }

  async function exportarBackup() {
    if (!database) throw new Error('Base de datos no inicializada');
    const data = exportarBytes();
    const blob = new Blob([data], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const fecha = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `kalulu-backup-${fecha}.sqlite`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function importarBackup(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const bytes = new Uint8Array(e.target.result);
          database = new SQL.Database(bytes);
          registrarFunciones();
          await saveDatabase();
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = reject;
      reader.readAsArrayBuffer(file);
    });
  }

  /**
   * ¿La pausa de reposición de este producto sigue vigente hoy?
   *
   * Se evalúa acá, en el momento de preguntar, y no hay ningún proceso que
   * limpie la bandera cuando vence la fecha. Así el producto se reanuda solo el
   * día que corresponde aunque la máquina haya estado apagada toda esa semana,
   * y queda registro de hasta cuándo había estado pausado.
   *
   * @param {object} prod fila de productos (o cualquier objeto con esas columnas)
   */
  function pausaVigente(prod) {
    if (!prod || !prod.pausa_reposicion) return false;
    const hasta = prod.pausa_reposicion_hasta;
    if (!hasta) return true;   // sin fecha: hasta que alguien la saque
    // Ambas en YYYY-MM-DD, así que alcanza con comparar como texto.
    return hasta >= new Date().toISOString().slice(0, 10);
  }

  // Export functions
  window.SGA_DB = {
    initialize,
    query,
    run,
    beginBatch,
    commitBatch,
    rollbackBatch,
    getLastError,
    registrarEliminacion,
    errorDeGuardado: () => errorGuardado,
    aplicarEliminacion,
    fueEliminado,
    pausaVigente,
    isInitialized: () => db.isInitialized,
    usingOPFS: () => db.usingOPFS,
    useFeature: () => db.useFeature,
    registrarHistorialStock,
    moverStock,
    setStockAbsoluto,
    bootstrapStockAbsoluto,
    aplicarMovimientoStock,
    conOrigenCambio,
    registrarAltaPrecio,
    aplicarPrecioHistorial,
    registrarAcceso,
    aplicarAcceso,
    verificarIntegridadStock,
    backfillSaldoInicial,
    abandonarSaldoInicialLocal,
    getMovimientosStock,
    exportarBackup,
    importarBackup,
    flush,
    baseNacidaVacia: () => !!(leerMarcas() & NACIDA_VACIA),
    historialPendiente: () => !!(leerMarcas() & HISTORIAL_PENDIENTE),
    marcarHistorialPendiente,
  };
})();

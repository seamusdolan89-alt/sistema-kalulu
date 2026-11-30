// Import estatico por el mismo motivo que en compras_v2/editor-producto: el
// POS usa SGA_Clientes.getTopeDisponible() para el limite de fiado, y depender
// del preload de app.js dejaba ese control mudo en una pestaña vieja.
import './clientes.js';
import Buscador from './buscador_productos.js';
// Motor de impresion del ticket (documento aislado + ancho de rollo configurable). Antes el boton
// "Imprimir ticket" hacia window.print() de la pantalla ENTERA, con los botones y todo.
import Impresion from './impresion.js';

/**
 * pos.js — Point of Sale (POS) Module - DATA LAYER ONLY
 * 
 * Provides data layer functions for:
 * - Cash register session management
 * - Sales registration with transactional integrity
 * - Payment method handling
 * - Client account (cuenta corriente) integration
 * - Paused orders management
 * - Returns and void sales handling
 */

export const POS = (() => {

  // Listeners a nivel document: se guardan para poder removerlos en destroy().
  // El router importa el modulo con ?v=Date.now(), o sea que cada navegacion
  // crea un closure nuevo; sin removerlos, los de las instancias viejas seguian
  // escuchando y una sola tecla disparaba la accion varias veces.
  let _docKeydown = null;
  let _docInput   = null;
  // Momento del ultimo confirmar aceptado. Va en window y no en el closure a
  // proposito: si llegara a sobrevivir una instancia vieja del modulo, cada una
  // tendria su propio contador y no se frenarian entre si. En window el freno es
  // uno solo para toda la pagina, que es lo que hace falta como red de seguridad
  // por si el destroy() fallara.
  const ultimoConfirm    = () => window.__sga_ultimo_confirm_venta || 0;
  const marcarConfirm    = t => { window.__sga_ultimo_confirm_venta = t; };
  'use strict';

  /**
   * Open a new caja session
   * 
   * @param {string} sucursalId - Sucursal ID
   * @param {string} usuarioId - User (cajero) ID
   * @param {number} saldoInicial - Initial cash balance
   * @returns {Object} { success: boolean, sesionId?: string }
   */
  function abrirCaja(sucursalId, usuarioId, saldoInicial) {
    try {
      // Check if there's already an open session
      const activeSql = `SELECT id FROM sesiones_caja WHERE sucursal_id = ? AND estado = 'abierta'`;
      const active = window.SGA_DB.query(activeSql, [sucursalId]);
      if (active.length) {
        return { success: false, error: 'Ya existe una sesión de caja abierta' };
      }

      const sesionId = window.SGA_Utils.generateUUID();
      const now = window.SGA_Utils.formatISODate(new Date());

      const insertSql = `
        INSERT INTO sesiones_caja (
          id, sucursal_id, usuario_apertura_id, fecha_apertura,
          saldo_inicial, estado, sync_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `;

      window.SGA_DB.run(insertSql, [
        sesionId,
        sucursalId,
        usuarioId,
        now,
        parseFloat(saldoInicial),
        'abierta',
        'pending',
        now
      ]);

      console.log('✅ Caja abierta:', sesionId);
      return { success: true, sesionId };
    } catch (error) {
      console.error('❌ Error opening caja:', error);
      return { success: false, error: error.message };
    }
  }

  // Reparte `total` entre los medios de `base` en proporcion a lo que aporto cada uno. El ultimo
  // absorbe el redondeo para que la suma de exacto.
  function distribuirProporcional(base, total) {
    const r2 = x => Math.round(x * 100) / 100;
    const medios = Object.keys(base).filter(m => base[m] > 0.001);
    const suma = medios.reduce((a, m) => a + base[m], 0);
    const out = {};
    if (total <= 0.001 || suma <= 0.001) return out;
    let asignado = 0;
    medios.forEach((m, i) => {
      const monto = i === medios.length - 1
        ? Math.max(0, r2(total - asignado))
        : r2(total * base[m] / suma);
      asignado += monto;
      if (monto > 0.001) out[m] = monto;
    });
    return out;
  }

  // Lo que el cliente entrego en una venta tiene tres destinos, y cada uno se registra distinto:
  //   1. la VENTA misma (venta_pagos), hasta `ventaNeta`;
  //   2. la DEUDA vieja que salda en el mismo ticket (ingresos_caja tipo 'cobro_cliente'), hasta
  //      `deudaACobrar`;
  //   3. lo que sobra y el cliente deja a favor (ingresos_caja tipo 'vuelto_a_favor').
  // Si un cliente debia $1.000 y paga una compra de $9.000 con $10.000, esta saldando $1.000 de
  // deuda Y pagando $9.000 de compra: es lo que tiene que decir la caja. `recibido` es
  // { medio: monto } de lo que QUEDA en el negocio por cada medio (sin el vuelto devuelto en mano).
  // Se llena en el orden venta -> deuda -> a favor; si hay varios medios, cada destino se reparte
  // en proporcion a lo que aporto cada medio.
  function repartirCobro({ recibido, ventaNeta, deudaACobrar }) {
    const total = Object.values(recibido).reduce((a, b) => a + b, 0);
    const ventaPagada = Math.min(total, ventaNeta);
    const deudaPagada = Math.min(Math.max(0, total - ventaPagada), deudaACobrar);
    const sobranteTotal = Math.max(0, total - ventaPagada - deudaPagada);
    return {
      venta: distribuirProporcional(recibido, ventaPagada),
      deuda: distribuirProporcional(recibido, deudaPagada),
      sobrante: distribuirProporcional(recibido, sobranteTotal),
      ventaPagada, deudaPagada, sobranteTotal,
      ventaFiada: Math.max(0, ventaNeta - ventaPagada),
    };
  }

  /**
   * Register or update a sale with items, payments, and stock deduction
   * 
   * @param {Object} ventaData - Sale data {
   *   ventaId?, sesionCajaId, sucursalId, clienteId?, usuarioId,
   *   items: [{productoId, cantidad, precioUnitario, descuentoItem, costoUnitario}, ...],
   *   pagos: [{medio, monto, referencia?}, ...],
   *   descuentoGlobal: 0,
   *   aplicarSaldoFavor: boolean
   * }
   * @returns {Object} { success: boolean, ventaId?: string, ticketData?: {} }
   */
  // Ingresos de caja que nacieron de una venta: el efectivo que el cliente dejo de mas
  // (vuelto dejado a favor, o vuelto con el que cancelo deuda). Se borran con marca para que
  // el borrado viaje. Solo de cajas ABIERTAS: en una caja ya cerrada el efectivo se conto con
  // ese ingreso adentro y reescribirla le inventaria una diferencia a un cierre que estaba bien.
  function borrarIngresosDeVenta(ventaId) {
    const filas = window.SGA_DB.query(
      `SELECT i.id, s.estado AS sesion_estado
       FROM ingresos_caja i LEFT JOIN sesiones_caja s ON s.id = i.sesion_caja_id
       WHERE i.venta_id = ?`, [ventaId]
    );
    let borrados = 0;
    for (const f of filas) {
      if (f.sesion_estado !== 'abierta') continue;
      window.SGA_DB.run(`DELETE FROM ingresos_caja WHERE id = ?`, [f.id]);
      window.SGA_DB.registrarEliminacion('ingresos_caja', f.id);
      borrados++;
    }
    return borrados;
  }

  function registrarVenta(ventaData) {
    try {
      const {
        ventaId: existingVentaId, // optional for updates
        sesionCajaId,
        sucursalId,
        clienteId,
        usuarioId,
        items,
        pagos,
        descuentoGlobal = 0,
        // Parte de descuentoGlobal (el caller ya lo suma ahí para que el total
        // cobrado sea correcto) — se repite acá aparte solo para que quede en
        // su propia columna, y así Informes pueda desglosar cuánto fue
        // específicamente redondeo de vuelto vs. otros descuentos.
        descuentoRedondeo = 0,
      } = ventaData;

      const now = window.SGA_Utils.formatISODate(new Date());
      const ventaId = existingVentaId || window.SGA_Utils.generateUUID();

      // Calculate totals
      let subtotal = 0;
      let descuentoTotal = descuentoGlobal;

      for (const item of items) {
        const itemSubtotal = item.cantidad * item.precioUnitario;
        subtotal += itemSubtotal;
        descuentoTotal += (item.descuentoItem || 0);
      }

      const total = subtotal - descuentoTotal;

      // INSERT or UPDATE venta
      const ventaSql = existingVentaId ? `
        UPDATE ventas SET
          sucursal_id = ?, sesion_caja_id = ?, cliente_id = ?, usuario_id = ?,
          fecha = ?, subtotal = ?, descuento = ?, descuento_redondeo = ?, total = ?, estado = ?, sync_status = ?, updated_at = ?
        WHERE id = ?
      ` : `
        INSERT INTO ventas (
          id, sucursal_id, sesion_caja_id, cliente_id, usuario_id,
          fecha, subtotal, descuento, descuento_redondeo, total, estado, sync_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      window.SGA_DB.run(ventaSql, existingVentaId ? [
        sucursalId,
        sesionCajaId,
        clienteId || null,
        usuarioId,
        now,
        subtotal,
        descuentoTotal,
        descuentoRedondeo,
        total,
        'completada', // set to completada on confirm
        'pending',
        now,
        ventaId
      ] : [
        ventaId,
        sucursalId,
        sesionCajaId,
        clienteId || null,
        usuarioId,
        now,
        subtotal,
        descuentoTotal,
        descuentoRedondeo,
        total,
        'completada',
        'pending',
        now
      ]);

      // If updating, restore stock from old items first, then delete and re-apply
      if (existingVentaId) {
        const oldItems = window.SGA_DB.query(
          'SELECT producto_id, cantidad FROM venta_items WHERE venta_id = ?',
          [ventaId]
        );
        for (const old of oldItems) {
          window.SGA_DB.moverStock({
            productoId: old.producto_id, sucursalId, delta: old.cantidad,
            tipo: 'edicion_venta', refTipo: 'ventas', refId: ventaId, fecha: now,
            crearSiNoExiste: false,
          });
        }
        window.SGA_DB.run('DELETE FROM venta_items WHERE venta_id = ?', [ventaId]);
        window.SGA_DB.run('DELETE FROM venta_pagos WHERE venta_id = ?', [ventaId]);
        // Al confirmar la edicion se vuelven a crear los movimientos de la venta (deuda, saldo a
        // favor, ingreso por vuelto): si no se sacan los de antes, quedan duplicados.
        borrarIngresosDeVenta(ventaId);
        for (const cc of window.SGA_DB.query(`SELECT id FROM cuenta_corriente WHERE venta_id = ?`, [ventaId])) {
          window.SGA_DB.run(`DELETE FROM cuenta_corriente WHERE id = ?`, [cc.id]);
          window.SGA_DB.registrarEliminacion('cuenta_corriente', cc.id);
        }
      }

      // INSERT venta_items
      for (const item of items) {
        const itemId = window.SGA_Utils.generateUUID();
        const itemSubtotal = item.cantidad * item.precioUnitario - (item.descuentoItem || 0);
        
        const itemSql = `
          INSERT INTO venta_items (
            id, venta_id, producto_id, cantidad, precio_unitario,
            costo_unitario, descuento_item, subtotal, comision_pct
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        window.SGA_DB.run(itemSql, [
          itemId,
          ventaId,
          item.productoId,
          item.cantidad,
          item.precioUnitario,
          item.costoUnitario,
          item.descuentoItem || 0,
          itemSubtotal,
          item.comisionPct || 0
        ]);

        // Descuenta el stock de esta sucursal (punto unico de escritura de stock)
        window.SGA_DB.moverStock({
          productoId: item.productoId, sucursalId, delta: -item.cantidad,
          tipo: 'venta', refTipo: 'ventas', refId: ventaId, fecha: now,
          crearSiNoExiste: false, // como antes: sin fila de stock no se toca nada
        });
      }

      // INSERT venta_pagos and update payment method totals
      let efectivoTotal = 0;
      let mercadopagoTotal = 0;
      let tarjetaTotal = 0;
      let transferenciaTotal = 0;
      let cuentacorrienteTotal = 0;

      for (const pago of pagos) {
        const pagoId = window.SGA_Utils.generateUUID();
        
        const pagoSql = `
          INSERT INTO venta_pagos (id, venta_id, medio, monto, referencia)
          VALUES (?, ?, ?, ?, ?)
        `;

        window.SGA_DB.run(pagoSql, [
          pagoId,
          ventaId,
          pago.medio,
          pago.monto,
          pago.referencia || null
        ]);

        // Track totals by payment method
        // saldo_favor is informational only — never counted in physical cash totals
        switch (pago.medio) {
          case 'efectivo': efectivoTotal += pago.monto; break;
          case 'mercadopago': mercadopagoTotal += pago.monto; break;
          case 'tarjeta': tarjetaTotal += pago.monto; break;
          case 'transferencia': transferenciaTotal += pago.monto; break;
          case 'cuenta_corriente': cuentacorrienteTotal += pago.monto; break;
          case 'saldo_favor': /* not counted in caja totals */ break;
        }

        // If cuenta_corriente payment, register credit movement
        if (pago.medio === 'cuenta_corriente' && clienteId) {
          const ccId = window.SGA_Utils.generateUUID();
          const ccSql = `
            INSERT INTO cuenta_corriente (
              id, cliente_id, sucursal_id, tipo, monto, venta_id,
              descripcion, fecha, usuario_id, sync_status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `;

          window.SGA_DB.run(ccSql, [
            ccId,
            clienteId,
            sucursalId,
            'venta_fiada',
            pago.monto, // positive = owes
            ventaId,
            `Deuda por venta #${ventaId.slice(-6)}`,
            now,
            usuarioId,
            'pending',
            now
          ]);
        }
      }

      // Update sesion totals
      const updateSesionSql = `
        UPDATE sesiones_caja SET
          total_efectivo = total_efectivo + ?,
          total_mercadopago = total_mercadopago + ?,
          total_tarjeta = total_tarjeta + ?,
          total_transferencia = total_transferencia + ?,
          total_cuenta_corriente = total_cuenta_corriente + ?,
          sync_status = ?, updated_at = ?
        WHERE id = ?
      `;

      window.SGA_DB.run(updateSesionSql, [
        efectivoTotal,
        mercadopagoTotal,
        tarjetaTotal,
        transferenciaTotal,
        cuentacorrienteTotal,
        'pending',
        now,
        sesionCajaId
      ]);

      // Build ticket data
      const ticketData = {
        ventaId,
        fecha: now,
        cliente: clienteId ? getClienteInfo(clienteId) : null,
        items,
        subtotal,
        descuentoTotal,
        total,
        pagos,
        sucursal: getSucursalInfo(sucursalId),
        usuario: getUsuarioInfo(usuarioId)
      };

      console.log('✅ Venta registrada:', ventaId);
      return { success: true, ventaId, ticketData };
    } catch (error) {
      console.error('❌ Error registering venta:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Total real de ventas completadas de una sesión, tomado directamente de
   * ventas.total (no depende de qué medios de pago se hayan usado, por lo
   * que soporta cualquier medio configurado en medios_cobro sin listarlos).
   */
  function getTotalVentasSesion(sesionId) {
    try {
      const rows = window.SGA_DB.query(
        `SELECT COALESCE(SUM(total), 0) AS t FROM ventas WHERE sesion_caja_id = ? AND estado = 'completada'`,
        [sesionId]
      );
      return parseFloat((rows[0] || {}).t) || 0;
    } catch (e) {
      console.warn('getTotalVentasSesion:', e);
      return 0;
    }
  }

  /**
   * Calculate change for cash payment
   *
   * @param {number} total - Sale total
   * @param {number} pagoCash - Cash payment amount
   * @returns {Object} { vuelto: number, alcanza: boolean }
   */
  function calcularVuelto(total, pagoCash) {
    const vuelto = pagoCash - total;
    return {
      vuelto: Math.max(0, vuelto),
      alcanza: pagoCash >= total
    };
  }

  /**
   * Apply active promotions to cart items
   * 
   * @param {Array} items - Cart items
   * @returns {Object} { items: updated items, promociones: applied list }
   */
  function aplicarPromociones(items) {
    try {
      const now = window.SGA_Utils.formatISODate(new Date());
      const promocionesSql = `
        SELECT * FROM promociones
        WHERE activa = 1
        AND (fecha_desde IS NULL OR fecha_desde <= ?)
        AND (fecha_hasta IS NULL OR fecha_hasta >= ?)
      `;

      const promociones = window.SGA_DB.query(promocionesSql, [now, now]);
      const aplicadas = [];
      const updatedItems = structuredClone(items);

      for (const promo of promociones) {
        if (promo.tipo === 'descuento_cantidad') {
          // Lleva N paga M: find qualifying items
          const productosSql = `
            SELECT producto_id FROM promocion_items WHERE promocion_id = ?
          `;
          const productosPromo = window.SGA_DB.query(productosSql, [promo.id]);
          
          for (const pp of productosPromo) {
            const cartItem = updatedItems.find(i => i.productoId === pp.producto_id);
            if (cartItem) {
              const cantidadRequerida = productosPromo[0].cantidad_requerida || 1; // TODO: fix
              const descuentoPorUni = (cartItem.precioUnitario * promo.valor_descuento) / 100;
              cartItem.descuentoPromo = descuentoPorUni * cartItem.cantidad;
              aplicadas.push({ promoId: promo.id, nombre: promo.nombre });
            }
          }
        }
      }

      return { items: updatedItems, promociones: aplicadas };
    } catch (error) {
      console.error('❌ Error applying promotions:', error);
      return { items, promociones: [] };
    }
  }

  /**
   * Get customer current balance
   * 
   * @param {string} clienteId - Cliente ID
   * @returns {number} Balance (positive = owes, negative = we owe)
   */
  function getClienteSaldo(clienteId) {
    try {
      const sql = `
        SELECT COALESCE(SUM(monto), 0) as saldo FROM cuenta_corriente
        WHERE cliente_id = ?
      `;
      const result = window.SGA_DB.query(sql, [clienteId]);
      return result.length > 0 ? result[0].saldo : 0;
    } catch (error) {
      console.error('❌ Error getting cliente saldo:', error);
      return 0;
    }
  }

  /**
   * Close caja session with final balance and bill count
   * 
   * @param {string} sesionId - Session ID
   * @param {number} saldoFinalReal - Actual counted cash
   * @param {Object} detalleBilletes - Bill count {1000: n, 2000: n, ...}
   * @returns {Object} { success: boolean, resumen?: {} }
   */
  function cerrarCaja(sesionId, saldoFinalReal, detalleBilletes) {
    try {
      const now = window.SGA_Utils.formatISODate(new Date());
      
      // Get session data
      const sesionSql = `SELECT * FROM sesiones_caja WHERE id = ?`;
      const sesion = window.SGA_DB.query(sesionSql, [sesionId]);
      if (!sesion.length) {
        return { success: false, error: 'Sesión no encontrada' };
      }

      const s = sesion[0];
      const saldoEsperado = s.saldo_inicial + s.total_efectivo - (s.total_egresos || 0);
      const diferencia = saldoFinalReal - saldoEsperado;

      // Update session with close data
      const updateSql = `
        UPDATE sesiones_caja SET
          usuario_cierre_id = ?, fecha_cierre = ?,
          saldo_final_real = ?, saldo_final_esperado = ?, diferencia = ?,
          detalle_billetes = ?, estado = ?, sync_status = ?, updated_at = ?
        WHERE id = ?
      `;

      window.SGA_DB.run(updateSql, [
        window.SGA_Auth.getCurrentUser().id,
        now,
        saldoFinalReal,
        saldoEsperado,
        diferencia,
        JSON.stringify(detalleBilletes),
        'cerrada',
        'pending',
        now,
        sesionId
      ]);

      const resumen = {
        fechaApertura: s.fecha_apertura,
        fechaCierre: now,
        saldoInicial: s.saldo_inicial,
        totalVentas: getTotalVentasSesion(sesionId),
        totalEgresos: s.total_egresos || 0,
        saldoEsperado,
        saldoReal: saldoFinalReal,
        diferencia,
        detalleBilletes
      };

      console.log('✅ Caja cerrada:', sesionId);
      return { success: true, resumen };
    } catch (error) {
      console.error('❌ Error closing caja:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Register cash withdrawal/expense in caja
   * 
   * @param {string} sesionId - Session ID
   * @param {number} monto - Amount
   * @param {string} descripcion - Description
   * @param {string} usuarioId - User ID
   * @returns {Object} { success: boolean, egresoId?: string }
   */
  function registrarEgreso(sesionId, monto, descripcion, usuarioId) {
    try {
      const egresoId = window.SGA_Utils.generateUUID();
      const now = window.SGA_Utils.formatISODate(new Date());

      const insertSql = `
        INSERT INTO egresos_caja (id, sesion_caja_id, monto, descripcion, fecha, usuario_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `;

      window.SGA_DB.run(insertSql, [egresoId, sesionId, monto, descripcion, now, usuarioId]);

      // Update session total egresos
      const updateSql = `
        UPDATE sesiones_caja SET total_egresos = COALESCE(total_egresos, 0) + ? WHERE id = ?
      `;

      window.SGA_DB.run(updateSql, [monto, sesionId]);

      console.log('✅ Egreso registrado:', egresoId);
      return { success: true, egresoId };
    } catch (error) {
      console.error('❌ Error registering egreso:', error);
      return { success: false, error: error.message };
    }
  }

  // Helper functions
  function getClienteInfo(clienteId) {
    const sql = `SELECT id, nombre, apellido, telefono FROM clientes WHERE id = ?`;
    const result = window.SGA_DB.query(sql, [clienteId]);
    return result.length > 0 ? result[0] : null;
  }

  function getSucursalInfo(sucursalId) {
    const sql = `SELECT id, nombre, direccion FROM sucursales WHERE id = ?`;
    const result = window.SGA_DB.query(sql, [sucursalId]);
    return result.length > 0 ? result[0] : null;
  }

  function getUsuarioInfo(usuarioId) {
    const sql = `SELECT id, nombre, rol FROM usuarios WHERE id = ?`;
    const result = window.SGA_DB.query(sql, [usuarioId]);
    return result.length > 0 ? result[0] : null;
  }

  /**
   * Module initialization
   */
  function init(params = []) {
    console.log('💳 POS module initialized');

    // 'editando' es un estado transitorio: si quedo grabado es porque una
    // edicion se corto por la mitad (se cerro la pestaña, se recargo), y la
    // venta original sigue siendo valida. Se la devuelve a 'completada'.
    //
    // 'anulada' NO entra aca. Es un estado final y deliberado, y estaba
    // incluido en este UPDATE: como corre en cada init del modulo, cada
    // anulacion se deshacia sola apenas el cajero volvia al POS. El stock ya
    // habia sido devuelto y la reversion de cuenta corriente ya estaba hecha,
    // asi que la venta revivia sumando de nuevo a la caja y al informe.
    try {
      window.SGA_DB.run(
        `UPDATE ventas SET estado = 'completada', sync_status = 'pending'
         WHERE estado = 'editando'
           AND id IN (SELECT DISTINCT venta_id FROM venta_items)`
      );
    } catch(e) { console.warn('restore_ventas:', e); }

    // ── STATE ──────────────────────────────────────────────────────
    const state = {
      mode: 'dashboard',       // 'dashboard' | 'sale'
      cart: [],
      clienteId: null,
      clienteNombre: null,
      clienteSaldo: 0,
      sesionActiva: null,
      activeMedios: new Set(['efectivo']),
      pagosAmounts: { efectivo: 0, mercadopago: 0, tarjeta: 0, transferencia: 0, cuenta_corriente: 0 },
      recibeEfectivo: null,
      cobroMultiple: false,
      descuentoGlobal: 0,
      descItemIdx: null,
      descTipo: 'monto',
      descuentoTotal: 0,
      descTipoTotal: 'monto',
      // Descuento por redondeo de vuelto (2/11/2026): alternativa de vuelto
      // "redondo" aceptada por la cajera, sin billetes chicos. Se resetea en
      // cualquier cambio que invalide la sugerencia (recibeEfectivo, carrito,
      // medio de pago) — ver renderVuelto()/renderPaymentInputs().
      descuentoRedondeo: 0,
      redondeoSeleccionado: null, // { monto, descuento, pct, billetes } o null
      redondeoBaseRecibe: undefined, // recibeEfectivo con el que se calculó/aceptó la sugerencia actual
      promoDescuentos: 0,
      promoAplicadas: [],
      promoHints: [],
      promoProductIds: new Set(),
      ccCobrarDeuda: false,
      ccAplicarFavor: false,
      ccRegistrarDeuda: false,
      currentUser: window.SGA_Auth.getCurrentUser(),
      currentSucursal: null,
      editingVentaId: null,
      sesionVista: null, // solo ADMIN_MODE: sesión de caja pasada elegida para revisar (null = la abierta)
    };

    // ── UTILS ──────────────────────────────────────────────────────
    const ge = id => document.getElementById(id);
    const formatCurrency = v => window.SGA_Utils.formatCurrency(v);
    const safeOn = window.SGA_Utils.safeOn;
    const formatTime = iso => new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    const esc = s => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Medios de pago habilitados — se leen de medios_cobro (configurables desde Configuración)
    let MEDIOS = [
      { id: 'efectivo',    nombre: 'Efectivo',     icon: '💵' },
      { id: 'mercadopago', nombre: 'Mercado Pago',  icon: '📱' },
    ];
    try {
      const mediosRows = window.SGA_DB.query(
        `SELECT id, nombre, icono FROM medios_cobro WHERE activo = 1 ORDER BY orden ASC, nombre ASC`
      );
      if (mediosRows.length) MEDIOS = mediosRows.map(m => ({ id: m.id, nombre: m.nombre, icon: m.icono || '' }));
    } catch (e) { console.warn('medios_cobro:', e); }

    const DENOMINACIONES = window.SGA_Utils.DENOMINACIONES;

    // ── SUCURSAL LOAD ───────────────────────────────────────────────
    if (state.currentUser && state.currentUser.sucursal_id) {
      try {
        const sucSql = `SELECT * FROM sucursales WHERE id = ?`;
        const suc = window.SGA_DB.query(sucSql, [state.currentUser.sucursal_id]);
        state.currentSucursal = suc.length > 0 ? suc[0] : null;
      } catch (e) {
        console.error('Error loading sucursal:', e);
        state.currentSucursal = null;
      }
    }

    // Check if we have a valid sucursal
    if (!state.currentSucursal) {
      ge('app') && (ge('app').innerHTML = `
        <div style="padding:40px;text-align:center;color:#f44336">
          <h2>❌ Error de Configuración</h2>
          <p>El usuario no tiene sucursal asignada.</p>
          <button onclick="location.reload()" style="margin-top:16px;padding:10px 20px;background:#667eea;color:white;border:none;border-radius:4px;cursor:pointer">Reintentar</button>
        </div>`);
      return;
    }

    // ── CART UTILS ─────────────────────────────────────────────────
    const saveCart = () => sessionStorage.setItem('pos_cart', JSON.stringify(state.cart));

    const getCartSubtotal = () => state.cart.reduce((s, i) => s + i.cantidad * i.precioUnitario, 0);
    const getCartDescuento = () => state.cart.reduce((s, i) => s + (i.descuentoItem || 0), 0) + state.descuentoGlobal + state.descuentoTotal + (state.promoDescuentos || 0) + (state.descuentoRedondeo || 0);
    const getCartTotal = () => Math.max(0, getCartSubtotal() - getCartDescuento());
    const getTotalAsignado = () => {
      if (state.cobroMultiple) {
        // Sumar sobre TODOS los medios configurados (MEDIOS es dinámico, viene de
        // medios_cobro), no una lista fija — un medio custom como "Link de Pago"
        // quedaba afuera y el botón de confirmar nunca se habilitaba pese a que
        // la suma cubría el total.
        return MEDIOS.reduce((s, m) => s + (state.pagosAmounts[m.id] || 0), 0);
      }
      return [...state.activeMedios].reduce((s, m) => s + (state.pagosAmounts[m] || 0), 0);
    };

    const getEffectiveTotal = () => {
      const base = getCartTotal();
      if (state.ccCobrarDeuda && state.clienteSaldo > 0) {
        return base + state.clienteSaldo; // add outstanding debt to charge
      }
      if (state.ccAplicarFavor && state.clienteSaldo < 0) {
        return Math.max(0, base + state.clienteSaldo); // clienteSaldo is negative
      }
      return base;
    };

    let lastSearchResults = [];
    let searchHlIdx = -1;
    let lastClientResults = [];
    let clientHlIdx = -1;

    // Restore cart from sessionStorage
    try {
      const saved = sessionStorage.getItem('pos_cart');
      if (saved) state.cart = JSON.parse(saved);
    } catch(e) { console.warn('restore cart from sessionStorage:', e); }
    // Flag orphaned cart (uncontrolled exit): cart has items but we're in dashboard
    const _hasOrphanCart = state.cart.length > 0;

    // ── PRODUCT SEARCH ─────────────────────────────────────────────
    const searchProductos = (q) => {
      const like = `%${q}%`;
      const llano = window.SGA_Utils.sinTildes(q);
      // Primero el nombre IGUAL a lo tipeado, despues los que EMPIEZAN con eso y
      // por ultimo los que solo lo contienen. Con solo `ORDER BY nombre` + LIMIT
      // 12, un producto llamado exactamente "Naranja" no aparecia si habia mas de
      // 12 productos con "naranja" en el nombre que van antes en el alfabeto.
      return window.SGA_DB.query(`
        SELECT DISTINCT p.id, p.nombre, p.precio_venta, p.costo,
          p.stock_minimo,
          (SELECT codigo FROM codigos_barras WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) as codigo,
          COALESCE(st.cantidad, 0) AS stock_actual
        FROM productos p
        LEFT JOIN codigos_barras cb ON cb.producto_id = p.id
        LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
        WHERE p.activo = 1 AND (sin_tildes(p.nombre) LIKE ? OR cb.codigo LIKE ?)
        ORDER BY CASE WHEN sin_tildes(p.nombre) = ? THEN 0
                      WHEN sin_tildes(p.nombre) LIKE ? THEN 1
                      ELSE 2 END,
                 sin_tildes(p.nombre)
        LIMIT 12
      `, [state.currentSucursal.id, `%${llano}%`, like, llano, llano + '%']);
    };

    // Etiqueta de stock disponible para el dropdown de busqueda.
    // NO se muestra la unidad: productos.unidad_venta es texto libre y en los
    // datos reales trae cualquier cosa — habia productos con "3000" cargado
    // ahi, que se leian como "Stock: 19 3000". El numero solo alcanza.
    const stockBadge = (p) => {
      const qty = parseFloat(p.stock_actual) || 0;
      const min = parseFloat(p.stock_minimo) || 0;
      const cls = qty <= 0 ? 'sri-stock-cero' : (min > 0 && qty <= min) ? 'sri-stock-bajo' : '';
      const txt = qty === 0
        ? 'Sin stock'
        : `Stock: ${qty.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
      return `<div class="sri-stock ${cls}">${txt}</div>`;
    };

    // Motor unico (buscador_productos.js). La logica de los ceros a la
    // izquierda vivia aca; se movio para que Roturas, Vencimientos, Consumo
    // Interno, Compras y Ordenes la compartan en vez de tener cada una su copia.
    const getProductoByBarcode = (codigo) =>
      Buscador.porCodigo(codigo, { sucursalId: state.currentSucursal?.id || null });

    // ── ADD TO CART ────────────────────────────────────────────────
    const addToCart = (producto) => {
      if (window.ADMIN_MODE) return;
      if (!state.sesionActiva) { showModalApertura(); return; }
      const existIdx = state.cart.findIndex(i => i.productoId === producto.id);
      if (existIdx >= 0) {
        state.cart[existIdx].cantidad++;
      } else {
        state.cart.push({
          productoId: producto.id,
          nombre: producto.nombre,
          precioUnitario: parseFloat(producto.precio_venta) || 0,
          costoUnitario: parseFloat(producto.costo) || 0,
          cantidad: 1,
          descuentoItem: 0,
          comisionPct: 0,
        });
      }
      saveCart();
      renderCart();
      renderSaleTotals();
      autoFillPayment();
      // FIX 2: focus qty input of added item
      const addedIdx = state.cart.findIndex(i => i.productoId === producto.id);
      if (addedIdx >= 0) {
        const qtyInp = document.querySelector(`.qty-input[data-idx="${addedIdx}"]`);
        if (qtyInp) {
          qtyInp.select();
          qtyInp.focus();
          // El focus() ya deberia hacer scroll, pero con muchos items (mas de
          // ~7) no siempre alcanzaba a mostrar la fila agregada dentro de
          // .cart-scroll — forzamos el scroll explicitamente sobre la fila.
          qtyInp.closest('tr')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
      const si = ge('pos-search-input');
      if (si) si.value = '';
      const dd = ge('pos-search-dropdown');
      if (dd) { dd.style.display = 'none'; dd.innerHTML = ''; }
      // El lector de codigo de barras escribe + Enter mucho mas rapido que el
      // debounce de 180ms del listener de 'input' (ver mas abajo): sin este
      // clearTimeout, la busqueda debounced del codigo que acabamos de agregar
      // segui pendiente y terminaba renderizando el dropdown con ese mismo
      // producto DESPUES de que el input ya quedo vacio — parecia una
      // "sugerencia" del ultimo producto escaneado.
      clearTimeout(searchTimeout);
      searchHlIdx = -1;
    };

    // ── PROMO DETECTION ────────────────────────────────────────────
    const applyPromos = (medioFiltro = null) => {
      if (!state.cart.length) {
        state.promoDescuentos = 0;
        state.promoAplicadas  = [];
        state.promoHints      = [];
        state.promoProductIds = new Set();
        return;
      }
      const today = new Date().toISOString().slice(0, 10);
      let promos;
      try {
        promos = window.SGA_DB.query(`
          SELECT * FROM promociones
          WHERE activa = 1
            AND (fecha_desde IS NULL OR fecha_desde = '' OR fecha_desde <= ?)
            AND (fecha_hasta IS NULL OR fecha_hasta = '' OR fecha_hasta >= ?)
            AND (stock_maximo = 0 OR COALESCE(stock_vendido,0) < stock_maximo)
        `, [today, today]);
      } catch(e) { return; }

      let totalDiscount = 0;
      const applied = [];
      const hints   = [];
      const promoPids = new Set();

      for (const promo of promos) {
        if (promo.solo_clientes_registrados && !state.clienteId) continue;

        // Verificar restricción de medio de pago
        if (promo.medios_permitidos) {
          const allowed = promo.medios_permitidos.split(',').map(s => s.trim());
          if (medioFiltro && !allowed.includes(medioFiltro)) continue;
        }

        let items;
        try {
          items = window.SGA_DB.query(
            `SELECT * FROM promocion_items WHERE promocion_id = ?`, [promo.id]
          );
        } catch(e) { continue; }
        if (!items.length) continue;

        const pidSet = new Set(items.map(i => i.producto_id));

        if (promo.flexible) {
          const required = promo.cantidad_total_requerida || 1;
          let totalUnits = 0;
          const matched = [];
          for (const ci of state.cart) {
            if (pidSet.has(ci.productoId)) {
              totalUnits += ci.cantidad;
              matched.push(ci);
            }
          }
          const combos = Math.floor(totalUnits / required);
          if (combos > 0) {
            let disc = 0;
            if ((promo.precio_combo || 0) > 0) {
              // "Precio combo" en un pool flexible (ej. "2 de estas variedades por
              // $40.000"): no hay cantidad_requerida fija por producto como en el
              // combo fijo, así que no hay un único "comboSub" -- se arman los
              // `combos` grupos de `required` unidades con las unidades MÁS CARAS
              // del pool (más generoso para el cliente, mismo criterio que
              // "item_mas_barato" ya usa para el descuento por porcentaje) y se
              // compara esa suma contra combos × precio_combo.
              const precios = [];
              for (const ci of matched) for (let k = 0; k < ci.cantidad; k++) precios.push(ci.precioUnitario);
              precios.sort((a, b) => b - a);
              const comboSub = precios.slice(0, combos * required).reduce((s, p) => s + p, 0);
              disc = Math.max(0, comboSub - combos * promo.precio_combo);
            } else if (promo.aplica_a === 'item_mas_barato' && promo.tipo_descuento === 'porcentaje') {
              const sorted = [...matched].sort((a, b) => a.precioUnitario - b.precioUnitario);
              disc = sorted[0].precioUnitario * ((promo.valor_descuento || 0) / 100) * combos;
            } else if (promo.tipo_descuento === 'porcentaje') {
              const sub = matched.reduce((s, ci) => s + ci.precioUnitario * Math.min(ci.cantidad, required), 0);
              disc = sub * ((promo.valor_descuento || 0) / 100) * combos;
            } else {
              disc = (promo.valor_descuento || 0) * combos;
            }
            totalDiscount += disc;
            applied.push({ promo, discount: disc, times: combos });
            for (const pid of pidSet) promoPids.add(pid);
          } else if (totalUnits > 0) {
            hints.push({ promo, needed: required - totalUnits, flexible: true });
            for (const ci of matched) promoPids.add(ci.productoId);
          }
        } else {
          let allMet = true;
          let anyPresent = false;
          for (const item of items) {
            const ci = state.cart.find(c => c.productoId === item.producto_id);
            if (ci && ci.cantidad >= item.cantidad_requerida) {
              anyPresent = true;
            } else {
              allMet = false;
              if (ci) anyPresent = true;
            }
          }
          if (allMet) {
            let combos = Infinity;
            for (const item of items) {
              const ci = state.cart.find(c => c.productoId === item.producto_id);
              combos = Math.min(combos, Math.floor(ci.cantidad / item.cantidad_requerida));
            }
            if (!isFinite(combos) || combos < 1) combos = 1;

            const comboSub = items.reduce((s, item) => {
              const ci = state.cart.find(c => c.productoId === item.producto_id);
              return s + (ci?.precioUnitario || 0) * item.cantidad_requerida;
            }, 0);

            let discPerCombo = 0;
            if ((promo.precio_combo || 0) > 0) {
              discPerCombo = Math.max(0, comboSub - promo.precio_combo);
            } else if (promo.tipo_descuento === 'porcentaje') {
              discPerCombo = comboSub * ((promo.valor_descuento || 0) / 100);
            } else {
              discPerCombo = promo.valor_descuento || 0;
            }
            const disc = discPerCombo * combos;
            totalDiscount += disc;
            applied.push({ promo, discount: disc, times: combos });
            for (const item of items) promoPids.add(item.producto_id);
          } else if (anyPresent) {
            hints.push({ promo, items, flexible: false });
            for (const item of items) {
              if (state.cart.find(c => c.productoId === item.producto_id)) promoPids.add(item.producto_id);
            }
          }
        }
      }

      state.promoDescuentos = totalDiscount;
      state.promoAplicadas  = applied;
      state.promoHints      = hints;
      state.promoProductIds = promoPids;
    };

    const renderPromoArea = () => {
      const el = ge('promo-area');
      if (!el) return;
      const parts = [];

      for (const a of state.promoAplicadas) {
        const t = a.times > 1 ? ` ×${a.times}` : '';
        let medioBadge = '';
        if (a.promo.medios_permitidos) {
          const medioNombre = (() => {
            try {
              const row = window.SGA_DB.query(
                `SELECT nombre FROM medios_cobro WHERE id = ? LIMIT 1`,
                [a.promo.medios_permitidos]
              )[0];
              return row ? row.nombre : a.promo.medios_permitidos;
            } catch(e) { return a.promo.medios_permitidos; }
          })();
          medioBadge = ` <span style="font-size:11px;background:#fff3cd;color:#856404;padding:1px 6px;border-radius:10px;font-weight:600">Solo ${medioNombre}</span>`;
        }
        parts.push(`<div class="promo-applied"><span class="promo-tag">🎁</span><span><strong>${a.promo.nombre}</strong>${t}${medioBadge} — Descuento: ${formatCurrency(a.discount)}</span></div>`);
      }
      for (const h of state.promoHints) {
        const msg = h.flexible
          ? `Sumá ${h.needed} unidad${h.needed > 1 ? 'es' : ''} más para activar <strong>${h.promo.nombre}</strong>`
          : `Completá el combo <strong>${h.promo.nombre}</strong>`;
        parts.push(`<div class="promo-hint"><span class="promo-tag">💡</span><span>${msg}</span></div>`);
      }

      el.innerHTML = parts.join('');
      el.style.display = parts.length ? 'flex' : 'none';
    };

    // ── RENDER CART ────────────────────────────────────────────────
    const renderCart = () => {
      const tbody = ge('cart-tbody');
      if (!tbody) return;

      applyPromos();

      if (!state.cart.length) {
        tbody.innerHTML = `<tr><td colspan="7"><div class="cart-empty"><div class="cart-empty-icon">🛍️</div><div>Escaneá o buscá un producto para comenzar</div></div></td></tr>`;
        renderPromoArea();
        return;
      }

      tbody.innerHTML = state.cart.map((item, idx) => {
        const sub = item.cantidad * item.precioUnitario - (item.descuentoItem || 0);
        const hasDisc = (item.descuentoItem || 0) > 0;
        const promoHl = state.promoProductIds.has(item.productoId);
        return `<tr${promoHl ? ' class="promo-row"' : ''}>
          <td class="c-idx">${idx + 1}</td>
          <td>${item.nombre}${promoHl ? '<span class="promo-dot" title="Pertenece a una promoción">🏷</span>' : ''}</td>
          <td class="c-qty"><input type="number" class="qty-input" value="${item.cantidad}" min="0.01" step="0.01" data-idx="${idx}"></td>
          <td class="c-price">${formatCurrency(item.precioUnitario)}</td>
          <td class="c-disc"><button class="disc-btn ${hasDisc ? 'active' : ''}" data-idx="${idx}">${hasDisc ? formatCurrency(item.descuentoItem) : '—'}</button></td>
          <td class="c-sub">${formatCurrency(sub)}</td>
          <td class="c-del"><button class="del-btn" data-idx="${idx}" aria-label="Quitar" title="Quitar">✕</button></td>
        </tr>`;
      }).join('');

      tbody.querySelectorAll('.qty-input').forEach(inp => {
        const idx = +inp.dataset.idx;
        inp.addEventListener('keydown', e => {
          // Allow backspace, delete, tab, escape, enter, arrows, home, end
          const allowedKeys = [8, 9, 13, 27, 37, 38, 39, 40, 46, 110, 190]; // 110=., 190=.
          if (allowedKeys.includes(e.keyCode) || (e.keyCode >= 48 && e.keyCode <= 57) || (e.keyCode >= 96 && e.keyCode <= 105)) {
            // Allow
          } else {
            e.preventDefault();
          }
        });
        inp.addEventListener('change', e => {
          if (!document.contains(e.target)) return;
          const item = state.cart[idx];
          if (!item) return;
          const v = parseFloat(e.target.value);
          if (isNaN(v) || v <= 0) { state.cart.splice(idx, 1); }
          else { item.cantidad = v; }
          saveCart(); renderCart(); renderSaleTotals(); autoFillPayment();
        });
        inp.addEventListener('keydown', e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const v = parseFloat(inp.value);
            if (isNaN(v) || v <= 0) { state.cart.splice(idx, 1); }
            else if (state.cart[idx]) { state.cart[idx].cantidad = v; }
            saveCart(); renderCart(); renderSaleTotals(); autoFillPayment();
            ge('pos-search-input')?.focus();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            if (state.cart[idx]) inp.value = state.cart[idx].cantidad;
            ge('pos-search-input')?.focus();
          }
        });
      });
      tbody.querySelectorAll('.disc-btn').forEach(btn => {
        btn.addEventListener('click', () => showDescModal(+btn.dataset.idx));
      });
      tbody.querySelectorAll('.del-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          state.cart.splice(+btn.dataset.idx, 1);
          saveCart(); renderCart(); renderSaleTotals(); autoFillPayment();
        });
      });

      renderPromoArea();
    };

    // ── SALE TOTALS ────────────────────────────────────────────────
    const renderSaleTotals = () => {
      const sub  = getCartSubtotal();
      const disc = getCartDescuento();
      const tot  = getCartTotal();
      const el = id => ge(id);
      if (el('cart-subtotal'))  el('cart-subtotal').textContent  = formatCurrency(sub);
      if (el('cart-descuento')) el('cart-descuento').textContent = formatCurrency(disc);
      if (el('cart-total'))     el('cart-total').textContent     = formatCurrency(tot);
      updateConfirmBtn();
    };

    const updateCobroToggleLabels = () => {
      const simple   = ge('cobro-lbl-simple');
      const multiple = ge('cobro-lbl-multiple');
      if (!simple || !multiple) return;
      simple.classList.toggle('cobro-toggle-active', !state.cobroMultiple);
      multiple.classList.toggle('cobro-toggle-active', state.cobroMultiple);
    };

    // ── PAYMENT CHIPS ──────────────────────────────────────────────
    const renderPaymentChips = () => {
      const container = ge('payment-chips');
      if (!container) return;
      if (state.cobroMultiple) { container.style.display = 'none'; return; }
      container.style.display = '';
      container.innerHTML = MEDIOS.map(m => `
        <div class="pchip ${state.activeMedios.has(m.id) ? 'active' : ''} pc-${m.id}" data-medio="${m.id}">
          ${esc(m.icon)} ${esc(m.nombre)}
        </div>
      `).join('');
      container.querySelectorAll('.pchip').forEach(chip => {
        chip.addEventListener('click', () => {
          const mid = chip.dataset.medio;
          // FIX 3: single-select
          state.activeMedios = new Set([mid]);
          Object.keys(state.pagosAmounts).forEach(k => { state.pagosAmounts[k] = 0; });
          applyPromos(mid);
          renderPromoArea();
          renderSaleTotals();
          renderPaymentChips();
          autoFillPayment();
        });
      });
    };

    // Auto-fill active payment method with effective total
    const autoFillPayment = () => {
      if (!state.cobroMultiple) {
        const mid = [...state.activeMedios][0];
        if (mid) state.pagosAmounts[mid] = getEffectiveTotal();
      }
      renderFavorSection();
      renderPaymentInputs();
    };

    // Excedente del cobro simple: lo que el cliente entrego de mas, por el
    // medio que sea. Para efectivo el excedente es el vuelto (pagosAmounts
    // queda en el total y la plata fisica vuelve al cliente); para el resto el
    // monto tipeado ES el pago, asi que el excedente entro de verdad a la caja
    // y la unica salida sensata es dejarlo a favor del cliente.
    const getSobranteSimple = () => {
      if (state.cobroMultiple) return 0;
      const mid = [...state.activeMedios][0];
      if (!mid) return 0;
      const recibido = mid === 'efectivo'
        ? (state.recibeEfectivo || 0)
        : (state.pagosAmounts[mid] || 0);
      return Math.max(0, recibido - getEffectiveTotal());
    };

    // HTML del bloque de excedente. Es el mismo para efectivo y para los demas
    // medios; solo cambia el encabezado, porque "vuelto" solo aplica a la plata
    // en mano.
    const buildSobranteHtml = (sobrante, esEfectivo) => {
      const titulo = esEfectivo
        ? `<div style="color:#2E7D32;font-weight:600">💵 Vuelto: ${formatCurrency(sobrante)}</div>`
        : `<div style="color:#2E7D32;font-weight:600">↩ Pagó de más: ${formatCurrency(sobrante)}</div>`;

      if (!state.clienteId) {
        const nota = esEfectivo
          ? 'Recordá entregar el cambio al cliente'
          : 'Seleccioná un cliente para poder dejarlo a favor';
        return titulo +
          `<div style="font-size:12px;color:#666;margin-top:4px">${nota}</div>
           <div id="saldo-favor-warn" style="display:none;color:#E65100;font-size:12px;margin-top:4px">⚠️ Seleccioná un cliente para registrar el saldo a favor</div>`;
      }

      // Desglose segun la deuda del cliente
      const saldo = state.clienteSaldo; // positivo = debe; negativo = tiene a favor
      let breakdownHtml;
      if (saldo > 0 && !state.ccCobrarDeuda) {
        if (sobrante >= saldo) {
          const resto = sobrante - saldo;
          breakdownHtml = `Cancela deuda ${formatCurrency(saldo)}` +
            (resto > 0 ? ` + Saldo a favor: ${formatCurrency(resto)}` : '');
        } else {
          breakdownHtml = `Cancela deuda parcial: ${formatCurrency(sobrante)} (resta debe: ${formatCurrency(saldo - sobrante)})`;
        }
      } else {
        breakdownHtml = `Saldo a favor: ${formatCurrency(sobrante)}`;
      }

      return titulo +
        `<div class="saldo-favor-row" style="margin-top:6px">
          <label style="display:flex;align-items:center;gap:5px;cursor:pointer">
            <input type="checkbox" id="chk-saldo-favor"> 💚 Dejar ${formatCurrency(sobrante)} como saldo a favor
          </label>
          <div id="saldo-favor-breakdown" style="display:none;font-size:12px;color:#2E7D32;margin-top:4px">${breakdownHtml}</div>
        </div>
        <div id="saldo-favor-warn" style="display:none;color:#E65100;font-size:12px;margin-top:4px">⚠️ Seleccioná un cliente para registrar el saldo a favor</div>`;
    };

    const wireSaldoFavorChk = () => {
      const chk = ge('chk-saldo-favor');
      if (!chk) return;
      chk.addEventListener('change', () => {
        const bd = ge('saldo-favor-breakdown');
        if (bd) bd.style.display = chk.checked ? 'block' : 'none';
        // Si el vuelto se deja como saldo a favor no sale plata física de la
        // caja, así que redondear no tiene sentido — se oculta y se descarta
        // cualquier opción ya elegida.
        const rbox = ge('redondeo-box');
        if (rbox) {
          rbox.style.display = chk.checked ? 'none' : '';
          if (chk.checked) { state.descuentoRedondeo = 0; state.redondeoSeleccionado = null; }
        }
        updateConfirmBtn();
      });
    };

    // Excedente para el cobro simple por un medio distinto de efectivo.
    const renderSobranteSimple = () => {
      const el = ge('mpay-simple-sobrante');
      if (!el) return;
      const sobrante = getSobranteSimple();
      if (sobrante <= 0.001) {
        el.style.display = 'none';
        el.innerHTML = '';
        return;
      }
      el.className = 'pinput-vuelto ok';
      el.innerHTML = buildSobranteHtml(sobrante, false);
      el.style.display = 'block';
      wireSaldoFavorChk();
    };

    // Sugerencias de vuelto redondo (sin billetes chicos) — pedido del dueño,
    // 2/11/2026. Viven en js/utils.js (sugerirRedondeoVuelto, reusable) y leen
    // las denominaciones ya cargadas en el recuento de Caja (window.SGA_Caja.
    // getDenominaciones), no una lista aparte — si el dueño agrega/saca un
    // billete ahí, esto se actualiza solo.
    const buildRedondeoHtml = (vueltoExacto, ventaTotal) => {
      if (!window.SGA_Caja?.getDenominaciones) return '';
      const denoms = window.SGA_Caja.getDenominaciones();
      const sug = window.SGA_Utils.sugerirRedondeoVuelto({ vueltoExacto, totalVenta: ventaTotal, denominaciones: denoms });
      if (!sug.normales.length && !sug.extendidas.length) return '';

      const pctTxt = pct => String(Math.round(pct * 10) / 10).replace('.', ',');
      const btn = (c, extra = '') => `
        <button type="button" class="redondeo-btn${extra}" data-monto="${c.monto}" data-descuento="${c.descuento}" data-pct="${c.pct}">
          ${formatCurrency(c.monto)}
          <span class="redondeo-btn-sub">${c.billetes.map(formatCurrency).join(' + ')} · -${pctTxt(c.pct)}%</span>
        </button>`;

      let html = `<div class="redondeo-box" id="redondeo-box">
        <div class="redondeo-titulo">💡 ¿Sin billetes chicos? Redondeá el vuelto:</div>
        <div class="redondeo-opciones">${sug.normales.map(c => btn(c)).join('')}</div>`;
      if (sug.extendidas.length) {
        html += `
          <button type="button" id="redondeo-ver-mas" class="redondeo-ver-mas">Ver opciones hasta 10% ▾</button>
          <div class="redondeo-opciones redondeo-extendidas" id="redondeo-extendidas" style="display:none">
            ${sug.extendidas.map(c => btn(c, ' redondeo-btn--alto')).join('')}
          </div>`;
      }
      html += `<div id="redondeo-aplicado" style="display:none"></div></div>`;
      return html;
    };

    const wireRedondeoBtns = () => {
      const box = ge('redondeo-box');
      if (!box) return;
      // Clickear acá sacaría el foco de "Recibe $" — eso dispara el 'focusout'
      // global de app.js (redondeo a 2 decimales en campos data-money), que
      // redispara 'input' sobre ese campo y hace renderVuelto() de nuevo,
      // reseteando la selección justo antes de que termine de procesarse el
      // click. preventDefault en mousedown evita que el foco se mueva.
      box.addEventListener('mousedown', e => e.preventDefault());
      ge('redondeo-ver-mas')?.addEventListener('click', () => {
        const ext = ge('redondeo-extendidas');
        if (ext) ext.style.display = ext.style.display === 'none' ? 'flex' : 'none';
      });
      box.querySelectorAll('.redondeo-btn').forEach(b => {
        b.addEventListener('click', () => {
          const monto = parseFloat(b.dataset.monto);
          const descuento = parseFloat(b.dataset.descuento);
          const pct = parseFloat(b.dataset.pct);
          // Clickear la misma opcion ya elegida la deshace (vuelve al vuelto exacto).
          const yaElegido = state.redondeoSeleccionado && Math.abs(state.redondeoSeleccionado.monto - monto) < 0.001;
          state.descuentoRedondeo = yaElegido ? 0 : descuento;
          state.redondeoSeleccionado = yaElegido ? null : { monto, descuento, pct };
          // autoFillPayment() hizo pagosAmounts.efectivo = getEffectiveTotal()
          // ANTES de este descuento — sin re-sincronizarlo acá queda viejo, y
          // "El monto recibido supera el total" se dispara solo al confirmar
          // (el excedente de $descuento no tiene dónde explicarse). No se
          // puede llamar autoFillPayment() entero: re-renderiza todo el
          // formulario y pierde esta misma selección.
          const mid = [...state.activeMedios][0];
          if (mid === 'efectivo') state.pagosAmounts.efectivo = getEffectiveTotal();
          box.querySelectorAll('.redondeo-btn').forEach(x => x.classList.toggle('redondeo-btn--sel', x === b && !yaElegido));
          const aplicado = ge('redondeo-aplicado');
          if (aplicado) {
            if (state.redondeoSeleccionado) {
              aplicado.style.display = 'block';
              aplicado.innerHTML = `<span style="color:#2E7D32;font-weight:600">✓ Vuelto redondeado a ${formatCurrency(monto)}</span>`;
            } else {
              aplicado.style.display = 'none';
              aplicado.innerHTML = '';
            }
          }
          updateConfirmBtn();
        });
      });
    };

    const renderVuelto = () => {
      // Solo invalidar una sugerencia ya aceptada si "recibe" CAMBIÓ de
      // verdad. Clickear cualquier botón de afuera (incluido "Confirmar
      // Venta") saca el foco de #recibe-efectivo, que dispara el redondeo a
      // 2 decimales de app.js (data-money, en 'focusout') — ese handler
      // redispara 'input' sobre el mismo campo con el MISMO valor, lo que
      // llama a este renderVuelto() de nuevo. Sin esta comparación, esa
      // llamada espuria reseteaba la selección justo antes de confirmar.
      if (state.recibeEfectivo !== state.redondeoBaseRecibe) {
        state.descuentoRedondeo = 0;
        state.redondeoSeleccionado = null;
        state.redondeoBaseRecibe = state.recibeEfectivo;
      }

      const effTotal = getEffectiveTotal();
      const recibe = state.recibeEfectivo;
      const el = ge('efectivo-vuelto');
      const debtRow = ge('debt-toggle-row');
      if (!el) return;

      if (recibe === null) {
        // Special case: saldo a favor fully covers this sale
        if (state.ccAplicarFavor && state.clienteSaldo < -0.01 && effTotal < 0.01) {
          const applied = Math.min(Math.abs(state.clienteSaldo), getCartTotal());
          const restante = Math.abs(state.clienteSaldo) - applied;
          el.style.display = 'block';
          el.className = 'pinput-vuelto ok';
          el.innerHTML = `<div style="color:#2E7D32;font-weight:600">✓ Cubierto por saldo a favor (${formatCurrency(applied)})</div>` +
            (restante > 0.01 ? `<div style="font-size:0.78em;color:#2E7D32;margin-top:2px">Crédito restante: ${formatCurrency(restante)}</div>` : '');
          if (debtRow) debtRow.style.display = 'none';
          updateConfirmBtn();
          return;
        }
        // No amount entered yet — hide everything
        el.style.display = 'none';
        if (debtRow) debtRow.style.display = 'none';
        updateConfirmBtn();
        return;
      }

      const vuelto = Math.max(0, recibe - effTotal);
      const falta  = Math.max(0, effTotal - recibe);

      if (falta > 0) {
        // ── SCENARIO A: deficit ──────────────────────────────────────
        if (debtRow) debtRow.style.display = 'block';
        el.className = 'pinput-vuelto falta';
        el.innerHTML = `<span style="color:#C62828;font-weight:600">Falta: ${formatCurrency(falta)}</span>`;
        el.style.display = 'block';
        renderDebtToggle();

      } else if (vuelto > 0) {
        // ── SCENARIO C: surplus ──────────────────────────────────────
        if (debtRow) debtRow.style.display = 'none';
        el.className = 'pinput-vuelto ok';

        el.innerHTML = buildSobranteHtml(vuelto, true) + buildRedondeoHtml(vuelto, getCartTotal());
        wireSaldoFavorChk();
        wireRedondeoBtns();
        el.style.display = 'block';

      } else {
        // ── SCENARIO B: exact payment ────────────────────────────────
        if (debtRow) debtRow.style.display = 'none';
        el.className = 'pinput-vuelto ok';
        el.innerHTML = `<span style="color:#2E7D32;font-weight:600">✓ Pago exacto</span>`;
        el.style.display = 'block';
      }

      updateConfirmBtn();
    };

    const renderMultiPaymentInputs = () => {
      const container = ge('payment-inputs');
      if (!container) return;
      const effTotal = getEffectiveTotal();
      let html = `<div class="mpay-total-row">
        <span>Total a cobrar</span>
        <span class="mpay-total-val">${formatCurrency(effTotal)}</span>
      </div>`;
      for (const m of MEDIOS) {
        const val = state.pagosAmounts[m.id] || 0;
        html += `<div class="mpay-row">
          <span class="mpay-icon">${esc(m.icon)} ${esc(m.nombre)}</span>
          <input type="number" class="mpay-field" data-medio="${m.id}" data-money="true"
            value="${val > 0 ? val.toFixed(2) : ''}"
            min="0" step="0.01" placeholder="0.00" autocomplete="off">
        </div>`;
      }
      html += `<div id="mpay-status"></div>`;
      container.innerHTML = html;

      const updateMpayStatus = () => {
        const asig  = MEDIOS.reduce((s, m) => s + (state.pagosAmounts[m.id] || 0), 0);
        const falta = Math.max(0, effTotal - asig);
        const el = ge('mpay-status');
        const debtRow = ge('debt-toggle-row');
        if (!el) return;
        if (asig < 0.01) {
          el.className = ''; el.innerHTML = '';
          if (debtRow) debtRow.style.display = 'none';
          return;
        }
        if (falta > 0.01) {
          el.className = 'pinput-vuelto falta';
          el.innerHTML = `Falta: ${formatCurrency(falta)}`;
          if (debtRow) debtRow.style.display = 'block';
          renderDebtToggle();
        } else {
          const sobrante = asig - effTotal;
          el.className = 'pinput-vuelto ok';
          el.innerHTML = `✓ Cubierto${sobrante > 0.01 ? ` · Vuelto: ${formatCurrency(sobrante)}` : ''}`;
          if (debtRow) debtRow.style.display = 'none';
        }
        updateConfirmBtn();
      };

      container.querySelectorAll('.mpay-field').forEach(inp => {
        inp.addEventListener('input', () => {
          state.pagosAmounts[inp.dataset.medio] = parseFloat(inp.value) || 0;
          updateMpayStatus();
          updateConfirmBtn();
        });
      });

      updateMpayStatus();
      updateConfirmBtn();
      renderDebtToggle();
    };

    const renderPaymentInputs = () => {
      const container = ge('payment-inputs');
      if (!container) return;
      if (state.cobroMultiple) { renderMultiPaymentInputs(); return; }

      const effTotal = getEffectiveTotal();
      const isFavorCovered = state.ccAplicarFavor && state.clienteSaldo < -0.01 && effTotal < 0.01;
      let html = '';
      for (const mid of state.activeMedios) {
        const m = MEDIOS.find(x => x.id === mid);
        if (!m) continue;
        if (mid === 'efectivo') {
          if (isFavorCovered) state.recibeEfectivo = null; // reset when fully covered by saldo a favor
          html += `<div class="pinput-row" data-medio="efectivo">
            <div class="pinput-label">${esc(m.icon)} ${esc(m.nombre)}</div>
            <div class="pinput-sub-lbl">Total a cobrar</div>
            <div class="pinput-total-ro">${formatCurrency(effTotal)}</div>
            <div class="recibe-row" style="margin-top:8px">
              <span>Recibe $</span>
              <input type="number" class="recibe-field" id="recibe-efectivo" data-money="true"
                value="${state.recibeEfectivo !== null && !isFavorCovered ? state.recibeEfectivo.toFixed(2) : ''}"
                min="0" step="0.01" placeholder="${isFavorCovered ? '0,00' : effTotal.toFixed(2)}"
                ${isFavorCovered ? 'readonly style="background:#f5f5f5;color:#aaa"' : ''}
                autocomplete="off">
            </div>
            <div id="efectivo-vuelto" class="pinput-vuelto" style="display:none"></div>
          </div>`;
        } else {
          const amount = effTotal;
          html += `<div class="pinput-row">
            <div class="pinput-label">${esc(m.icon)} ${esc(m.nombre)}</div>
            <div class="pinput-sub-lbl">Total a cobrar</div>
            <div class="pinput-total-ro">${formatCurrency(effTotal)}</div>
            <div class="pinput-sub-lbl">Monto recibido</div>
            <input type="number" class="pinput-field" data-medio="${mid}" data-money="true" value="${amount.toFixed(2)}" min="0" step="0.01">
            <div id="mpay-simple-sobrante" class="pinput-vuelto" style="display:none"></div>
          </div>`;
        }
      }
      container.innerHTML = html;

      container.querySelectorAll('.pinput-field').forEach(inp => {
        inp.addEventListener('input', () => {
          state.pagosAmounts[inp.dataset.medio] = parseFloat(inp.value) || 0;
          renderSobranteSimple();
          updateConfirmBtn();
        });
      });
      renderSobranteSimple();

      const recibeEl = ge('recibe-efectivo');
      if (recibeEl) {
        recibeEl.addEventListener('input', () => {
          const raw = recibeEl.value.trim();
          const isEmpty = raw === '';
          state.recibeEfectivo = isEmpty ? null : (parseFloat(raw) || 0);
          renderVuelto();
        });
        // Trigger initial vuelto render
        renderVuelto();
      }

      updateConfirmBtn();
      renderDebtToggle();
    };

    const updateConfirmBtn = () => {
      const btn = ge('btn-confirm-venta');
      if (!btn) return;
      const asig = getTotalAsignado();
      const tot  = getEffectiveTotal();

      // saldo-favor toggle ON without client
      const chkFavor = ge('chk-saldo-favor');
      const favorSinCliente = chkFavor && chkFavor.checked && !state.clienteId;
      const warnFavor = ge('saldo-favor-warn');
      if (warnFavor) warnFavor.style.display = favorSinCliente ? 'block' : 'none';

      // registrar-deuda toggle ON without client
      const deudaSinCliente = state.ccRegistrarDeuda && !state.clienteId;
      const warnDeuda = ge('debt-warning');
      if (warnDeuda) {
        warnDeuda.textContent = '⚠️ Seleccioná un cliente para registrar la deuda';
        warnDeuda.style.display = deudaSinCliente ? 'block' : 'none';
      }

      if (favorSinCliente || deudaSinCliente) ge('client-search-input')?.focus();

      if (state.cobroMultiple) {
        const mpayOk = asig >= tot - 0.01 || (state.ccRegistrarDeuda && !!state.clienteId);
        btn.disabled = !(state.sesionActiva && state.cart.length > 0 && mpayOk && !deudaSinCliente);
        return;
      }

      // For efectivo: pagosAmounts.efectivo is always pre-filled to effTotal by autoFillPayment(),
      // so asig >= tot is always true even when cashier typed less in "Recibe $".
      // We must also check recibeEfectivo explicitly when it's been entered and is short.
      const recibeShort = state.activeMedios.has('efectivo') &&
        state.recibeEfectivo !== null && state.recibeEfectivo < tot - 0.01;

      // Block if efectivo is active and field is empty (null = cashier hasn't typed anything yet)
      const saldoFavorCovers = state.ccAplicarFavor && state.clienteSaldo < -0.01 && tot < 0.01;
      const recibeNotEntered = state.activeMedios.has('efectivo') &&
        state.recibeEfectivo === null && tot > 0.01 &&
        !saldoFavorCovers && !state.ccRegistrarDeuda;

      // Payment is covered if: full amount received AND no efectivo shortfall,
      // OR saldo a favor covers total,
      // OR deficit explicitly accepted as deuda WITH client selected
      const paymentCovered = (asig >= tot && !recibeShort && !recibeNotEntered) ||
        saldoFavorCovers ||
        (state.ccRegistrarDeuda && !!state.clienteId);
      const canProceed = state.sesionActiva && state.cart.length > 0 && paymentCovered && !favorSinCliente && !deudaSinCliente;
      btn.disabled = !canProceed;
    };

    // ── CLIENT SEARCH ──────────────────────────────────────────────
    const searchClientes = (q) => {
      if (window.SGA_Clientes) return window.SGA_Clientes.search(q);
      const like = `%${q}%`;
      return window.SGA_DB.query(
        `SELECT id, nombre, apellido, lote, telefono,
           COALESCE((SELECT SUM(monto) FROM cuenta_corriente WHERE cliente_id = clientes.id), 0) AS saldo_actual
         FROM clientes WHERE activo = 1
           AND (nombre LIKE ? OR apellido LIKE ? OR telefono LIKE ? OR lote LIKE ?)
         ORDER BY nombre LIMIT 10`,
        [like, like, like, like]
      );
    };

    const selectCliente = (c) => {
      state.clienteId = c.id;
      state.clienteNombre = `${c.nombre} ${c.apellido || ''}`.trim();
      state.clienteSaldo = getClienteSaldo(c.id);

      const card = ge('client-card');
      const nameEl = ge('client-card-name');
      const badgeEl = ge('client-saldo-badge');
      const inp = ge('client-search-input');
      const dd = ge('client-dropdown');

      if (inp) inp.value = '';
      if (dd) dd.style.display = 'none';
      if (nameEl) nameEl.textContent = state.clienteNombre;
      if (card) card.style.display = 'flex';

      if (badgeEl) {
        const s = state.clienteSaldo;
        if (s > 0) {
          badgeEl.textContent = `Debe ${formatCurrency(s)}`;
          badgeEl.className = 'saldo-badge deuda';
        } else if (s < 0) {
          badgeEl.textContent = `A favor ${formatCurrency(Math.abs(s))}`;
          badgeEl.className = 'saldo-badge favor';
        } else {
          badgeEl.textContent = 'Sin saldo';
          badgeEl.className = 'saldo-badge neutro';
        }
      }

      const deudaRow = ge('client-deuda-row');
      if (deudaRow && state.clienteSaldo > 0) {
        const deudaAmt = ge('client-deuda-amount');
        if (deudaAmt) deudaAmt.textContent = formatCurrency(state.clienteSaldo);
        deudaRow.style.display = 'flex';
        state.ccCobrarDeuda = true;
        const chkAplicarDeuda = ge('chk-aplicar-deuda');
        if (chkAplicarDeuda) chkAplicarDeuda.checked = true;
      } else if (deudaRow) {
        deudaRow.style.display = 'none';
        state.ccCobrarDeuda = false;
      }
      // Tope check — warn and block debt toggle if tope exceeded
      const topeWarn = ge('client-tope-warn');
      const topeWarnText = ge('client-tope-warn-text');
      const topeInfo = ge('client-tope-info');
      const chkDeuda = ge('chk-registrar-deuda');
      let topeAlcanzado = false;
      if (window.SGA_Clientes) {
        const topeDisp = window.SGA_Clientes.getTopeDisponible(c.id);
        const topeRows = window.SGA_DB.query(
          `SELECT tope_deuda FROM clientes WHERE id = ?`, [c.id]
        );
        const topeVal = topeRows.length ? (parseFloat(topeRows[0].tope_deuda) || 0) : 0;

        // Limite y disponible a la vista, para no tener que abrir la ficha del
        // cliente. getTopeDisponible ya resuelve el caso de los lotes: si el
        // cliente es miembro de uno, el tope y la deuda que valen son los del
        // lote, no los suyos. Con tope en 0 el sistema no permite fiar, asi
        // que decirlo con todas las letras es mas claro que "Limite: $0".
        if (topeInfo) {
          topeInfo.innerHTML = topeVal > 0
            ? `<span class="ct-lim">Límite: ${formatCurrency(topeVal)}</span> · ` +
              `<span class="${topeDisp > 0 ? 'ct-disp-ok' : 'ct-disp-no'}">Disponible: ` +
              `${formatCurrency(Math.max(0, topeDisp))}</span>`
            : `<span class="ct-none">Sin límite de fiado asignado</span>`;
          topeInfo.style.display = 'block';
        }

        if (topeDisp <= 0) {
          topeAlcanzado = true;
          if (topeWarnText) topeWarnText.textContent = `Tope de deuda alcanzado ($${formatCurrency(topeVal).replace(/[^0-9,.]/g,'')})`;
        }
      }
      if (topeWarn) topeWarn.style.display = topeAlcanzado ? 'block' : 'none';
      if (chkDeuda && topeAlcanzado) {
        chkDeuda.checked = false;
        chkDeuda.disabled = true;
        state.ccRegistrarDeuda = false;
      } else if (chkDeuda) {
        chkDeuda.disabled = false;
      }

      // Saldo a favor: set toggle ON by default if client has credit
      if (state.clienteSaldo < -0.01) {
        state.ccAplicarFavor = true;
        const chkFavor = ge('chk-aplicar-favor');
        if (chkFavor) chkFavor.checked = true;
      } else {
        state.ccAplicarFavor = false;
      }

      renderDebtToggle();
      renderFavorSection();
      autoFillPayment(); // recalculates effTotal with new ccAplicarFavor
      applyPromos(); renderPromoArea(); renderSaleTotals();
    };

    const clearCliente = () => {
      state.clienteId = null;
      state.clienteNombre = null;
      state.clienteSaldo = 0;
      state.ccCobrarDeuda = false;
      state.ccAplicarFavor = false;
      applyPromos(); renderPromoArea(); renderSaleTotals();
      state.ccRegistrarDeuda = false;
      const card = ge('client-card');
      if (card) card.style.display = 'none';
      const deudaRow = ge('client-deuda-row');
      if (deudaRow) deudaRow.style.display = 'none';
      const topeWarn = ge('client-tope-warn');
      if (topeWarn) topeWarn.style.display = 'none';
      const topeInfo = ge('client-tope-info');
      if (topeInfo) { topeInfo.style.display = 'none'; topeInfo.innerHTML = ''; }
      const favorRow = ge('client-favor-row');
      if (favorRow) favorRow.style.display = 'none';
      const chkDeuda = ge('chk-registrar-deuda');
      if (chkDeuda) { chkDeuda.checked = false; chkDeuda.disabled = false; }
      const inp = ge('client-search-input');
      if (inp) inp.value = '';
      state.recibeEfectivo = null;
      renderDebtToggle();
      autoFillPayment();
    };

    // ── CC SECTION ─────────────────────────────────────────────────
    // Note: debt-toggle-row visibility is controlled by renderVuelto() (only shown in falta/deficit case)
    const renderDebtToggle = () => {
      const chk = ge('chk-registrar-deuda');
      const warn = ge('debt-warning');
      if (!chk || !warn) return;
      chk.checked = state.ccRegistrarDeuda;
      if (chk.checked && !state.clienteId) {
        warn.textContent = '⚠️ Seleccioná un cliente para registrar la deuda';
        warn.style.display = 'block';
      } else {
        warn.style.display = 'none';
      }
    };

    // ── SALDO A FAVOR SECTION ───────────────────────────────────────
    // Updates the green credit panel shown below the client card
    const renderFavorSection = () => {
      const row = ge('client-favor-row');
      const amtEl = ge('client-favor-amount');
      const breakdown = ge('client-favor-breakdown');
      if (!row) return;

      if (!state.clienteId || state.clienteSaldo >= -0.01) {
        row.style.display = 'none';
        return;
      }

      const disponible = Math.abs(state.clienteSaldo); // credit available
      const cartTot = getCartTotal();
      const applied = Math.min(disponible, cartTot);
      const creditoRestante = disponible - applied;
      const cobrarCash = Math.max(0, cartTot - disponible);

      if (amtEl) amtEl.textContent = formatCurrency(disponible);
      row.style.display = 'block';

      if (state.ccAplicarFavor && breakdown) {
        const lines = [
          `• Usa saldo a favor: <strong>${formatCurrency(applied)}</strong>`,
          creditoRestante > 0.01 ? `• Saldo restante: ${formatCurrency(creditoRestante)}` : null,
          `• Total a cobrar en efectivo: <strong>${formatCurrency(cobrarCash)}</strong>`,
        ].filter(Boolean);
        breakdown.innerHTML = lines.map(l => `<div>${l}</div>`).join('');
        breakdown.style.display = 'block';
      } else if (breakdown) {
        breakdown.style.display = 'none';
      }
    };

    // ── HEADER STATUS ──────────────────────────────────────────────
    const updateHeaderStatus = () => {
      const badge = ge('pos-caja-badge');
      if (!badge) return;
      if (state.sesionActiva) {
        badge.textContent = `● Caja abierta desde ${formatTime(state.sesionActiva.fecha_apertura)}`;
        badge.className = 'pos-caja-badge open';
      } else {
        badge.textContent = '● Caja cerrada';
        badge.className = 'pos-caja-badge closed';
      }
    };

    const checkSesion = () => {
      try {
        state.sesionActiva = window.SGA_Caja.getSesionActiva(state.currentSucursal.id);
        updateHeaderStatus();
      } catch(e) {
        console.error('checkSesion:', e);
        updateHeaderStatus();
      }
    };

    // ── PEDIDOS BADGE ───────────────────────────────────────────────
    const updatePedidosBadge = () => {
      const badge = ge('pedidos-count-badge');
      if (!badge || !state.currentSucursal) return;
      try {
        const rows = window.SGA_DB.query(
          'SELECT COUNT(*) AS cnt FROM pedidos_abiertos WHERE sucursal_id = ?',
          [state.currentSucursal.id]
        );
        const cnt = (rows[0]?.cnt) || 0;
        badge.textContent = cnt;
        badge.style.display = cnt > 0 ? 'flex' : 'none';
      } catch (e) {
        badge.style.display = 'none';
      }
    };

    // ── MODE SWITCHING ─────────────────────────────────────────────
    const enterDashboard = () => {
      state.mode = 'dashboard';
      window.SGA_POS_ACTIVE_SALE = false;
      const dash = ge('pos-dashboard');
      const sale = ge('pos-sale');
      if (dash) dash.style.display = 'flex';
      if (sale) sale.classList.add('hidden');
      closeDetailPanel();
      sessionStorage.removeItem('pos_cart');
      sessionStorage.removeItem('sga_cart');
      sessionStorage.removeItem('sga_sale_mode');
      loadDashboard();
    };

    const finalizeAndNewSale = () => {
      hideModal('modal-ticket');
      closeDetailPanel();
      sessionStorage.removeItem('pos_cart');
      sessionStorage.removeItem('sga_cart');
      sessionStorage.removeItem('sga_sale_mode');
      state.cart = [];
      state.descuentoTotal = 0;
      state.descuentoRedondeo = 0;
      state.redondeoSeleccionado = null;
      state.redondeoBaseRecibe = undefined;
      state.pagosAmounts = { efectivo: 0, mercadopago: 0, tarjeta: 0, transferencia: 0, cuenta_corriente: 0 };
      state.activeMedios = new Set(['efectivo']);
      state.recibeEfectivo = null;
      state.cobroMultiple = false;
      state.ccCobrarDeuda = false;
      state.ccAplicarFavor = false;
      clearCliente();
      saveCart();
      window.SGA_POS_ACTIVE_SALE = false;
      updateHeaderStatus();
      showToast('Venta registrada ✓');
      enterSaleMode();
    };

    const finalizeSaleAndGoDashboard = () => {
      // Finaliza la venta luego del ticket y vuelve al dashboard de Inicio
      // (no al dashboard interno de ventas realizadas de pos.js) — pedido
      // explícito del usuario. No hace falta enterDashboard()/loadDashboard()
      // acá: navegar a #inicio desmonta este módulo entero (loadView hace
      // innerHTML sobre #app), así que ese estado nunca llega a pintarse.
      hideModal('modal-ticket');
      closeDetailPanel();
      sessionStorage.removeItem('pos_cart');
      sessionStorage.removeItem('sga_cart');
      sessionStorage.removeItem('sga_sale_mode');
      state.cart = [];
      state.descuentoTotal = 0;
      state.descuentoRedondeo = 0;
      state.redondeoSeleccionado = null;
      state.redondeoBaseRecibe = undefined;
      state.pagosAmounts = { efectivo: 0, mercadopago: 0, tarjeta: 0, transferencia: 0, cuenta_corriente: 0 };
      state.activeMedios = new Set(['efectivo']);
      state.recibeEfectivo = null;
      state.cobroMultiple = false;
      state.ccCobrarDeuda = false;
      state.ccAplicarFavor = false;
      clearCliente();
      saveCart();
      window.SGA_POS_ACTIVE_SALE = false;
      showToast('Venta registrada ✓');
      window.location.hash = 'inicio';
    };

    const enterSaleMode = (retomar = false) => {
      if (window.ADMIN_MODE) return;
      if (!state.sesionActiva) { showModalApertura(); return; }
      if (!retomar) {
        // Only warn about abandoning if we are already actively in a sale
        if (window.SGA_POS_ACTIVE_SALE) {
          let hasActiveCart = false;
          try {
            const saved = sessionStorage.getItem('pos_cart');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (Array.isArray(parsed) && parsed.length > 0) hasActiveCart = true;
            }
          } catch(e) { console.warn('parse cart check:', e); }
          if (hasActiveCart) {
            if (!confirm('¿Abandonar la venta actual?')) return;
          }
        }
        // Start with empty cart
        state.cart = [];
        saveCart();
      }
      state.mode = 'sale';
      window.SGA_POS_ACTIVE_SALE = true;
      state.recibeEfectivo = null; // always start with blank "Recibe $" — cashier must enter explicitly
      // Defensivo: el dropdown del buscador es el mismo nodo del DOM entre una
      // venta y la siguiente (esta pantalla no se re-renderiza desde cero), asi
      // que cualquier resultado que haya quedado visible al terminar la venta
      // anterior (ver clearTimeout en addToCart) seguiria mostrandose apenas
      // se abre la venta nueva si no se limpia aca explicitamente.
      clearTimeout(searchTimeout);
      searchHlIdx = -1;
      const staleDd = ge('pos-search-dropdown');
      if (staleDd) { staleDd.style.display = 'none'; staleDd.innerHTML = ''; }
      if (retomar) saveCart(); // persist recovered cart to sessionStorage for nav guard
      const dash = ge('pos-dashboard');
      const sale = ge('pos-sale');
      if (dash) dash.style.display = 'none';
      if (sale) sale.classList.remove('hidden');
      state.cobroMultiple = false;
      renderPaymentChips();
      updateCobroToggleLabels();
      const toggleEl = ge('cobro-multiple-toggle');
      if (toggleEl) {
        const fresh = toggleEl.cloneNode(true);
        toggleEl.parentNode.replaceChild(fresh, toggleEl);
        fresh.checked = false;
        fresh.addEventListener('change', () => {
          state.cobroMultiple = fresh.checked;
          Object.keys(state.pagosAmounts).forEach(k => { state.pagosAmounts[k] = 0; });
          state.recibeEfectivo = null;
          // El redondeo de vuelto es solo para pago 100% efectivo — pasar a
          // cobro múltiple invalida cualquier selección previa.
          state.descuentoRedondeo = 0;
          state.redondeoSeleccionado = null;
          state.redondeoBaseRecibe = undefined;
          updateCobroToggleLabels();
          renderPaymentChips();
          autoFillPayment();
        });
      }
      renderCart();
      renderSaleTotals();
      autoFillPayment();
      setTimeout(() => ge('pos-search-input')?.focus(), 80);
    };

    // ── DASHBOARD ──────────────────────────────────────────────────
    // Admin-POS: lista de turnos (sesiones de caja) para revisar días anteriores, solo lectura.
    // Cada opción lleva fecha, quién abrió, estado y total vendido; la primera es la más reciente.
    const poblarSelectorSesiones = () => {
      const sel = ge('sesion-vista-select');
      if (!sel || !window.ADMIN_MODE || !state.currentSucursal) return;
      let rows = [];
      try {
        rows = window.SGA_DB.query(`
          SELECT s.id, s.fecha_apertura, s.fecha_cierre, s.estado, u.nombre AS cajero,
            COALESCE((SELECT SUM(v.total) FROM ventas v WHERE v.sesion_caja_id = s.id AND v.estado = 'completada'), 0) AS total
          FROM sesiones_caja s LEFT JOIN usuarios u ON u.id = s.usuario_apertura_id
          WHERE s.sucursal_id = ?
          ORDER BY s.fecha_apertura DESC LIMIT 120
        `, [state.currentSucursal.id]);
      } catch (e) { console.warn('poblarSelectorSesiones:', e); }
      if (!rows.length) { sel.style.display = 'none'; return; }
      const fmtFecha = iso => new Date(iso).toLocaleDateString('es-AR', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
      const actual = state.sesionVista ? state.sesionVista.id : (state.sesionActiva ? state.sesionActiva.id : rows[0].id);
      sel.innerHTML = rows.map(r => {
        const horas = `${formatTime(r.fecha_apertura)}${r.fecha_cierre ? '–' + formatTime(r.fecha_cierre) : ''}`;
        const est = r.estado === 'abierta' ? 'ABIERTA' : 'cerrada';
        return `<option value="${esc(r.id)}" ${r.id === actual ? 'selected' : ''}>${esc(fmtFecha(r.fecha_apertura))} · ${horas} · ${esc(r.cajero || '—')} · ${est} · ${formatCurrency(r.total)}</option>`;
      }).join('');
      sel.style.display = '';
      if (!sel.dataset.wired) {
        sel.dataset.wired = '1';
        sel.addEventListener('change', () => {
          const s = window.SGA_DB.query(`SELECT * FROM sesiones_caja WHERE id = ?`, [sel.value])[0] || null;
          // Elegir la que está abierta equivale a "volver a la actual"
          state.sesionVista = (s && state.sesionActiva && s.id === state.sesionActiva.id) ? null : s;
          closeDetailPanel();
          loadDashboard();
        });
      }
    };

    const loadDashboard = () => {
      // En Admin-POS, sin caja abierta se muestra el último turno; con uno elegido, ése.
      if (window.ADMIN_MODE && !state.sesionVista && !state.sesionActiva && state.currentSucursal) {
        try {
          state.sesionVista = window.SGA_DB.query(
            `SELECT * FROM sesiones_caja WHERE sucursal_id = ? ORDER BY fecha_apertura DESC LIMIT 1`,
            [state.currentSucursal.id]
          )[0] || null;
        } catch (e) { /* sin sesiones */ }
      }
      const sesion = (window.ADMIN_MODE && state.sesionVista) || state.sesionActiva;
      if (window.ADMIN_MODE) poblarSelectorSesiones();

      if (!sesion) {
        ge('ventas-tbody').innerHTML = `<tr><td colspan="7"><div class="dash-empty"><div class="dash-empty-icon">💰</div><div>${window.ADMIN_MODE ? 'Todavía no hay turnos de caja registrados' : 'Abrí la caja para comenzar'}</div></div></td></tr>`;
        updateSummaryBar(null);
        ge('ventas-count-badge').textContent = '0';
        return;
      }

      sessionStorage.removeItem('pos_cart');
      const sid = sesion.id;

      // Get ventas for this session
      const ventas = window.SGA_DB.query(`
        SELECT v.id, v.fecha, v.total, v.subtotal, v.descuento, v.estado,
          COALESCE(c.nombre || ' ' || COALESCE(c.apellido,''), 'Sin cliente') as cliente_nombre,
          COUNT(vi.id) as articulos
        FROM ventas v
        LEFT JOIN clientes c ON v.cliente_id = c.id
        LEFT JOIN venta_items vi ON v.id = vi.venta_id
        WHERE v.sesion_caja_id = ?
        GROUP BY v.id ORDER BY v.fecha DESC
      `, [sid]);

      // Get all payment methods for these ventas
      const pagosMap = {};
      if (ventas.length) {
        const ids = ventas.map(v => `'${v.id}'`).join(',');
        const pagos = window.SGA_DB.query(`SELECT venta_id, GROUP_CONCAT(medio) as medios FROM venta_pagos WHERE venta_id IN (${ids}) GROUP BY venta_id`);
        pagos.forEach(p => { pagosMap[p.venta_id] = p.medios; });
      }

      const MEDIO_ICONS = { efectivo: '💵', mercadopago: '📱', tarjeta: '💳', transferencia: '🏦', cuenta_corriente: '📒' };
      const MEDIO_NAMES = { efectivo: 'Efectivo', mercadopago: 'Mercado Pago', tarjeta: 'Tarjeta', transferencia: 'Transferencia', cuenta_corriente: 'Cta. Cte.' };

      // Cobranzas de deuda vieja del turno (ingresos_caja). NO son ventas: no suman al "Total turno"
      // ni al contador. Las que se cobraron dentro de un ticket se muestran como nota en esa venta;
      // los cobros sueltos (sin venta) van como fila propia.
      const deudaPorVenta = {};
      const cobrosSueltos = [];
      try {
        window.SGA_DB.query(`
          SELECT i.id, i.fecha, i.monto, i.medio, i.venta_id,
            COALESCE(c.nombre || ' ' || COALESCE(c.apellido,''), 'Sin cliente') AS cliente_nombre
          FROM ingresos_caja i LEFT JOIN clientes c ON c.id = i.cliente_id
          WHERE i.sesion_caja_id = ? AND i.tipo = 'cobro_cliente'
        `, [sid]).forEach(r => {
          if (r.venta_id) deudaPorVenta[r.venta_id] = (deudaPorVenta[r.venta_id] || 0) + (parseFloat(r.monto) || 0);
          else cobrosSueltos.push(r);
        });
      } catch (e) { console.warn('cobranzas del turno:', e); }

      const filas = ventas.map(v => {
        const mediosStr = pagosMap[v.id] || '';
        const mediosArr = [...new Set(mediosStr.split(',').filter(Boolean))];
        const medioChips = mediosArr.length > 1
          ? `<span class="medio-chip">🔀 Mixto</span>`
          : mediosArr.map(m => `<span class="medio-chip">${MEDIO_ICONS[m] || ''} ${MEDIO_NAMES[m] || m}</span>`).join('');
        const notaDeuda = deudaPorVenta[v.id] > 0.001
          ? `<div style="font-size:0.78em;font-weight:500;color:#2e7d32">+ saldó deuda anterior ${formatCurrency(deudaPorVenta[v.id])}</div>` : '';
        return { fecha: v.fecha, html: `<tr data-venta-id="${v.id}">
            <td>${formatTime(v.fecha)}</td>
            <td>${v.cliente_nombre}</td>
            <td style="text-align:center">${v.articulos}</td>
            <td style="font-weight:700">${formatCurrency(v.total)}${notaDeuda}</td>
            <td>${medioChips}</td>
            <td><span class="estado-badge ${v.estado}">${v.estado === 'completada' ? 'Completada' : 'Anulada'}</span></td>
            <td style="color:#bbb;font-size:1.1em;text-align:center">›</td>
          </tr>` };
      }).concat(cobrosSueltos.map(r => {
        const medio = r.medio || 'efectivo';
        const m = MEDIOS.find(x => x.id === medio);
        const medioTxt = m ? `${esc(m.icon)} ${esc(m.nombre)}` : `${MEDIO_ICONS[medio] || ''} ${esc(MEDIO_NAMES[medio] || medio)}`;
        return { fecha: r.fecha, html: `<tr style="background:#f6fbf6">
            <td>${formatTime(r.fecha)}</td>
            <td>${esc(r.cliente_nombre)}</td>
            <td style="text-align:center">—</td>
            <td style="font-weight:700;color:#2e7d32">${formatCurrency(r.monto)}</td>
            <td><span class="medio-chip">${medioTxt}</span></td>
            <td><span class="estado-badge completada" style="background:#e8f5e9;color:#2e7d32">Cobro de deuda</span></td>
            <td></td>
          </tr>` };
      })).sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));

      const tbody = ge('ventas-tbody');
      if (!filas.length) {
        tbody.innerHTML = `<tr><td colspan="7"><div class="dash-empty"><div class="dash-empty-icon">🛒</div><div>No hay ventas en este turno todavía</div></div></td></tr>`;
      } else {
        tbody.innerHTML = filas.map(f => f.html).join('');
        tbody.querySelectorAll('tr[data-venta-id]').forEach(tr => {
          tr.addEventListener('click', () => openDetailPanel(tr.dataset.ventaId));
        });
      }

      ge('ventas-count-badge').textContent = ventas.filter(v => v.estado === 'completada').length;
      updateSummaryBar(sesion);
      updatePedidosBadge();
    };

    // Labels para medios que no son filas configurables en medios_cobro
    const MEDIO_LABEL_FALLBACK = {
      cuenta_corriente: { nombre: 'Cta. Cte', icon: '📒' },
      tarjeta:          { nombre: 'Tarjeta', icon: '💳' },
      transferencia:    { nombre: 'Transferencia', icon: '🏦' },
    };

    const updateSummaryBar = (sesion) => {
      const set = (id, v) => { const el = ge(id); if (el) el.textContent = formatCurrency(v); };
      const cont = ge('pos-summary-medios');
      if (!sesion) {
        set('sum-total', 0);
        if (cont) cont.innerHTML = '';
        return;
      }

      set('sum-total', getTotalVentasSesion(sesion.id));

      if (!cont) return;
      const totPagos = {};
      try {
        window.SGA_DB.query(
          `SELECT vp.medio, SUM(vp.monto) AS total
           FROM ventas v JOIN venta_pagos vp ON vp.venta_id = v.id
           WHERE v.sesion_caja_id = ? AND v.estado = 'completada' AND vp.medio != 'saldo_favor'
           GROUP BY vp.medio`,
          [sesion.id]
        ).forEach(r => { totPagos[r.medio] = parseFloat(r.total) || 0; });
      } catch (e) { console.warn('updateSummaryBar totales:', e); }

      let labelsById = {};
      try {
        window.SGA_DB.query(`SELECT id, nombre, icono FROM medios_cobro`)
          .forEach(m => { labelsById[m.id] = { nombre: m.nombre, icon: m.icono || '' }; });
      } catch (e) {}

      cont.innerHTML = Object.keys(totPagos).map(medio => {
        const info = labelsById[medio] || MEDIO_LABEL_FALLBACK[medio] || { nombre: medio, icon: '' };
        return `
          <div class="sum-item">
            <span class="sum-label">${info.icon ? esc(info.icon) + ' ' : ''}${esc(info.nombre)}</span>
            <span class="sum-value">${formatCurrency(totPagos[medio])}</span>
          </div>`;
      }).join('');

      // Deuda vieja cobrada en el turno: se muestra APARTE, nunca dentro del Total turno
      // (que son las ventas del turno, cobradas o no).
      try {
        const cob = parseFloat(window.SGA_DB.query(
          `SELECT COALESCE(SUM(monto), 0) AS t FROM ingresos_caja WHERE sesion_caja_id = ? AND tipo = 'cobro_cliente'`,
          [sesion.id]
        )[0]?.t) || 0;
        if (cob > 0.001) {
          cont.innerHTML += `
          <div class="sum-item" style="border-left:1px solid #ddd;padding-left:14px" title="Deuda anterior cobrada en este turno. No forma parte del Total turno.">
            <span class="sum-label">Deuda cobrada (aparte)</span>
            <span class="sum-value">${formatCurrency(cob)}</span>
          </div>`;
        }
      } catch (e) { console.warn('updateSummaryBar cobranzas:', e); }
    };

    // ── DETAIL PANEL ───────────────────────────────────────────────
    const openDetailPanel = (ventaId) => {
      const venta = getVentaDetail(ventaId);
      if (!venta) return;

      const panel = ge('pos-detail-panel');
      const body  = ge('dp-body');
      const footer = ge('dp-footer');
      const titleEl = ge('dp-title');
      if (!panel || !body || !footer) return;

      if (titleEl) titleEl.textContent = `Venta · ${formatTime(venta.fecha)}`;

      const clienteNombre = venta.cliente_id
        ? (window.SGA_DB.query('SELECT nombre, apellido FROM clientes WHERE id = ?', [venta.cliente_id])[0] || {})
        : null;
      const usuarioInfo = getUsuarioInfo(venta.usuario_id);

      // Lo que el cliente entregó de más en este mismo cobro: deuda anterior saldada y/o vuelto
      // dejado a favor (ingresos_caja). No forma parte del total de la venta.
      let extraCobroHtml = '';
      try {
        const extras = window.SGA_DB.query(
          `SELECT tipo, medio, monto FROM ingresos_caja WHERE venta_id = ? AND tipo IN ('cobro_cliente','vuelto_a_favor')`,
          [venta.id]
        );
        if (extras.length) {
          const medioTxt = id => { const m = MEDIOS.find(x => x.id === (id || 'efectivo')); return m ? `${esc(m.icon)} ${esc(m.nombre)}` : esc(id || 'efectivo'); };
          extraCobroHtml = `
        <div class="dp-section">
          <div class="dp-section-label">Además, en este mismo cobro</div>
          ${extras.map(x => `<div class="dp-info-row"><span>${x.tipo === 'cobro_cliente' ? 'Deuda anterior saldada' : 'Vuelto dejado a favor'} · ${medioTxt(x.medio)}</span><strong>${formatCurrency(x.monto)}</strong></div>`).join('')}
          <div style="font-size:0.78em;color:#888;margin-top:4px">No forma parte del total de la venta.</div>
        </div>`;
        }
      } catch (e) { console.warn('detalle: ingresos de la venta', e); }

      body.innerHTML = `
        <div class="dp-section">
          <div class="dp-section-label">Información</div>
          <div class="dp-info-row"><span>Fecha</span><strong>${new Date(venta.fecha).toLocaleString('es-AR')}</strong></div>
          <div class="dp-info-row"><span>Vendedor</span><strong>${usuarioInfo?.nombre || '—'}</strong></div>
          <div class="dp-info-row"><span>Cliente</span><strong>${clienteNombre ? `${clienteNombre.nombre} ${clienteNombre.apellido||''}`.trim() : 'Sin cliente'}</strong></div>
        </div>

        <div class="dp-section">
          <div class="dp-section-label">Artículos</div>
          <table class="dp-items-table">
            ${(venta.items || []).map(i => `
              <tr>
                <td>${i.producto_nombre || i.nombre || '—'}</td>
                <td class="td-r">${i.cantidad} × ${formatCurrency(i.precio_unitario)}</td>
                <td class="td-r">${formatCurrency(i.subtotal)}</td>
              </tr>`).join('')}
          </table>
        </div>

        <div class="dp-section">
          <div class="dp-section-label">Pago</div>
          ${(venta.pagos || []).map(p => {
            const m = MEDIOS.find(x => x.id === p.medio);
            return `<div class="dp-info-row"><span>${m ? `${esc(m.icon)} ${esc(m.nombre)}` : esc(p.medio)}</span><strong>${formatCurrency(p.monto)}</strong></div>`;
          }).join('')}
        </div>
        ${extraCobroHtml}

        <div>
          <div class="dp-total-row"><span>Subtotal</span><span>${formatCurrency(venta.subtotal)}</span></div>
          ${(venta.descuento || 0) > 0 ? `<div class="dp-total-row" style="color:#e65100"><span>Descuento</span><span>-${formatCurrency(venta.descuento)}</span></div>` : ''}
          <div class="dp-total-row grand"><span>TOTAL</span><span>${formatCurrency(venta.total)}</span></div>
        </div>
      `;

      const canAnular = !window.ADMIN_MODE && window.SGA_Permisos.can('can_anular_venta') && venta.estado === 'completada';
      const canEditar = !window.ADMIN_MODE && window.SGA_Permisos.can('can_editar_venta') && venta.estado === 'completada';
      footer.innerHTML = `
        <button class="dp-btn" id="dp-btn-reimprimir">🖨️ Reimprimir</button>
        <button class="dp-btn danger" id="dp-btn-anular" ${canAnular ? '' : 'disabled'} title="${canAnular ? '' : 'Sin permiso o ya anulada'}">↩ Anular</button>
        <button class="dp-btn" id="dp-btn-editar" ${canEditar ? '' : 'disabled'} title="${canEditar ? '' : 'Editar venta'}">✏️ Editar</button>
      `;

      safeOn('dp-btn-reimprimir', 'click', () => {
        const ticketData = {
          ventaId: venta.id,
          fecha: venta.fecha,
          items: venta.items.map(i => ({ nombre: i.producto_nombre || '—', cantidad: i.cantidad, precioUnitario: i.precio_unitario, descuentoItem: 0 })),
          subtotal: venta.subtotal,
          descuentoTotal: venta.descuento,
          total: venta.total,
          pagos: venta.pagos,
          sucursal: getSucursalInfo(state.currentSucursal.id),
          usuario: usuarioInfo,
        };
        showModalTicket(ticketData);
      });

      if (canAnular) {
        safeOn('dp-btn-anular', 'click', () => {
          if (!confirm('¿Anular esta venta? Se restaurará el stock.')) return;
          const result = anularVenta(venta.id, 'Anulación manual');
          if (result.success) {
            // Subirla ya: mientras siga en 'pending' local, es una carrera
            // contra el proximo pull (ver la guarda en applyVentaFull).
            window.SGA_Sync?.pushPending?.();
            closeDetailPanel();
            checkSesion();
            loadDashboard();
          } else {
            alert('Error: ' + result.error);
          }
        });
      }

      if (canEditar) {
        safeOn('dp-btn-editar', 'click', () => {
          // Load sale into cart
          state.cart = venta.items.map(i => ({
            productoId: i.producto_id,
            nombre: i.producto_nombre || i.nombre,
            precioUnitario: i.precio_unitario,
            costoUnitario: i.costo_unitario || 0,
            cantidad: i.cantidad,
            descuentoItem: i.descuento_item || 0,
            comisionPct: i.comision_pct || 0,
          }));
          saveCart();
          // Update venta status to 'editando'
          window.SGA_DB.run('UPDATE ventas SET estado = ? WHERE id = ?', ['editando', venta.id]);
          // Set editing mode
          state.editingVentaId = venta.id;
          // Enter sale mode — retomar=true: cart already loaded, skip abandon check
          closeDetailPanel();
          enterSaleMode(true);
        });
      }

      panel.classList.add('open');
    };

    const closeDetailPanel = () => {
      ge('pos-detail-panel')?.classList.remove('open');
    };

    // ── TOAST NOTIFICATIONS ───────────────────────────────────────
    const showToast = (message, type = 'success') => {
      const toast = document.createElement('div');
      toast.className = `toast toast-${type}`;
      toast.style.cssText = `
        position: fixed; top: 20px; right: 20px; background: ${type === 'success' ? '#4CAF50' : '#f44336'}; color: white;
        padding: 12px 16px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.3);
        z-index: 1000; font-weight: 600; max-width: 300px; word-wrap: break-word;
        opacity: 0; transition: opacity 0.3s;
      `;
      toast.textContent = message;
      document.body.appendChild(toast);
      setTimeout(() => toast.style.opacity = '1', 10);
      setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
      }, 3000);
    };

    // ── MODALS ─────────────────────────────────────────────────────
    const showModal  = id => ge(id)?.classList.remove('hidden');
    const hideModal  = id => ge(id)?.classList.add('hidden');

    const showModalApertura = () => {
      const inp  = ge('apertura-saldo-input');
      const hint = ge('apertura-saldo-hint');
      if (inp) {
        try {
          const rows = window.SGA_DB.query(
            `SELECT saldo_final_real FROM sesiones_caja
             WHERE sucursal_id = ? AND estado = 'cerrada'
             ORDER BY fecha_cierre DESC LIMIT 1`,
            [state.currentSucursal.id]
          );
          if (rows.length && rows[0].saldo_final_real != null) {
            inp.value    = parseFloat(rows[0].saldo_final_real) || 0;
            inp.readOnly = true;
            inp.style.background = '#f5f5f5';
            inp.style.color      = '#666';
            if (hint) hint.style.display = 'block';
          } else {
            inp.value    = 0;
            inp.readOnly = false;
            inp.style.background = '';
            inp.style.color      = '';
            if (hint) hint.style.display = 'none';
          }
        } catch (e) {
          inp.value = 0;
        }
      }
      showModal('modal-apertura');
      if (!inp?.readOnly) setTimeout(() => inp?.focus(), 80);
    };

    // Ultimo ticket mostrado: es el que imprime el boton "Imprimir ticket" (sea una venta recien
    // confirmada o una reimpresion desde el detalle de una venta).
    let ultimoTicket = null;

    const showModalTicket = (ticketData) => {
      ultimoTicket = ticketData;
      const suc = ticketData.sucursal || {};
      ge('ticket-content').innerHTML = `
        <div class="ticket-center"><strong>${suc.nombre || 'Sistema Kalulu'}</strong><br>
          <small>${suc.direccion || ''}</small></div>
        <hr class="ticket-hr">
        <div style="font-size:0.82em">
          ${new Date(ticketData.fecha).toLocaleString('es-AR')}<br>
          Vendedor: ${ticketData.usuario?.nombre || '—'}
          ${ticketData.cliente ? `<br>Cliente: ${ticketData.cliente.nombre}` : ''}
        </div>
        <hr class="ticket-hr">
        <table class="ticket-tbl">
          ${ticketData.items.map(i => {
            const sub = i.cantidad * i.precioUnitario - (i.descuentoItem || 0);
            return `<tr><td>${i.nombre}</td><td class="tr">${i.cantidad}×${formatCurrency(i.precioUnitario)}</td><td class="tr">${formatCurrency(sub)}</td></tr>`;
          }).join('')}
        </table>
        <hr class="ticket-hr">
        <div class="ticket-trow"><span>Subtotal</span><span>${formatCurrency(ticketData.subtotal)}</span></div>
        ${ticketData.descuentoTotal > 0 ? `<div class="ticket-trow"><span>Descuento</span><span>-${formatCurrency(ticketData.descuentoTotal)}</span></div>` : ''}
        <div class="ticket-trow ticket-grand"><span>TOTAL</span><span>${formatCurrency(ticketData.total)}</span></div>
        <hr class="ticket-hr">
        ${ticketData.pagos.map(p => { const m = MEDIOS.find(x => x.id === p.medio); return `<div class="ticket-trow"><span>${m ? `${esc(m.icon)} ${esc(m.nombre)}` : esc(p.medio)}</span><span>${formatCurrency(p.monto)}</span></div>`; }).join('')}
        ${ticketData.deudaCobrada > 0.005 ? `<div class="ticket-trow"><span>Cobranza de deuda anterior</span><span>${formatCurrency(ticketData.deudaCobrada)}</span></div>` : ''}
        ${ticketData.vueltoAFavor > 0.005 ? `<div class="ticket-trow"><span>Vuelto dejado a favor</span><span>${formatCurrency(ticketData.vueltoAFavor)}</span></div>` : ''}
        <hr class="ticket-hr">
        <div class="ticket-center"><small>¡Gracias por su compra!</small></div>
      `;
      showModal('modal-ticket');
      setTimeout(() => ge('btn-ticket-nueva-venta')?.focus(), 80);
    };

    // Egresos de la sesion de caja abierta. Es la unica parte del wizard de
    // cierre que se usa desde el mostrador; el cierre en si se hace por
    // CAJAS > EFECTIVO > RECUENTO > CIERRE.
    const showModalEgresos = () => {
      const cont = ge('egresos-lista');
      if (!cont) return;

      if (!state.sesionActiva) {
        cont.innerHTML = '<p style="color:#aaa;text-align:center;padding:20px">No hay una caja abierta.</p>';
        showModal('modal-egresos');
        return;
      }

      const egresos = window.SGA_DB.query(
        `SELECT * FROM egresos_caja WHERE sesion_caja_id = ? ORDER BY fecha DESC`,
        [state.sesionActiva.id]
      );
      const total = egresos.reduce((s, e) => s + (parseFloat(e.monto) || 0), 0);

      cont.innerHTML = egresos.length
        ? `<table style="width:100%;font-size:0.9em;border-collapse:collapse">
             ${egresos.map(e => `
               <tr>
                 <td style="padding:7px 0;border-bottom:1px solid #f0f0f0">
                   ${formatTime(e.fecha)} — ${e.descripcion || ''}
                 </td>
                 <td style="text-align:right;font-weight:700;padding:7px 0;border-bottom:1px solid #f0f0f0;white-space:nowrap">
                   ${formatCurrency(e.monto)}
                 </td>
               </tr>`).join('')}
             <tr>
               <td style="padding:10px 0;font-weight:700">Total</td>
               <td style="text-align:right;font-weight:700;padding:10px 0;white-space:nowrap">${formatCurrency(total)}</td>
             </tr>
           </table>`
        : '<p style="color:#aaa;text-align:center;padding:20px">Sin egresos registrados en esta caja</p>';

      showModal('modal-egresos');
    };

    const showModalCierre = () => {
      if (!state.sesionActiva) return;
      const s = state.sesionActiva;

      // Medios activos desde DB
      let mediosActivos = [
        { id: 'efectivo', nombre: 'Efectivo', icon: '💵' },
        { id: 'mercadopago', nombre: 'Mercado Pago', icon: '📲' },
      ];
      try {
        const rows = window.SGA_DB.query(
          `SELECT id, nombre, icono FROM medios_cobro WHERE activo = 1 ORDER BY orden ASC, nombre ASC`
        );
        if (rows.length) mediosActivos = rows.map(m => ({ id: m.id, nombre: m.nombre, icon: m.icono || '' }));
      } catch(e) {}

      // Totales por medio desde venta_pagos (fuente de verdad)
      const totPagos = {};
      try {
        const pagos = window.SGA_DB.query(
          `SELECT vp.medio, SUM(vp.monto) AS total
           FROM ventas v
           JOIN venta_pagos vp ON vp.venta_id = v.id
           WHERE v.sesion_caja_id = ? AND v.estado = 'completada'
           GROUP BY vp.medio`,
          [s.id]
        );
        for (const p of pagos) totPagos[p.medio] = parseFloat(p.total) || 0;
      } catch(e) {}

      const totalEfectivo  = totPagos['efectivo'] || 0;
      const totalVentas    = Object.values(totPagos).reduce((sum, v) => sum + v, 0);
      const totalEgresos   = parseFloat(s.total_egresos) || 0;
      const saldoInicial   = parseFloat(s.saldo_inicial) || 0;
      const saldoEsperado  = saldoInicial + totalEfectivo - totalEgresos;

      // Resumen tab
      ge('ctab-resumen').innerHTML = `
        <div class="cierre-resumen-grid">
          <div class="crs-card"><div class="crs-card-label">Ventas totales</div><div class="crs-card-value">${formatCurrency(totalVentas)}</div></div>
          <div class="crs-card"><div class="crs-card-label">Saldo inicial</div><div class="crs-card-value">${formatCurrency(saldoInicial)}</div></div>
          <div class="crs-card"><div class="crs-card-label">Egresos</div><div class="crs-card-value">${formatCurrency(totalEgresos)}</div></div>
          <div class="crs-card"><div class="crs-card-label">Efectivo esperado</div><div class="crs-card-value">${formatCurrency(saldoEsperado)}</div></div>
        </div>`;

      // Medios tab — solo medios habilitados con actividad (o efectivo siempre)
      ge('ctab-medios').innerHTML = `
        ${mediosActivos.map(m => {
          const v = totPagos[m.id] || 0;
          return `<div class="ct-row"><span>${esc(m.icon)} ${esc(m.nombre)}</span><strong>${formatCurrency(v)}</strong></div>`;
        }).join('')}
        <div class="ct-row bold" style="border-top:1px solid #eee;margin-top:8px;padding-top:8px">
          <span>Total ventas</span><strong>${formatCurrency(totalVentas)}</strong>
        </div>`;

      // Recuento tab: billetes (saldoEsperado ya calculado arriba desde venta_pagos)
      ge('billetes-grid').innerHTML = DENOMINACIONES.map(d => `
        <div class="billet-lbl">$${d.toLocaleString('es-AR')}</div>
        <input type="number" class="billet-inp" data-denom="${d}" min="0" value="0">
        <div class="billet-x">×</div>
        <div class="billet-sub" data-denom-sub="${d}">$0</div>
      `).join('');
      ge('cierre-recuento-totals').innerHTML = `
        <div class="ct-row"><span>Efectivo esperado</span><strong>${formatCurrency(saldoEsperado)}</strong></div>
        <div class="ct-row bold"><span>Contado</span><strong id="cierre-contado">$0,00</strong></div>
        <div class="ct-row dif-pos" id="cierre-dif-row"><span>Diferencia</span><strong id="cierre-diferencia">$0,00</strong></div>`;

      // Egresos tab
      const egresos = window.SGA_DB.query(`SELECT * FROM egresos_caja WHERE sesion_caja_id = ? ORDER BY fecha DESC`, [state.sesionActiva.id]);
      ge('ctab-egresos').innerHTML = egresos.length
        ? `<table style="width:100%;font-size:0.9em;border-collapse:collapse">${egresos.map(e => `<tr><td style="padding:6px 0;border-bottom:1px solid #f0f0f0">${formatTime(e.fecha)} — ${e.descripcion || ''}</td><td style="text-align:right;font-weight:700;padding:6px 0">${formatCurrency(e.monto)}</td></tr>`).join('')}</table>`
        : `<p style="color:#aaa;text-align:center;padding:20px">Sin egresos registrados</p>`;

      showModal('modal-cierre');
      recalcBilletes(saldoEsperado);
    };

    const recalcBilletes = (saldoEsperado) => {
      let total = 0;
      const billetes = {};
      document.querySelectorAll('.billet-inp').forEach(inp => {
        const d = parseInt(inp.dataset.denom);
        const n = parseInt(inp.value) || 0;
        const sub = d * n;
        total += sub;
        billetes[d] = n;
        const subEl = document.querySelector(`[data-denom-sub="${d}"]`);
        if (subEl) subEl.textContent = formatCurrency(sub);
      });
      const dif = total - saldoEsperado;
      const contEl = ge('cierre-contado');
      const difEl  = ge('cierre-diferencia');
      const difRow = ge('cierre-dif-row');
      if (contEl) contEl.textContent = formatCurrency(total);
      if (difEl) difEl.textContent = formatCurrency(dif);
      if (difRow) difRow.className = `ct-row ${dif < 0 ? 'dif-neg' : 'dif-pos'}`;
      ge('billetes-json').value = JSON.stringify({ billetes, total });
    };

    const showModalPedidos = () => {
      if (!state.currentSucursal) return;
      const pedidos = getPedidosAbiertos(state.currentSucursal.id);
      const grid = ge('pedidos-grid');
      if (!grid) return;

      if (!pedidos.length) {
        grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;color:#aaa">No hay pedidos abiertos</div>`;
      } else {
        grid.innerHTML = pedidos.map(p => {
          const items = Array.isArray(p.items) ? p.items : [];
          return `<div class="pedido-card">
            <div class="pedido-card-name">${p.nombre || 'Pedido sin nombre'}</div>
            <div class="pedido-card-meta">${items.length} artículos · ${formatTime(p.fecha)}</div>
            <div class="pedido-card-total">${formatCurrency(p.total)}</div>
            <div class="pedido-card-btns">
              <button class="pedido-btn retomar" data-id="${p.id}">Retomar</button>
              <button class="pedido-btn eliminar" data-id="${p.id}">Eliminar</button>
            </div>
          </div>`;
        }).join('');

        grid.querySelectorAll('.pedido-btn.retomar').forEach(btn => {
          btn.addEventListener('click', () => {
            const pedido = retomarPedido(btn.dataset.id);
            if (!pedido) return;
            state.cart = pedido.items;
            eliminarPedidoAbierto(btn.dataset.id);
            hideModal('modal-pedidos');
            enterSaleMode(true); // retomar=true: cart already loaded, skip abandon check
          });
        });
        grid.querySelectorAll('.pedido-btn.eliminar').forEach(btn => {
          btn.addEventListener('click', () => {
            if (!confirm('¿Eliminar este pedido?')) return;
            eliminarPedidoAbierto(btn.dataset.id);
            showModalPedidos();
            updatePedidosBadge();
          });
        });
      }

      showModal('modal-pedidos');
    };

    // ── DEVOLUCIÓN MULTI-STEP ───────────────────────────────────────
    let devState = { step: 1, ventas: [], venta: null, itemsMap: {}, motivo: null, reintegroTipo: null };

    const devBody   = () => ge('dev-modal-body');
    const devFooter = () => ge('dev-modal-footer');
    const devTitle  = () => ge('dev-modal-title');

    const devRenderFooter = (btnsPrimary, btnsSecondary = '') => {
      const f = devFooter();
      if (f) f.innerHTML = `<div style="display:flex;gap:8px;justify-content:flex-end;width:100%">${btnsSecondary}<button class="mbtn mbtn-secondary" id="btn-dev-cancel-step">Cancelar</button>${btnsPrimary}</div>`;
      ge('btn-dev-cancel-step')?.addEventListener('click', () => hideModal('modal-devolucion'));
    };

    // expandido=false → últimos 90 días; expandido=true → todo el historial
    const devSearchVentas = (q, expandido) => {
      if (!q || q.length < 2 || !state.currentSucursal) return [];
      const like = `%${q}%`;
      const likeNombre = `%${window.SGA_Utils.sinTildes(q)}%`;
      // El buscador dice "codigo de barras" y de verdad acepta uno, asi que
      // tiene que tolerar las mismas diferencias de ceros que el resto del
      // sistema: un EAN-8 puede llegar expandido a EAN-13 y un UPC-A guardado
      // desde un Excel numerico perdio su cero inicial (ver buscador_productos).
      const codVariantes = Buscador.variantesCodigo(q);
      const codPh = codVariantes.length ? codVariantes.map(() => '?').join(',') : "''";
      const dateFilter = expandido ? '' : `AND v.fecha >= date('now', '-90 days')`;
      try {
        return window.SGA_DB.query(`
          SELECT DISTINCT v.id, v.fecha, v.total, v.estado,
            COALESCE(c.nombre || ' ' || COALESCE(c.apellido,''), 'Sin cliente') AS cliente_nombre,
            v.cliente_id
          FROM ventas v
          LEFT JOIN clientes c ON c.id = v.cliente_id
          LEFT JOIN venta_items vi ON vi.venta_id = v.id
          LEFT JOIN productos p ON p.id = vi.producto_id
          LEFT JOIN codigos_barras cb ON cb.producto_id = p.id
          WHERE v.sucursal_id = ? AND v.estado = 'completada'
            ${dateFilter}
            AND (
              sin_tildes(COALESCE(c.nombre,'') || ' ' || COALESCE(c.apellido,'')) LIKE ?
              OR sin_tildes(p.nombre) LIKE ?
              OR cb.codigo IN (${codPh})
              OR LOWER(v.id) LIKE LOWER(?)
            )
          ORDER BY v.fecha DESC LIMIT 40
        `, [state.currentSucursal.id, likeNombre, likeNombre, ...codVariantes, like]);
      } catch (e) { console.warn('devSearchVentas:', e); return []; }
    };

    // STEP 1 — Search
    const devStep1 = () => {
      devState.step = 1;
      if (devTitle()) devTitle().textContent = '↩ Devolución — Buscar venta';
      const b = devBody();
      if (!b) return;
      let expandido = false;

      b.innerHTML = `
        <div class="fg">
          <label>Buscar por cliente, producto, código de barras o ID de venta</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="dev-search-input" class="fi" placeholder="Nombre, producto, código o ID...">
            <button class="mbtn mbtn-secondary" id="btn-dev-buscar">Buscar</button>
          </div>
          <div id="dev-scope-label" style="font-size:11px;color:#999;margin-top:4px">
            📅 Buscando en los últimos 90 días ·
            <span id="btn-dev-expandir" style="color:#667eea;cursor:pointer;text-decoration:underline">Ampliar a todo el historial</span>
          </div>
        </div>
        <div id="dev-results" style="margin-top:10px;max-height:280px;overflow-y:auto"></div>`;
      devRenderFooter('');

      const renderResults = (results) => {
        const el = ge('dev-results');
        if (!el) return;
        if (!results.length) {
          el.innerHTML = `<p style="color:#888;font-size:13px">Sin resultados${expandido ? '' : ' en los últimos 90 días'}</p>`;
          return;
        }
        el.innerHTML = results.map(v => `
          <div class="dev-venta-row" data-id="${v.id}" style="padding:10px 12px;border:1px solid #e0e0e0;border-radius:6px;margin-bottom:6px;cursor:pointer;font-size:13px">
            <strong>${formatTime(v.fecha)}</strong> · ${v.cliente_nombre}
            <span style="float:right;font-weight:700;color:#667eea">${formatCurrency(v.total)}</span>
            <div style="color:#aaa;font-size:11px;margin-top:2px">ID: …${v.id.slice(-8)}</div>
          </div>`).join('');
        el.querySelectorAll('.dev-venta-row').forEach(row => {
          row.addEventListener('mouseenter', () => row.style.background = '#f0f4ff');
          row.addEventListener('mouseleave', () => row.style.background = '');
          row.addEventListener('click', () => {
            devState.venta = results.find(v => v.id === row.dataset.id) || null;
            if (devState.venta) devStep2();
          });
        });
      };

      const doSearch = () => {
        const q = ge('dev-search-input')?.value.trim() || '';
        renderResults(devSearchVentas(q, expandido));
      };

      ge('btn-dev-expandir')?.addEventListener('click', () => {
        expandido = true;
        const lbl = ge('dev-scope-label');
        if (lbl) lbl.innerHTML = '🗂️ Buscando en <strong>todo el historial</strong>';
        doSearch();
      });
      ge('btn-dev-buscar')?.addEventListener('click', doSearch);
      ge('dev-search-input')?.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
      setTimeout(() => ge('dev-search-input')?.focus(), 80);
    };

    // STEP 2 — Select items
    const devStep2 = () => {
      devState.step = 2;
      const v = devState.venta;
      if (!v) return;
      if (devTitle()) devTitle().textContent = '↩ Devolución — Seleccionar artículos';

      let items = [];
      try {
        items = window.SGA_DB.query(`
          SELECT vi.producto_id, vi.cantidad, vi.precio_unitario,
            COALESCE(p.nombre, '—') AS nombre
          FROM venta_items vi
          LEFT JOIN productos p ON p.id = vi.producto_id
          WHERE vi.venta_id = ?
        `, [v.id]);
      } catch (e) { console.warn('devStep2:', e); }

      // Init itemsMap with 0 quantities
      devState.itemsMap = {};
      items.forEach(i => { devState.itemsMap[i.producto_id] = { origCantidad: i.cantidad, devuelta: 0, precio: i.precio_unitario, nombre: i.nombre }; });

      const b = devBody();
      if (!b) return;
      b.innerHTML = `
        <p style="margin:0 0 10px;font-size:13px;color:#555">
          <strong>${v.cliente_nombre}</strong> · ${formatTime(v.fecha)} · ${formatCurrency(v.total)}
        </p>
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead>
            <tr>
              <th style="text-align:left;padding:6px;border-bottom:1px solid #eee">Artículo</th>
              <th style="text-align:center;padding:6px;border-bottom:1px solid #eee">Compró</th>
              <th style="text-align:center;padding:6px;border-bottom:1px solid #eee">Devuelve</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(i => `
              <tr>
                <td style="padding:6px;border-bottom:1px solid #f5f5f5">${i.nombre}</td>
                <td style="text-align:center;padding:6px;border-bottom:1px solid #f5f5f5">${i.cantidad}</td>
                <td style="text-align:center;padding:6px;border-bottom:1px solid #f5f5f5">
                  <input type="number" class="dev-qty-input fi" data-pid="${i.producto_id}"
                    min="0" max="${i.cantidad}" step="1" value="0"
                    style="width:70px;text-align:center;padding:4px 6px">
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
        <p id="dev-items-error" style="color:#f44336;font-size:13px;margin:8px 0 0;display:none">Seleccioná al menos un artículo con cantidad mayor a 0.</p>`;

      devRenderFooter(`<button class="mbtn mbtn-primary" id="btn-dev-next2">Siguiente →</button>`,
        `<button class="mbtn mbtn-secondary" id="btn-dev-back1">← Volver</button>`);

      ge('btn-dev-back1')?.addEventListener('click', devStep1);
      ge('btn-dev-next2')?.addEventListener('click', () => {
        // Read qty inputs
        let anySelected = false;
        b.querySelectorAll('.dev-qty-input').forEach(inp => {
          const pid = inp.dataset.pid;
          const qty = Math.min(parseFloat(inp.value) || 0, devState.itemsMap[pid]?.origCantidad || 0);
          devState.itemsMap[pid].devuelta = qty;
          if (qty > 0) anySelected = true;
        });
        const errEl = ge('dev-items-error');
        if (!anySelected) { if (errEl) errEl.style.display = 'block'; return; }
        if (errEl) errEl.style.display = 'none';
        devStep3();
      });
    };

    // STEP 3 — Reason
    const devStep3 = () => {
      devState.step = 3;
      if (devTitle()) devTitle().textContent = '↩ Devolución — Motivo';
      const b = devBody();
      if (!b) return;
      b.innerHTML = `
        <p style="margin:0 0 12px;font-size:13px;color:#555">¿Por qué se devuelven los artículos?</p>
        <div style="display:flex;flex-direction:column;gap:10px">
          <label style="display:flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid #e0e0e0;border-radius:6px;cursor:pointer;font-size:14px">
            <input type="radio" name="dev-motivo" value="no_queria"> El cliente no lo quería
          </label>
          <label style="display:flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid #e0e0e0;border-radius:6px;cursor:pointer;font-size:14px">
            <input type="radio" name="dev-motivo" value="vencido"> Producto vencido
          </label>
          <label style="display:flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid #e0e0e0;border-radius:6px;cursor:pointer;font-size:14px">
            <input type="radio" name="dev-motivo" value="defectuoso"> Producto roto / defectuoso
          </label>
        </div>
        <p id="dev-motivo-error" style="color:#f44336;font-size:13px;margin:8px 0 0;display:none">Seleccioná un motivo.</p>`;

      devRenderFooter(`<button class="mbtn mbtn-primary" id="btn-dev-next3">Siguiente →</button>`,
        `<button class="mbtn mbtn-secondary" id="btn-dev-back2">← Volver</button>`);

      ge('btn-dev-back2')?.addEventListener('click', devStep2);
      ge('btn-dev-next3')?.addEventListener('click', () => {
        const sel = b.querySelector('input[name="dev-motivo"]:checked');
        const errEl = ge('dev-motivo-error');
        if (!sel) { if (errEl) errEl.style.display = 'block'; return; }
        if (errEl) errEl.style.display = 'none';
        devState.motivo = sel.value;
        // Antes esto se saltaba entero si la venta no tenia cliente -- el caso de la
        // inmensa mayoria de ventas de mostrador -- y a la cajera nunca se le preguntaba
        // el reintegro: la plata que salia de la caja quedaba sin registrar (bug real,
        // 22/9/2026: una devolucion en efectivo nunca aparecio en egresos_caja y la
        // caja cerro con un faltante). Ahora SIEMPRE se pregunta.
        devStep4();
      });
    };

    // STEP 4 — Reintegro method
    const devStep4 = () => {
      devState.step = 4;
      if (devTitle()) devTitle().textContent = '↩ Devolución — Reintegro';
      const b = devBody();
      if (!b) return;

      // Mismos medios activos que el resto del POS (medios_cobro, 100% dinámicos —
      // antes esta lista era fija y un medio custom, ej. "Link de Pago", no aparecía
      // como opción de reintegro). "Saldo a favor" es aparte: solo tiene sentido si
      // la venta tiene un cliente asociado.
      const opciones = MEDIOS.map(m => ({ value: m.id, label: `Reintegrar por ${m.nombre}` }));
      if (devState.venta?.cliente_id) {
        opciones.unshift({ value: 'saldo_favor', label: 'Aplicar como saldo a favor del cliente' });
      }

      b.innerHTML = `
        <p style="margin:0 0 12px;font-size:13px;color:#555">¿Cómo se reintegra el monto al cliente?</p>
        <div style="display:flex;flex-direction:column;gap:10px">
          ${opciones.map(o => `
          <label style="display:flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid #e0e0e0;border-radius:6px;cursor:pointer;font-size:14px">
            <input type="radio" name="dev-reintegro" value="${esc(o.value)}"> ${esc(o.label)}
          </label>`).join('')}
        </div>
        <p id="dev-reintegro-error" style="color:#f44336;font-size:13px;margin:8px 0 0;display:none">Seleccioná un método.</p>`;

      devRenderFooter(`<button class="mbtn mbtn-primary" id="btn-dev-next4">Siguiente →</button>`,
        `<button class="mbtn mbtn-secondary" id="btn-dev-back3">← Volver</button>`);

      ge('btn-dev-back3')?.addEventListener('click', devStep3);
      ge('btn-dev-next4')?.addEventListener('click', () => {
        const sel = b.querySelector('input[name="dev-reintegro"]:checked');
        const errEl = ge('dev-reintegro-error');
        if (!sel) { if (errEl) errEl.style.display = 'block'; return; }
        if (errEl) errEl.style.display = 'none';
        devState.reintegroTipo = sel.value;
        devStep5();
      });
    };

    // STEP 5 — Confirm & process
    const devStep5 = () => {
      devState.step = 5;
      if (devTitle()) devTitle().textContent = '↩ Devolución — Confirmar';
      const b = devBody();
      if (!b) return;

      const selectedItems = Object.entries(devState.itemsMap)
        .filter(([, d]) => d.devuelta > 0)
        .map(([pid, d]) => ({ productoId: pid, cantidad: d.devuelta, precio: d.precio, nombre: d.nombre }));

      const totalDev = selectedItems.reduce((s, i) => s + i.cantidad * i.precio, 0);

      const MOTIVO_LABEL = { no_queria: 'El cliente no lo quería', vencido: 'Producto vencido', defectuoso: 'Producto roto / defectuoso' };
      const REINTEGRO_LABEL = { saldo_favor: 'Saldo a favor', ...Object.fromEntries(MEDIOS.map(m => [m.id, m.nombre])) };

      b.innerHTML = `
        <div style="background:#f8f9fa;border-radius:8px;padding:14px;margin-bottom:12px">
          <div style="display:flex;justify-content:space-between;padding:4px 0;font-size:13px">
            <span style="color:#888">Venta</span><strong>${devState.venta?.id?.slice(-8)}</strong>
          </div>
          <div style="display:flex;justify-content:space-between;padding:4px 0;font-size:13px">
            <span style="color:#888">Cliente</span><strong>${devState.venta?.cliente_nombre || 'Sin cliente'}</strong>
          </div>
          <div style="display:flex;justify-content:space-between;padding:4px 0;font-size:13px">
            <span style="color:#888">Motivo</span><strong>${MOTIVO_LABEL[devState.motivo] || devState.motivo}</strong>
          </div>
          ${devState.reintegroTipo ? `<div style="display:flex;justify-content:space-between;padding:4px 0;font-size:13px">
            <span style="color:#888">Reintegro</span><strong>${REINTEGRO_LABEL[devState.reintegroTipo] || devState.reintegroTipo}</strong>
          </div>` : ''}
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:12px">
          <thead><tr>
            <th style="text-align:left;padding:6px;border-bottom:1px solid #eee">Artículo</th>
            <th style="text-align:center;padding:6px;border-bottom:1px solid #eee">Cant.</th>
            <th style="text-align:right;padding:6px;border-bottom:1px solid #eee">Subtotal</th>
          </tr></thead>
          <tbody>
            ${selectedItems.map(i => `
              <tr>
                <td style="padding:5px 6px;border-bottom:1px solid #f5f5f5">${i.nombre}</td>
                <td style="text-align:center;padding:5px 6px;border-bottom:1px solid #f5f5f5">${i.cantidad}</td>
                <td style="text-align:right;padding:5px 6px;border-bottom:1px solid #f5f5f5">${formatCurrency(i.cantidad * i.precio)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
        <div style="display:flex;justify-content:space-between;font-weight:700;font-size:14px;padding:6px 0;border-top:2px solid #eee">
          <span>Total a reintegrar</span><span style="color:#667eea">${formatCurrency(totalDev)}</span>
        </div>
        ${devState.motivo !== 'no_queria' ? `<p style="margin-top:10px;padding:8px 10px;background:#fff8e1;border-radius:6px;font-size:12px;color:#795548">
          ⚠️ El ajuste de merma quedará pendiente de aprobación del encargado.
        </p>` : ''}`;

      devRenderFooter(`<button class="mbtn mbtn-danger" id="btn-dev-confirmar">Confirmar devolución</button>`,
        `<button class="mbtn mbtn-secondary" id="btn-dev-back4">← Volver</button>`);

      ge('btn-dev-back4')?.addEventListener('click', devStep4);
      ge('btn-dev-confirmar')?.addEventListener('click', () => {
        const result = registrarDevolucion(
          devState.venta.id,
          selectedItems,
          devState.motivo,
          devState.reintegroTipo,
          state.sesionActiva
        );
        if (result.success) {
          hideModal('modal-devolucion');
          loadDashboard();
        } else {
          alert('Error al registrar devolución: ' + result.error);
        }
      });
    };

    const showModalDevolucion = () => {
      devState = { step: 1, ventas: [], venta: null, itemsMap: {}, motivo: null, reintegroTipo: null };
      showModal('modal-devolucion');
      devStep1();
    };

    const showDescModal = (idx) => {
      state.descItemIdx = idx;
      state.descTipo = 'monto';
      const item = state.cart[idx];
      if (!item) return;
      ge('desc-item-name').textContent = item.nombre;
      ge('desc-amount-input').value = item.descuentoItem || '';
      ge('desc-input-label').textContent = 'Descuento ($)';
      ge('btn-desc-pct').classList.remove('active');
      ge('btn-desc-monto').classList.add('active');
      showModal('modal-desc');
      setTimeout(() => ge('desc-amount-input')?.focus(), 80);
    };

    const showDescTotalModal = () => {
      state.descTipoTotal = 'monto';
      const sub = getCartSubtotal();
      const descSubEl = ge('desc-total-subtotal');
      if (descSubEl) descSubEl.textContent = formatCurrency(sub);
      const labelEl = ge('desc-total-label');
      if (labelEl) labelEl.textContent = 'Descuento ($)';
      const inp = ge('desc-total-input');
      if (inp) inp.value = state.descuentoTotal > 0 ? state.descuentoTotal : '';
      ge('btn-desc-total-monto')?.classList.add('active');
      ge('btn-desc-total-pct')?.classList.remove('active');
      showModal('modal-desc-total');
      setTimeout(() => ge('desc-total-input')?.focus(), 80);
    };

    // ── CIERRE TAB SWITCHING ────────────────────────────────────────
    document.querySelectorAll('.ctab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.ctab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.ctab-content').forEach(c => c.classList.remove('active'));
        tab.classList.add('active');
        const target = ge(`ctab-${tab.dataset.ctab}`);
        if (target) target.classList.add('active');
      });
    });

    // ── NAVIGATION GUARD ───────────────────────────────────────────
    // CASE 1: Controlled navigation away while in sale mode with items

    // targetHash: hash to navigate to after pause/discard (sidebar nav)
    // onConfirm: optional callback used instead of hash navigation (← Volver / ESC)
    const showNavBlockModal = (targetHash, onConfirm) => {
      const modal = ge('modal-nav-block');
      if (!modal) return;
      const n = state.cart.length;
      const total = getCartTotal();
      const sumEl = ge('nav-block-summary');
      if (sumEl) sumEl.textContent = `${n} artículo${n !== 1 ? 's' : ''} — ${formatCurrency(total)}`;
      modal.classList.remove('hidden');

      const doNavigate = onConfirm || (() => {
        enterDashboard();
        window.location.hash = targetHash;
      });

      ge('btn-nav-pausar').onclick = () => {
        const result = pausarVenta({
          items: state.cart,
          sucursalId: state.currentSucursal.id,
          usuarioId: state.currentUser.id,
          cliente: state.clienteId ? { id: state.clienteId } : null,
          totales: { total: getCartTotal() },
          nombre: '',
        });
        if (result.success) {
          state.cart = [];
          state.descuentoTotal = 0;
          saveCart();
          clearCliente();
          modal.classList.add('hidden');
          showToast('Venta pausada — retomala desde Pedidos');
          doNavigate();
        } else {
          alert('Error al pausar: ' + result.error);
        }
      };

      ge('btn-nav-descartar').onclick = () => {
        if (!confirm('¿Seguro que querés descartar la venta en curso?')) return;
        state.cart = [];
        state.descuentoTotal = 0;
        saveCart();
        clearCliente();
        modal.classList.add('hidden');
        doNavigate();
      };

      ge('btn-nav-seguir').onclick = () => {
        modal.classList.add('hidden');
      };
    };

    // CASE 2: Uncontrolled exit recovery — show banner if orphaned cart found on init

    const showRecoverBanner = () => {
      const banner = ge('pos-recover-banner');
      if (!banner || !state.cart.length) return;
      const n = state.cart.length;
      const total = getCartTotal();
      const lbl = ge('pos-recover-label');
      if (lbl) lbl.textContent = `${n} artículo${n !== 1 ? 's' : ''} — ${formatCurrency(total)} total`;
      banner.style.display = 'flex';

      ge('btn-recover-retomar').onclick = () => {
        banner.style.display = 'none';
        enterSaleMode(true); // retomar=true: keep existing cart, skip abandon check
      };

      ge('btn-recover-descartar').onclick = () => {
        if (!confirm('¿Seguro que querés descartar la venta sin finalizar?')) return;
        state.cart = [];
        state.descuentoTotal = 0;
        saveCart();
        banner.style.display = 'none';
      };
    };

    // ── EVENT LISTENERS ────────────────────────────────────────────

    // Register navigation-blocked listener (replace previous instance if re-init)
    if (window._posNavBlockedHandler) {
      window.removeEventListener('navigation-blocked', window._posNavBlockedHandler);
    }
    window._posNavBlockedHandler = (e) => showNavBlockModal(e.detail.targetHash);
    window.addEventListener('navigation-blocked', window._posNavBlockedHandler);

    // Header buttons
    safeOn('btn-nueva-venta', 'click', enterSaleMode);
    safeOn('btn-pedidos-header', 'click', showModalPedidos);
    safeOn('btn-devolucion-header', 'click', showModalDevolucion);
    safeOn('btn-egresos-header', 'click', showModalEgresos);
    safeOn('btn-egresos-close',  'click', () => hideModal('modal-egresos'));
    safeOn('btn-egresos-cerrar', 'click', () => hideModal('modal-egresos'));
    // Sale mode: back button
    safeOn('btn-volver-dashboard', 'click', () => {
      if (state.editingVentaId) {
        if (!confirm('¿Cancelar edición? La venta volverá a su estado original.')) return;
        window.SGA_DB.run('UPDATE ventas SET estado = ? WHERE id = ?', ['completada', state.editingVentaId]);
        state.editingVentaId = null;
        enterDashboard();
        return;
      }
      if (state.cart.length > 0) {
        showNavBlockModal(null, () => enterDashboard());
        return;
      }
      enterDashboard();
    });

    // Detail panel close
    safeOn('btn-close-detail', 'click', closeDetailPanel);

    // Apertura confirm
    safeOn('btn-apertura-confirm', 'click', () => {
      const saldo = parseFloat(ge('apertura-saldo-input')?.value) || 0;
      const result = abrirCaja(state.currentSucursal.id, state.currentUser.id, saldo);
      if (result.success) {
        state.sesionActiva = window.SGA_Caja.getSesionActiva(state.currentSucursal.id);
        hideModal('modal-apertura');
        updateHeaderStatus();
        loadDashboard();
        window.SGA_Sync?.pushPending?.();
      } else {
        alert('Error: ' + result.error);
      }
    });

    safeOn('apertura-saldo-input', 'keydown', e => {
      if (e.key === 'Enter') ge('btn-apertura-confirm')?.click();
    });

    // Ticket
    // Se imprime SOLO el ticket (documento aislado en un iframe oculto), nunca la pantalla.
    safeOn('btn-ticket-imprimir', 'click', () => {
      if (!ultimoTicket) return;
      Impresion.imprimirTicket(ultimoTicket);
    });
    safeOn('btn-ticket-close',   'click', finalizeSaleAndGoDashboard);
    safeOn('btn-ticket-volver',  'click', finalizeAndNewSale);
    safeOn('btn-ticket-confirmar','click', finalizeSaleAndGoDashboard);

    // Cierre
    safeOn('btn-cierre-close',  'click', () => hideModal('modal-cierre'));
    safeOn('btn-cierre-cancel', 'click', () => hideModal('modal-cierre'));
    safeOn('btn-cierre-confirm', 'click', () => {
      const billJson  = JSON.parse(ge('billetes-json')?.value || '{}');
      const saldoReal = billJson.total || 0;
      const sesionId  = state.sesionActiva.id;
      const result    = cerrarCaja(sesionId, saldoReal, billJson.billetes || {});
      if (result.success) {
        // Signal caja module to show post-close summary when navigating there
        sessionStorage.setItem('caja_just_closed', sesionId);
        state.sesionActiva = null;
        hideModal('modal-cierre');
        updateHeaderStatus();
        window.SGA_Sync?.pushPending?.();
        window.location.hash = '#caja/efectivo';
      } else {
        alert('Error: ' + result.error);
      }
    });

    // Billetes live calculation
    _docInput = e => {
      if (e.target.classList.contains('billet-inp') && state.sesionActiva) {
        const s = state.sesionActiva;
        const saldoEsperado = (s.saldo_inicial || 0) + (s.total_efectivo || 0) - (s.total_egresos || 0);
        recalcBilletes(saldoEsperado);
      }
    };
    document.addEventListener('input', _docInput);

    // Pedidos
    safeOn('btn-pedidos-close', 'click', () => hideModal('modal-pedidos'));

    // Pausar venta
    safeOn('btn-pausar-venta', 'click', () => {
      if (!state.cart.length) return;
      const nombre = prompt('Nombre para el pedido (opcional):') || '';
      const result = pausarVenta({
        items: state.cart,
        sucursalId: state.currentSucursal.id,
        usuarioId: state.currentUser.id,
        cliente: state.clienteId ? { id: state.clienteId } : null,
        totales: { total: getCartTotal() },
        nombre,
      });
      if (result.success) {
        state.cart = [];
        state.descuentoTotal = 0;
        saveCart();
        clearCliente();
        enterDashboard();
      }
    });

    // Product search input
    const searchInput = ge('pos-search-input');
    let searchTimeout = null;
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimeout);
        const q = searchInput.value.trim();
        const dd = ge('pos-search-dropdown');
        if (q.length < 2) { if (dd) dd.style.display = 'none'; return; }

        searchTimeout = setTimeout(() => {
          const results = searchProductos(q);
          if (!dd) return;
          if (!results.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = results.map(p => `
            <div class="sri" data-id="${p.id}">
              <div class="sri-left">
                <div class="sri-nombre">${p.nombre}</div>
                ${p.codigo ? `<div class="sri-codigo">${p.codigo}</div>` : ''}
              </div>
              <div class="sri-right">
                <div class="sri-precio">${formatCurrency(p.precio_venta)}</div>
                ${stockBadge(p)}
              </div>
            </div>`).join('');
          dd.style.display = 'block';
          lastSearchResults = results;
          searchHlIdx = -1;
          dd.querySelectorAll('.sri').forEach(el => {
            el.addEventListener('click', () => {
              const p = results.find(x => x.id === el.dataset.id);
              if (p) addToCart(p);
            });
          });
        }, 180);
      });

      searchInput.addEventListener('keydown', e => {
        const dd = ge('pos-search-dropdown');
        const sriItems = dd ? dd.querySelectorAll('.sri') : [];

        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!sriItems.length) return;
          searchHlIdx = Math.min(searchHlIdx + 1, sriItems.length - 1);
          sriItems.forEach((el, i) => el.classList.toggle('highlighted', i === searchHlIdx));
          if (sriItems[searchHlIdx]) sriItems[searchHlIdx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          searchHlIdx = Math.max(searchHlIdx - 1, -1);
          sriItems.forEach((el, i) => el.classList.toggle('highlighted', i === searchHlIdx));
          if (sriItems[searchHlIdx]) sriItems[searchHlIdx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          // If item is highlighted, select it
          if (searchHlIdx >= 0 && lastSearchResults[searchHlIdx]) {
            addToCart(lastSearchResults[searchHlIdx]);
            searchHlIdx = -1;
            return;
          }
          const q = searchInput.value.trim();
          if (!q) return;
          const byBarcode = getProductoByBarcode(q);
          if (byBarcode) { addToCart(byBarcode); return; }
          const byName = searchProductos(q);
          if (byName.length === 1) { addToCart(byName[0]); return; }
          if (byName.length > 1 && dd) dd.style.display = dd.style.display === 'none' ? 'block' : dd.style.display;
        }
        if (e.key === 'Escape') {
          if (dd && dd.style.display !== 'none') {
            searchInput.value = '';
            dd.style.display = 'none';
            searchHlIdx = -1;
            e.stopPropagation();
            return;
          }
          if (!searchInput.value.trim()) {
            // Let global handler exit
          } else {
            e.stopPropagation();
          }
        }
      });
    }

    // Client search
    const clientInput = ge('client-search-input');
    let clientTimeout = null;
    if (clientInput) {
      clientInput.addEventListener('input', () => {
        clearTimeout(clientTimeout);
        const q = clientInput.value.trim();
        const dd = ge('client-dropdown');
        clientHlIdx = -1;
        if (q.length < 2) { if (dd) dd.style.display = 'none'; lastClientResults = []; return; }
        clientTimeout = setTimeout(() => {
          const results = searchClientes(q);
          lastClientResults = results;
          if (!dd) return;
          if (!results.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = results.map(c => {
            const nombre = `${c.nombre} ${c.apellido || ''}`.trim();
            const sub = [c.lote ? `Lote ${c.lote}` : '', c.telefono || ''].filter(Boolean).join(' · ');
            const saldo = c.saldo_actual || 0;
            const saldoHtml = saldo > 0.01
              ? `<span style="color:#c62828;font-size:0.78em;font-weight:600"> · Debe ${new Intl.NumberFormat('es-AR',{style:'currency',currency:'ARS',minimumFractionDigits:0}).format(saldo)}</span>`
              : saldo < -0.01
                ? `<span style="color:#2e7d32;font-size:0.78em;font-weight:600"> · A favor ${new Intl.NumberFormat('es-AR',{style:'currency',currency:'ARS',minimumFractionDigits:0}).format(Math.abs(saldo))}</span>`
                : '';
            return `<div class="cri" data-id="${c.id}" style="display:flex;flex-direction:column;gap:1px">
              <div style="font-weight:600">${nombre}${saldoHtml}</div>
              ${sub ? `<div style="color:#888;font-size:0.78em">${sub}</div>` : ''}
            </div>`;
          }).join('');
          dd.style.display = 'block';
          dd.querySelectorAll('.cri').forEach(el => {
            el.addEventListener('click', () => {
              const c = results.find(x => x.id === el.dataset.id);
              if (c) selectCliente(c);
            });
          });
        }, 180);
      });

      clientInput.addEventListener('keydown', e => {
        const dd = ge('client-dropdown');
        const criItems = dd ? dd.querySelectorAll('.cri') : [];

        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!criItems.length) return;
          clientHlIdx = Math.min(clientHlIdx + 1, criItems.length - 1);
          criItems.forEach((el, i) => el.classList.toggle('highlighted', i === clientHlIdx));
          if (criItems[clientHlIdx]) criItems[clientHlIdx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          clientHlIdx = Math.max(clientHlIdx - 1, -1);
          criItems.forEach((el, i) => el.classList.toggle('highlighted', i === clientHlIdx));
          if (criItems[clientHlIdx]) criItems[clientHlIdx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (clientHlIdx >= 0 && lastClientResults[clientHlIdx]) {
            selectCliente(lastClientResults[clientHlIdx]);
            clientHlIdx = -1;
          }
          return;
        }
        if (e.key === 'Escape') {
          if (dd && dd.style.display !== 'none') {
            dd.style.display = 'none';
            clientHlIdx = -1;
            lastClientResults = [];
            e.stopPropagation();
          }
        }
      });
    }

    safeOn('btn-clear-client', 'click', clearCliente);

    safeOn('chk-aplicar-favor', 'change', e => {
      state.ccAplicarFavor = e.target.checked;
      renderFavorSection();
      autoFillPayment(); // re-renders payment inputs with updated effTotal
    });

    safeOn('chk-aplicar-deuda', 'change', e => {
      state.ccCobrarDeuda = e.target.checked;
      autoFillPayment();
      renderSaleTotals();
    });

    safeOn('chk-registrar-deuda', 'change', e => {
      state.ccRegistrarDeuda = e.target.checked;
      renderDebtToggle();
      updateConfirmBtn();
    });

    // Cliente rápido
    safeOn('btn-cliente-rapido', 'click', () => showModal('modal-cliente-rapido'));

    let pendingClienteBuscar = null;

    const openBuscarClienteModal = () => {
      pendingClienteBuscar = null;
      showModal('modal-buscar-cliente');
      ['buscar-nombre-query','buscar-lote-query'].forEach(id => { const el = ge(id); if (el) el.value = ''; });
      ['buscar-nombre-results','buscar-lote-results'].forEach(id => { const el = ge(id); if (el) el.innerHTML = ''; });
      const preview = ge('buscar-cliente-preview');
      if (preview) preview.style.display = 'none';
      const confirmBtn = ge('btn-buscar-confirmar');
      if (confirmBtn) confirmBtn.disabled = true;
      ge('buscar-nombre-query')?.focus();
    };

    const cancelarClienteBuscar = () => {
      pendingClienteBuscar = null;
      hideModal('modal-buscar-cliente');
    };

    const confirmarClienteBuscar = () => {
      if (!pendingClienteBuscar) return;
      selectCliente(pendingClienteBuscar);
      hideModal('modal-buscar-cliente');
      pendingClienteBuscar = null;
    };

    const renderBuscarPreview = (c) => {
      const fullName = `${c.nombre} ${c.apellido || ''}`.trim();
      const nameEl = ge('buscar-selected-name');
      if (nameEl) nameEl.textContent = `✓ ${fullName}${c.lote ? ' · Lote ' + c.lote : ''}`;

      // Saldo CC
      const saldo = parseFloat(c.saldo) || 0;
      const saldoCard = ge('buscar-kpi-saldo');
      const saldoVal  = ge('buscar-kpi-saldo-val');
      if (saldoVal) {
        if (Math.abs(saldo) < 0.01) {
          saldoVal.textContent = 'Sin deuda';
          saldoCard?.classList.remove('kpi-deuda','kpi-favor');
        } else if (saldo > 0) {
          saldoVal.textContent = `Debe ${formatCurrency(saldo)}`;
          saldoCard?.classList.add('kpi-deuda'); saldoCard?.classList.remove('kpi-favor');
        } else {
          saldoVal.textContent = `A favor ${formatCurrency(Math.abs(saldo))}`;
          saldoCard?.classList.add('kpi-favor'); saldoCard?.classList.remove('kpi-deuda');
        }
      }

      // Top productos
      const topProd = window.SGA_DB.query(
        `SELECT p.nombre, COUNT(*) AS veces
         FROM venta_items vi
         JOIN ventas v ON vi.venta_id = v.id
         JOIN productos p ON vi.producto_id = p.id
         WHERE v.cliente_id = ?
         GROUP BY vi.producto_id ORDER BY veces DESC LIMIT 3`,
        [c.id]
      );
      const prodVal = ge('buscar-kpi-productos-val');
      if (prodVal) {
        prodVal.style.fontStyle = '';
        prodVal.style.color = '';
        prodVal.innerHTML = topProd.length
          ? topProd.map(r => `<div>${r.nombre} <span style="color:#aaa;font-size:0.85em">(${r.veces}x)</span></div>`).join('')
          : '<span style="color:#aaa;font-style:italic">Sin historial</span>';
      }

      const preview = ge('buscar-cliente-preview');
      if (preview) preview.style.display = 'block';
      const confirmBtn = ge('btn-buscar-confirmar');
      if (confirmBtn) confirmBtn.disabled = false;
    };

    const handleBuscarSelect = (item) => {
      const fullName = `${item.dataset.nombre} ${item.dataset.apellido || ''}`.trim();
      const lote = item.dataset.lote || '';
      const nombreQ = ge('buscar-nombre-query');
      const loteQ   = ge('buscar-lote-query');
      if (nombreQ) nombreQ.value = fullName;
      if (loteQ)   loteQ.value   = lote;
      ge('buscar-nombre-results') && (ge('buscar-nombre-results').innerHTML = '');
      ge('buscar-lote-results')   && (ge('buscar-lote-results').innerHTML = '');
      pendingClienteBuscar = {
        id: item.dataset.id, nombre: item.dataset.nombre,
        apellido: item.dataset.apellido, telefono: item.dataset.telefono,
        lote, saldo_actual: parseFloat(item.dataset.saldo) || 0,
      };
      renderBuscarPreview({ ...pendingClienteBuscar, saldo: item.dataset.saldo });
    };

    const buildResultItem = (c) => {
      const nombre = `${c.nombre} ${c.apellido || ''}`.trim();
      const lote   = c.lote ? `Lote ${c.lote}` : '';
      const tel    = c.telefono || '';
      const saldo  = c.saldo || 0;
      let badgeHtml = '';
      if (saldo > 0.01)       badgeHtml = `<span class="saldo-badge deuda">Debe ${formatCurrency(saldo)}</span>`;
      else if (saldo < -0.01) badgeHtml = `<span class="saldo-badge favor">Saldo ${formatCurrency(Math.abs(saldo))}</span>`;
      const meta = [lote, tel].filter(Boolean).join(' · ');
      return `<div class="buscar-result-item"
          data-id="${c.id}" data-nombre="${c.nombre}" data-apellido="${c.apellido || ''}"
          data-lote="${c.lote || ''}" data-telefono="${c.telefono || ''}" data-saldo="${saldo}">
        <div class="buscar-result-name">${nombre} ${badgeHtml}</div>
        ${meta ? `<div class="buscar-result-meta">${meta}</div>` : ''}
      </div>`;
    };

    const bindBuscarItems = (container, sourceInput) => {
      const items = Array.from(container.querySelectorAll('.buscar-result-item'));
      items.forEach((item, idx) => {
        item.setAttribute('tabindex', '0');
        item.addEventListener('click', () => handleBuscarSelect(item));
        item.addEventListener('keydown', e => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            const next = items[idx + 1];
            if (next) { next.focus(); next.scrollIntoView({ block: 'nearest' }); }
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (idx === 0) { sourceInput?.focus(); }
            else { const prev = items[idx - 1]; prev.focus(); prev.scrollIntoView({ block: 'nearest' }); }
          } else if (e.key === 'Enter') {
            e.preventDefault();
            handleBuscarSelect(item);
          } else if (e.key === 'Escape') {
            cancelarClienteBuscar();
          }
        });
      });
    };

    const renderBuscarNombre = (query) => {
      const container = ge('buscar-nombre-results');
      if (!container) return;
      const trimmed = query.trim();
      if (!trimmed) { container.innerHTML = ''; return; }
      const like = `%${trimmed}%`;
      const rows = window.SGA_DB.query(
        `SELECT c.id, c.nombre, c.apellido, c.lote, c.telefono,
           COALESCE((SELECT SUM(monto) FROM cuenta_corriente WHERE cliente_id = c.id), 0) AS saldo
         FROM clientes c WHERE c.activo = 1 AND (c.nombre LIKE ? OR c.apellido LIKE ?)
         ORDER BY c.nombre, c.apellido LIMIT 15`,
        [like, like]
      );
      container.innerHTML = rows.length
        ? rows.map(buildResultItem).join('')
        : '<div style="color:#aaa;font-size:0.85em;padding:6px 4px;">Sin resultados.</div>';
      bindBuscarItems(container, ge('buscar-nombre-query'));
    };

    const renderBuscarLote = (query) => {
      const container = ge('buscar-lote-results');
      if (!container) return;
      const trimmed = query.trim();
      if (!trimmed) { container.innerHTML = ''; return; }
      const like = `%${trimmed}%`;
      const rows = window.SGA_DB.query(
        `SELECT c.id, c.nombre, c.apellido, c.lote, c.telefono,
           COALESCE((SELECT SUM(monto) FROM cuenta_corriente WHERE cliente_id = c.id), 0) AS saldo
         FROM clientes c WHERE c.activo = 1 AND c.lote LIKE ?
         ORDER BY c.lote LIMIT 15`,
        [like]
      );
      container.innerHTML = rows.length
        ? rows.map(buildResultItem).join('')
        : '<div style="color:#aaa;font-size:0.85em;padding:6px 4px;">Sin resultados.</div>';
      bindBuscarItems(container, ge('buscar-lote-query'));
    };

    safeOn('btn-buscar-cliente',       'click', openBuscarClienteModal);
    safeOn('btn-buscar-cliente-close', 'click', cancelarClienteBuscar);
    safeOn('btn-buscar-cancelar',      'click', cancelarClienteBuscar);
    safeOn('btn-buscar-confirmar',     'click', confirmarClienteBuscar);
    const buscarNombreQ = ge('buscar-nombre-query');
    const buscarLoteQ   = ge('buscar-lote-query');
    if (buscarNombreQ) {
      buscarNombreQ.addEventListener('input',   e => renderBuscarNombre(e.target.value));
      buscarNombreQ.addEventListener('keydown', e => {
        if (e.key === 'Escape') { cancelarClienteBuscar(); return; }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const first = ge('buscar-nombre-results')?.querySelector('.buscar-result-item');
          if (first) { first.focus(); first.scrollIntoView({ block: 'nearest' }); }
        }
      });
    }
    if (buscarLoteQ) {
      buscarLoteQ.addEventListener('input',   e => renderBuscarLote(e.target.value));
      buscarLoteQ.addEventListener('keydown', e => {
        if (e.key === 'Escape') { cancelarClienteBuscar(); return; }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const first = ge('buscar-lote-results')?.querySelector('.buscar-result-item');
          if (first) { first.focus(); first.scrollIntoView({ block: 'nearest' }); }
        }
      });
    }
    safeOn('btn-crapido-close',  'click', () => hideModal('modal-cliente-rapido'));
    safeOn('btn-crapido-cancel', 'click', () => hideModal('modal-cliente-rapido'));
    safeOn('btn-crapido-confirm', 'click', () => {
      const nombre = ge('crapido-nombre')?.value.trim();
      if (!nombre) { alert('El nombre es obligatorio'); return; }
      const id = window.SGA_Utils.generateUUID();
      const now = window.SGA_Utils.formatISODate(new Date());
      window.SGA_DB.run(
        `INSERT INTO clientes (id, nombre, apellido, telefono, fecha_alta, activo, sync_status, updated_at) VALUES (?,?,?,?,?,1,'pending',?)`,
        [id, nombre, ge('crapido-apellido')?.value.trim() || null, ge('crapido-telefono')?.value.trim() || null, now, now]
      );
      selectCliente({ id, nombre, apellido: ge('crapido-apellido')?.value.trim() || '', telefono: '' });
      hideModal('modal-cliente-rapido');
    });

    // Confirm venta
    safeOn('btn-confirm-venta', 'click', () => {
      if (!state.sesionActiva || !state.cart.length) return;

      // Si el ticket esta a la vista, esta venta YA se registro y lo unico que
      // falta es cerrarlo: el carrito recien se vacia ahi, asi que cualquier
      // nuevo confirmar registraria la misma venta otra vez. Se chequea contra
      // el DOM y no contra una variable del modulo porque el DOM es uno solo
      // para toda la pagina: cubre tambien el caso de una instancia vieja.
      const _ticket = ge('modal-ticket');
      if (_ticket && !_ticket.classList.contains('hidden')) {
        console.warn('Confirmar venta ignorado: el ticket de la venta anterior sigue abierto');
        return;
      }
      // Dos disparos casi simultaneos —un doble click, o F2 llegando por
      // listeners duplicados— registraban DOS ventas identicas. Una venta real
      // nunca se confirma dos veces en menos de un segundo y medio.
      const _ahora = Date.now();
      if (_ahora - ultimoConfirm() < 1500) {
        console.warn('Confirmar venta ignorado: llego otro disparo hace', _ahora - ultimoConfirm(), 'ms');
        return;
      }
      marcarConfirm(_ahora);
      // Safety: toggles that require a client
      if (ge('chk-saldo-favor')?.checked && !state.clienteId) {
        alert('Seleccioná un cliente para poder dejar el vuelto como saldo a favor.');
        ge('client-search-input')?.focus();
        return;
      }
      if (state.ccRegistrarDeuda && !state.clienteId) {
        alert('Seleccioná un cliente para registrar la diferencia como deuda.');
        ge('client-search-input')?.focus();
        return;
      }
      // Tope de deuda check when registering debt
      if (state.ccRegistrarDeuda && state.clienteId && window.SGA_Clientes) {
        const topeDisp = window.SGA_Clientes.getTopeDisponible(state.clienteId);
        const faltaMonto = getEffectiveTotal() - getTotalAsignado();
        if (faltaMonto > 0 && topeDisp < faltaMonto) {
          const clienteNombre = state.clienteNombre || 'El cliente';
          const topeRows = window.SGA_DB.query(`SELECT tope_deuda FROM clientes WHERE id = ?`, [state.clienteId]);
          const topeVal = topeRows.length ? topeRows[0].tope_deuda : 0;
          const msg = `La deuda de ${clienteNombre} superaría el tope de ${formatCurrency(topeVal)}.\n¿Confirmar de todas formas?`;
          if (!window.SGA_Permisos.can('can_sobrepasar_tope_cc')) {
            alert(`La deuda de ${clienteNombre} superaría el tope de ${formatCurrency(topeVal)}. No tenés permiso para autorizar esto.`);
            return;
          }
          if (!confirm(msg)) return;
        }
      }
      const asig = getTotalAsignado();
      const effTotal = getEffectiveTotal();

      let pagos;
      // Saldo a favor del cliente que se aplica a esta venta (el credito que ya tenia). Vale tanto
      // en cobro simple como en cobro multiple: en multiple el total a cobrar ya viene reducido por
      // ese credito y, si no se descontaba de la cuenta, el cliente lo usaba y lo seguia teniendo.
      const saldoFavorApplied = (state.ccAplicarFavor && state.clienteSaldo < -0.01)
        ? Math.min(Math.abs(state.clienteSaldo), getCartTotal())
        : 0;
      // Lo que el cliente dejo en el negocio por cada medio (sin el vuelto que se le devuelve en
      // mano): de ahi sale el reparto entre venta / deuda vieja / vuelto a favor.
      const recibido = {};
      const dejaFavor = !state.cobroMultiple && !!ge('chk-saldo-favor')?.checked;
      if (state.cobroMultiple) {
        if (asig < effTotal - 0.01 && !state.ccRegistrarDeuda) {
          alert('Pago insuficiente. La suma de los medios no cubre el total.');
          return;
        }
        for (const m of MEDIOS.map(x => x.id)) {
          // F2/F10 pueden confirmar sin que el campo haya perdido el foco
          // (el redondeo de app.js corre en 'focusout', que no llega a
          // dispararse) -- redondear acá, en el punto de lectura, es lo
          // único que garantiza que lo que se escribe en venta_pagos tenga
          // 2 decimales. Mismo criterio que operaciones_stock.js (Historial
          // de Compras, 4/10/2026).
          const monto = window.SGA_Utils.roundMoney(state.pagosAmounts[m] || 0);
          if (monto > 0.001) recibido[m] = monto;
        }
        // Lo que pasa del total es vuelto que se le devuelve al cliente EN MANO, asi que sale del
        // efectivo. Antes se guardaba el monto tipeado entero y la caja esperaba plata que ya se
        // habia ido con el cliente (faltante). Si el excedente esta en un medio que no es efectivo
        // no hay forma de devolverlo en mano ni de dejarlo a favor desde aca: se frena.
        const exceso = Math.max(0, asig - effTotal);
        if (exceso > 0.01) {
          const vueltoEnMano = Math.min(exceso, recibido['efectivo'] || 0);
          if (exceso - vueltoEnMano > 0.01) {
            alert(
              `Los medios sin efectivo superan el total en ${formatCurrency(exceso - vueltoEnMano)}.\n\n` +
              'Corregí los montos (el vuelto solo se puede devolver en efectivo).'
            );
            return;
          }
          if (vueltoEnMano > 0.001) recibido['efectivo'] = window.SGA_Utils.roundMoney(recibido['efectivo'] - vueltoEnMano);
        }
      } else {
        // Final safety: catch efectivo shortfall regardless of how confirm was triggered (click, F10, etc.)
        const recibeShortFinal = state.activeMedios.has('efectivo') &&
          state.recibeEfectivo > 0 && state.recibeEfectivo < effTotal - 0.01;
        const recibeZeroFinal = state.activeMedios.has('efectivo') &&
          (state.recibeEfectivo === 0 || state.recibeEfectivo === null) && effTotal > 0.01;
        if ((asig < effTotal - 0.01 || recibeShortFinal || recibeZeroFinal) && !state.ccRegistrarDeuda) {
          alert('Pago insuficiente. El monto recibido no cubre el total.');
          return;
        }
        // Con un medio distinto de efectivo el monto tipeado ES el pago, asi
        // que puede superar el total: ese excedente es valido si el cajero
        // eligio dejarlo a favor del cliente. Si no lo dejo a favor sigue
        // siendo un error de tipeo y hay que frenarlo, pero diciendo cuanto
        // sobra en vez del generico "no coincide con el total".
        const excedente = asig - effTotal;
        if (excedente > 0.01 && !dejaFavor) {
          alert(
            `El monto recibido supera el total en ${formatCurrency(excedente)}.\n\n` +
            'Corregí el monto, o marcá "Dejar como saldo a favor" ' +
            '(hace falta un cliente seleccionado).'
          );
          return;
        }
        if (!dejaFavor && Math.abs(asig - effTotal) > 0.01 && !state.ccRegistrarDeuda) { alert('El monto asignado no coincide con el total'); return; }

        for (const m of state.activeMedios) {
          if (m === 'efectivo') {
            // Lo que se cuenta es la plata que el cliente entrego; el vuelto que se le devuelve en
            // mano no queda en el cajon, salvo que lo deje a favor.
            // roundMoney() acá por el mismo motivo que en cobro múltiple, arriba:
            // F2/F10 pueden confirmar sin blur.
            const entregado = window.SGA_Utils.roundMoney(
              state.recibeEfectivo !== null ? state.recibeEfectivo : (state.pagosAmounts[m] || 0)
            );
            const queda = dejaFavor ? entregado : Math.min(entregado, effTotal);
            if (queda > 0.001) recibido[m] = queda;
          } else {
            const monto = window.SGA_Utils.roundMoney(state.pagosAmounts[m] || 0);
            if (monto > 0.001) recibido[m] = monto;
          }
        }
      }

      const ventaNeta = Math.max(0, getCartTotal() - saldoFavorApplied);
      const deudaACobrar = (state.ccCobrarDeuda && state.clienteSaldo > 0.001) ? state.clienteSaldo : 0;
      const rep = repartirCobro({ recibido, ventaNeta, deudaACobrar });

      // venta_pagos = solo lo que pago ESTA venta. La deuda vieja que se salda en el mismo ticket y
      // el vuelto dejado a favor no son parte de la venta: van a ingresos_caja mas abajo, asi la
      // suma de los pagos coincide con el total vendido y cada peso queda con su origen.
      pagos = Object.keys(rep.venta).map(m => ({ medio: m, monto: rep.venta[m], referencia: null }));
      if (saldoFavorApplied > 0.001) {
        pagos.push({ medio: 'saldo_favor', monto: saldoFavorApplied, referencia: null });
      }
      if (state.ccRegistrarDeuda && rep.ventaFiada > 0.001) {
        pagos.push({ medio: 'cuenta_corriente', monto: rep.ventaFiada, referencia: null });
      }

      const ventaData = {
        ventaId: state.editingVentaId || undefined,
        sesionCajaId: state.sesionActiva.id,
        sucursalId: state.currentSucursal.id,
        clienteId: state.clienteId || null,
        usuarioId: state.currentUser.id,
        items: state.cart,
        pagos,
        descuentoGlobal: state.descuentoGlobal + (state.descuentoTotal || 0) + (state.promoDescuentos || 0) + (state.descuentoRedondeo || 0),
        descuentoRedondeo: state.descuentoRedondeo || 0,
        saldoFavorMonto: saldoFavorApplied,
      };

      const result = registrarVenta(ventaData);
      if (!result.success) {
        alert('Error al registrar venta: ' + result.error);
        return;
      }

      // Track promo usage: increment stock_vendido and store sale history
      if (state.promoAplicadas.length) {
        const promoNow = window.SGA_Utils.formatISODate(new Date());
        for (const a of state.promoAplicadas) {
          try {
            window.SGA_DB.run(
              `INSERT INTO venta_promociones (id, venta_id, promocion_id, veces, descuento_aplicado, fecha, sync_status, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
              [window.SGA_Utils.generateUUID(), result.ventaId, a.promo.id, a.times, a.discount, promoNow, 'pending', promoNow]
            );
            window.SGA_DB.run(
              `UPDATE promociones SET stock_vendido = COALESCE(stock_vendido, 0) + ?, updated_at = ? WHERE id = ?`,
              [a.times, promoNow, a.promo.id]
            );
          } catch(e) { console.warn('promo tracking:', e); }
        }
      }

      // Post-sale CC operations
      if (state.clienteId) {
        const now = window.SGA_Utils.formatISODate(new Date());
        const ccInsert = (tipo, monto, desc) => {
          window.SGA_DB.run(
            `INSERT INTO cuenta_corriente (id, cliente_id, sucursal_id, tipo, monto, venta_id, descripcion, fecha, usuario_id, sync_status, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`,
            [window.SGA_Utils.generateUUID(), state.clienteId, state.currentSucursal.id, tipo, monto, result.ventaId, desc, now, state.currentUser.id, now]
          );
        };

        // Saldo a favor applied: reduce client's credit (saldo < 0 means store owes client)
        if (saldoFavorApplied > 0.001) {
          ccInsert('pago', saldoFavorApplied,
            `Aplicado saldo a favor en venta #${result.ventaId.slice(-6)}`);
          window.SGA_DB.run(
            `UPDATE clientes SET ultima_visita = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
            [now, now, state.clienteId]
          );
        }

        // Deuda vieja saldada dentro de esta venta. Se registra como lo que es: una cobranza de deuda
        // (ingreso de caja por el medio con el que se pago), separada de lo que costo la venta. Si
        // no alcanzo para toda la deuda, solo se cancela lo que efectivamente se pago.
        const ingresoCaja = (tipo, porMedio, desc) => {
          const quien = state.clienteNombre ? ` — ${state.clienteNombre}` : '';
          for (const [medio, monto] of Object.entries(porMedio)) {
            if (monto <= 0.001) continue;
            window.SGA_DB.run(
              `INSERT INTO ingresos_caja
                 (id, sesion_caja_id, monto, descripcion, fecha, usuario_id, medio, tipo, cliente_id, venta_id, sync_status, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
              [window.SGA_Utils.generateUUID(), state.sesionActiva.id, monto, desc + quien, now,
               state.currentUser.id, medio, tipo, state.clienteId, result.ventaId, now]
            );
          }
        };
        if (rep.deudaPagada > 0.001) {
          ccInsert('pago', -rep.deudaPagada,
            `Cancelación de deuda en venta #${result.ventaId.slice(-6)}`);
          ingresoCaja('cobro_cliente', rep.deuda, 'Cobranza de deuda en la venta');
        }

        // Vuelto como saldo a favor.
        // If ccCobrarDeuda was used, the debt is already fully paid above → treat residual balance as 0.
        if (dejaFavor) {
          // El excedente sale de rep.sobrante: vale igual para el vuelto del efectivo y para lo que
          // se pago de mas con cualquier otro medio.
          const vuelto = rep.sobranteTotal;
          if (vuelto > 0.001) {
            // Lo que el cliente dejo de mas ENTRA a la caja del medio con el que lo pago: si paga
            // $20.000 una venta de $15.000 (en efectivo, MercadoPago o lo que sea) y deja el resto a
            // favor, en esa caja hay $20.000, no $15.000. La venta solo registra su total, asi que
            // el resto va como INGRESO de caja ligado a esta venta — sin esto el saldo esperado
            // queda corto y la caja/el reporte del medio no cierran contra lo real.
            const saldoResidual = state.ccCobrarDeuda ? 0 : state.clienteSaldo;
            if (saldoResidual > 0.001) {
              if (vuelto >= saldoResidual) {
                ccInsert('pago', -saldoResidual, 'Cancelación de deuda con vuelto');
                ingresoCaja('cobro_cliente', distribuirProporcional(rep.sobrante, saldoResidual), 'Cobranza de deuda con vuelto');
                const sobrante = vuelto - saldoResidual;
                if (sobrante > 0.001) {
                  ccInsert('saldo_favor', -sobrante, 'Saldo a favor del vuelto');
                  ingresoCaja('vuelto_a_favor', distribuirProporcional(rep.sobrante, sobrante), 'Vuelto dejado a favor');
                }
              } else {
                ccInsert('pago', -vuelto, 'Cancelación parcial de deuda con vuelto');
                ingresoCaja('cobro_cliente', rep.sobrante, 'Cobranza de deuda con vuelto');
              }
            } else {
              ccInsert('saldo_favor', -vuelto, 'Vuelto dejado como saldo a favor');
              ingresoCaja('vuelto_a_favor', rep.sobrante, 'Vuelto dejado a favor');
            }
          }
        }
      }

      // Reset editing state
      state.editingVentaId = null;

      result.ticketData.deudaCobrada = rep.deudaPagada;
      result.ticketData.vueltoAFavor = dejaFavor ? rep.sobranteTotal : 0;
      showModalTicket(result.ticketData);
      window.SGA_Sync?.pushPending?.();
    });

    // Discount modal
    safeOn('btn-desc-close',   'click', () => hideModal('modal-desc'));
    safeOn('btn-desc-cancel',  'click', () => hideModal('modal-desc'));
    safeOn('btn-desc-pct', 'click', () => {
      state.descTipo = 'pct';
      ge('btn-desc-pct').classList.add('active');
      ge('btn-desc-monto').classList.remove('active');
      ge('desc-input-label').textContent = 'Descuento (%)';
    });
    safeOn('btn-desc-monto', 'click', () => {
      state.descTipo = 'monto';
      ge('btn-desc-monto').classList.add('active');
      ge('btn-desc-pct').classList.remove('active');
      ge('desc-input-label').textContent = 'Descuento ($)';
    });
    safeOn('btn-desc-confirm', 'click', () => {
      const idx  = state.descItemIdx;
      const item = state.cart[idx];
      if (!item) { hideModal('modal-desc'); return; }
      const raw = parseFloat(ge('desc-amount-input')?.value) || 0;
      const maxPct = window.SGA_Permisos.maxDescuento();
      const subtotalItem = item.cantidad * item.precioUnitario;
      const pctAplicado = state.descTipo === 'pct' ? raw : (subtotalItem > 0 ? (raw / subtotalItem) * 100 : 0);
      if (pctAplicado > maxPct) {
        alert(`Tu límite de descuento es ${maxPct}%. El descuento ingresado supera ese límite.`);
        return;
      }
      if (state.descTipo === 'pct') {
        item.descuentoItem = subtotalItem * (raw / 100);
      } else {
        item.descuentoItem = raw;
      }
      saveCart(); renderCart(); renderSaleTotals(); autoFillPayment();
      hideModal('modal-desc');
    });

    // Descuento total modal
    safeOn('btn-desc-total-close',   'click', () => hideModal('modal-desc-total'));
    safeOn('btn-desc-total-cancel',  'click', () => hideModal('modal-desc-total'));
    safeOn('btn-desc-total-pct', 'click', () => {
      state.descTipoTotal = 'pct';
      ge('btn-desc-total-pct').classList.add('active');
      ge('btn-desc-total-monto').classList.remove('active');
      ge('desc-total-label').textContent = 'Descuento (%)';
    });
    safeOn('btn-desc-total-monto', 'click', () => {
      state.descTipoTotal = 'monto';
      ge('btn-desc-total-monto').classList.add('active');
      ge('btn-desc-total-pct').classList.remove('active');
      ge('desc-total-label').textContent = 'Descuento ($)';
    });
    safeOn('btn-desc-total-confirm', 'click', () => {
      const raw = parseFloat(ge('desc-total-input')?.value) || 0;
      const maxPct = window.SGA_Permisos.maxDescuento();
      const subtotal = getCartSubtotal();
      const pctAplicado = state.descTipoTotal === 'pct' ? raw : (subtotal > 0 ? (raw / subtotal) * 100 : 0);
      if (pctAplicado > maxPct) {
        alert(`Tu límite de descuento es ${maxPct}%. El descuento ingresado supera ese límite.`);
        return;
      }
      if (state.descTipoTotal === 'pct') {
        state.descuentoTotal = subtotal * (raw / 100);
      } else {
        state.descuentoTotal = raw;
      }
      saveCart(); renderCart(); renderSaleTotals(); autoFillPayment();
      hideModal('modal-desc-total');
    });
    ge('desc-total-input')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); ge('btn-desc-total-confirm')?.click(); }
    });
    safeOn('btn-abrir-desc-total', 'click', () => showDescTotalModal());

    // Devolucion — close button only; steps are rendered dynamically
    safeOn('btn-devolucion-close', 'click', () => hideModal('modal-devolucion'));

    // ── KEYBOARD SHORTCUTS ─────────────────────────────────────────
    _docKeydown = e => {
      // Regla general: si hay un modal abierto, el teclado es del modal. Todos
      // usan .pbackdrop y se ocultan con .hidden, asi que alcanza con mirar el
      // DOM. Antes los atajos y el fallback del lector de codigo de barras
      // seguian actuando sobre la pantalla de atras: con el panel de descuento
      // abierto, tipear un numero terminaba escribiendo en el buscador de
      // productos.
      const _modalAbierto = !!document.querySelector('.pbackdrop:not(.hidden)');

      if (e.key === 'F1' && state.mode === 'sale' && !_modalAbierto) { e.preventDefault(); ge('pos-search-input')?.focus(); }
      // Con el ticket en pantalla la venta YA esta registrada. Sin este corte,
      // F2/F10 volvian a clickear "Confirmar venta" y la registraban de nuevo:
      // es la via mas comun de venta duplicada, porque el cajero usa F2 para
      // cerrar el ticket. Ahora hacen lo que se espera: finalizar y volver.
      const _ticketVisible = () => {
        const t = ge('modal-ticket');
        return !!t && !t.classList.contains('hidden');
      };

      if ((e.key === 'F2' || e.key === 'F10') && _ticketVisible()) {
        e.preventDefault();
        ge('btn-ticket-confirmar')?.click();
        return;
      }

      // Mismo motivo que F2/F10 arriba: con el ticket en pantalla la venta YA
      // esta registrada. Escape entraba por la rama generica de "cerrar el
      // modal de encima" (más abajo) sin finalizar, dejando el carrito intacto
      // y "Confirmar venta" listo para volver a clickearse — la via mas comun
      // de venta duplicada, ahora tambien por teclado.
      if (e.key === 'Escape' && _ticketVisible()) {
        e.preventDefault();
        ge('btn-ticket-confirmar')?.click();
        return;
      }

      // F2 dentro del buscador de clientes: confirma la seleccion. Es, junto al
      // ticket, el unico atajo que corresponde con un modal abierto.
      if (e.key === 'F2' && !ge('modal-buscar-cliente')?.classList.contains('hidden')) {
        e.preventDefault();
        confirmarClienteBuscar();
        return;
      }

      // A partir de aca son atajos que operan sobre la pantalla de atras: con un
      // modal abierto no corresponden. Escape queda afuera del corte porque es
      // justamente el que cierra el modal.
      if (_modalAbierto && e.key !== 'Escape') return;

      if (e.key === 'F2' && state.mode === 'sale') {
        e.preventDefault();
        // F2 confirma la venta, que es lo que dicen el boton y el pie de
        // pantalla. Antes hacia un recorrido progresivo (enfocaba el buscador
        // de cliente, despues el medio de pago, despues "recibe") y en la
        // venta tipica, sin cliente cargado, se quedaba para siempre en el
        // primer paso: parecia que la tecla no hacia nada y habia que usar
        // F10. El handler de confirmar ya valida por su cuenta que el
        // efectivo recibido alcance, asi que llamarlo directo es seguro.
        ge('btn-confirm-venta')?.click();
      }

      if (e.key === 'F3') { e.preventDefault(); if (state.mode === 'sale') showDescTotalModal(); }
      if (e.key === 'F4') { e.preventDefault(); showModalPedidos(); }
      if (e.key === 'F5' && state.mode === 'sale') { e.preventDefault(); openBuscarClienteModal(); }
      if (e.key === 'F10' && state.mode === 'sale') { e.preventDefault(); ge('btn-confirm-venta')?.click(); }
      if (e.key === 'Escape') {
        // Close any open modal first
        const openModal = document.querySelector('.pbackdrop:not(.hidden)');
        if (openModal) { openModal.classList.add('hidden'); return; }
        // Close detail panel
        if (ge('pos-detail-panel')?.classList.contains('open')) { closeDetailPanel(); return; }
        // Exit sale mode
        if (state.mode === 'sale') {
          if (state.editingVentaId) {
            if (!confirm('¿Cancelar edición? La venta volverá a su estado original.')) return;
            window.SGA_DB.run('UPDATE ventas SET estado = ? WHERE id = ?', ['completada', state.editingVentaId]);
            state.editingVentaId = null;
            enterDashboard();
          } else if (state.cart.length > 0) {
            showNavBlockModal(null, () => enterDashboard());
          } else {
            enterDashboard();
          }
        }
      }
      // Barcode scanner fallback in sale mode: redirect keystrokes to search input
      if (state.mode === 'sale') {
        const active = document.activeElement;
        const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
        if (!isInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const si = ge('pos-search-input');
          if (si) { si.focus(); }
        }
      }
    };
    document.addEventListener('keydown', _docKeydown);

    // ── ADMIN_MODE: deshabilitar controles de acción ───────────────
    if (window.ADMIN_MODE) {
      [
        'btn-nueva-venta', 'btn-devolucion-header',
        'btn-pedidos-header', 'btn-cliente-rapido', 'btn-pausar-venta',
      ].forEach(id => {
        const el = ge(id);
        if (el) { el.disabled = true; el.title = 'Solo lectura — modo administrador'; }
      });
      // Banner visible que identifica el modo
      const dash = ge('pos-dashboard');
      if (dash) {
        const banner = document.createElement('div');
        banner.style.cssText = 'background:#1e3a5f;color:#7ec8e3;font-size:12px;font-weight:600;text-align:center;padding:5px 12px;letter-spacing:0.04em';
        banner.textContent = '👁 MODO ADMINISTRADOR — Solo lectura';
        dash.prepend(banner);
      }
    }

    // ── INITIAL LOAD ───────────────────────────────────────────────
    checkSesion();
    enterDashboard();
    // enterDashboard() (arriba) borra pos_cart de sessionStorage. Eso esta
    // bien en sus otros call sites —la venta termino, o la cajera eligio
    // salir— pero aca corre ANTES de que ella haya decidido nada sobre la
    // venta a medio hacer. Sin volver a persistirla, la recuperacion vive
    // solo en state.cart y una segunda recarga (mismo corte o cuelgue que
    // dejo el carrito huerfano en primer lugar) se la lleva para siempre.
    if (_hasOrphanCart && !window.ADMIN_MODE) { saveCart(); showRecoverBanner(); }
    if (!state.sesionActiva && !window.ADMIN_MODE) showModalApertura();

    // Handle deep-link actions passed via URL (e.g. #pos/devolucion)
    if (params && params[0] === 'devolucion') {
      showModalDevolucion();
    } else if (params && params[0] === 'nueva-venta') {
      // Acceso rápido desde Inicio: entra directo al carrito en vez de dejar
      // a la cajera en el dashboard de ventas realizadas. enterSaleMode() ya
      // se cubre sola si no hay caja abierta (abre el modal de apertura) o si
      // estamos en ADMIN_MODE (no hace nada — vender ahí sigue bloqueado).
      //
      // Si quedó un carrito huérfano (recarga/corte a mitad de venta), NO
      // entrar directo: el confirm() de abajo en enterSaleMode() no protege
      // este caso (SGA_POS_ACTIVE_SALE arranca en false en un load fresco,
      // que es justo cuando _hasOrphanCart puede ser true) y entrar igual
      // pisaría ese carrito con uno vacío sin preguntar. Se deja el banner
      // de recuperación que ya se mostró arriba, y que decida la cajera.
      if (!_hasOrphanCart) enterSaleMode();
    }
  }

  /**
   * Pause current cart to pedidos_abiertos
   */
  function pausarVenta(cartData) {
    try {
      if (!cartData.items || cartData.items.length === 0) {
        return { success: false, error: 'Carrito vacío' };
      }

      const pedidoId = window.SGA_Utils.generateUUID();
      const now = window.SGA_Utils.formatISODate(new Date());

      const sql = `
        INSERT INTO pedidos_abiertos (
          id, sucursal_id, usuario_id, cliente_id, items, total, fecha, nombre,
          sync_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `;

      window.SGA_DB.run(sql, [
        pedidoId,
        cartData.sucursalId,
        cartData.usuarioId,
        cartData.cliente ? cartData.cliente.id : null,
        JSON.stringify(cartData.items),
        cartData.totales.total,
        now,
        cartData.nombre || `Pedido ${pedidoId.substring(0, 8)}`,
        now
      ]);
      window.SGA_Sync?.pushPending?.();

      console.log('✅ Venta pausada:', pedidoId);
      return { success: true, pedidoId };
    } catch (error) {
      console.error('❌ Error pausing venta:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get all paused orders for a sucursal
   */
  function getPedidosAbiertos(sucursalId) {
    try {
      const sql = `
        SELECT * FROM pedidos_abiertos WHERE sucursal_id = ? ORDER BY fecha DESC
      `;
      const results = window.SGA_DB.query(sql, [sucursalId]);
      return results.map(r => ({
        ...r,
        items: JSON.parse(r.items)
      }));
    } catch (error) {
      console.error('❌ Error getting paused orders:', error);
      return [];
    }
  }

  /**
   * Resume a paused order
   */
  function retomarPedido(pedidoId) {
    try {
      const sql = `SELECT * FROM pedidos_abiertos WHERE id = ?`;
      const results = window.SGA_DB.query(sql, [pedidoId]);
      
      if (results.length === 0) return null;

      const pedido = results[0];
      return {
        ...pedido,
        items: JSON.parse(pedido.items)
      };
    } catch (error) {
      console.error('❌ Error resuming pedido:', error);
      return null;
    }
  }

  /**
   * Delete a paused order
   */
  function eliminarPedidoAbierto(pedidoId) {
    try {
      const sql = `DELETE FROM pedidos_abiertos WHERE id = ?`;
      window.SGA_DB.run(sql, [pedidoId]);
      // Con marca de borrado: si no, la otra caja / Admin-POS seguirian mostrando
      // (o retomando) un pedido que ya se retomo o se elimino aca.
      window.SGA_DB.registrarEliminacion('pedidos_abiertos', pedidoId);
      window.SGA_Sync?.pushPending?.();
      console.log('✅ Pedido eliminado:', pedidoId);
      return { success: true };
    } catch (error) {
      console.error('❌ Error deleting paused order:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Register a return
   */
  function registrarDevolucion(ventaId, items, motivo, reintegroTipo, sesionActiva) {
    try {
      const ventaResults = window.SGA_DB.query(`SELECT * FROM ventas WHERE id = ?`, [ventaId]);
      if (!ventaResults.length) return { success: false, error: 'Venta no encontrada' };

      const venta = ventaResults[0];
      const totalDevuelto = items.reduce((s, it) => s + (parseFloat(it.cantidad) || 0) * (parseFloat(it.precio) || 0), 0);

      // Validar el reintegro ANTES de escribir nada (stock, devoluciones): si esto
      // fallara después de restaurar el stock, la devolución queda a medias -- el
      // producto ya cuenta como devuelto pero la plata sigue sin rastro. Bug real,
      // 22/9/2026: una venta de mostrador (sin cliente) nunca preguntaba esto y una
      // devolución en efectivo jamás aparecía en egresos_caja -- la caja cerraba con
      // un faltante sin que nadie se enterara hasta el arqueo.
      if (totalDevuelto > 0.01) {
        if (!reintegroTipo) {
          return { success: false, error: 'Falta indicar cómo se reintegra el dinero al cliente.' };
        }
        if (reintegroTipo === 'saldo_favor' && !venta.cliente_id) {
          return { success: false, error: 'No se puede aplicar saldo a favor: esta venta no tiene un cliente asociado.' };
        }
        if (reintegroTipo === 'efectivo' && !sesionActiva) {
          return { success: false, error: 'No hay una caja abierta: no se puede reintegrar en efectivo. Elegí otro medio o abrí la caja primero.' };
        }
      }

      const devolucionId = window.SGA_Utils.generateUUID();
      const now = window.SGA_Utils.formatISODate(new Date());
      const usuarioId = window.SGA_Auth.getCurrentUser().id;

      // Insert devolucion header
      window.SGA_DB.run(`
        INSERT INTO devoluciones (
          id, venta_id, sucursal_id, usuario_id, fecha, motivo, reintegro_tipo, sync_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `, [devolucionId, ventaId, venta.sucursal_id, usuarioId, now, motivo, reintegroTipo || null, now]);

      for (const item of items) {
        // Insert devolucion item
        window.SGA_DB.run(`
          INSERT INTO devolucion_items (id, devolucion_id, producto_id, cantidad, precio_unitario)
          VALUES (?, ?, ?, ?, ?)
        `, [window.SGA_Utils.generateUUID(), devolucionId, item.productoId, item.cantidad, item.precio]);

        // Always restore stock
        window.SGA_DB.moverStock({
          productoId: item.productoId, sucursalId: venta.sucursal_id, delta: item.cantidad,
          tipo: 'devolucion', refTipo: 'devoluciones', refId: devolucionId, motivo, fecha: now,
          crearSiNoExiste: false,
        });

        // Record stock adjustment: reincorporation (always approved)
        window.SGA_DB.run(`
          INSERT INTO stock_ajustes
            (id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha, estado, sync_status, updated_at)
          VALUES (?, ?, ?, 'ajuste_positivo', ?, 'devolucion_cliente', ?, ?, 'aprobado', 'pending', ?)
        `, [window.SGA_Utils.generateUUID(), item.productoId, venta.sucursal_id, item.cantidad, usuarioId, now, now]);

        // For defective / expired: queue a pending removal for admin approval
        if (motivo === 'vencido' || motivo === 'defectuoso') {
          const ajusteMotivo = motivo === 'vencido' ? 'devolucion_vencido' : 'devolucion_defectuoso';
          window.SGA_DB.run(`
            INSERT INTO stock_ajustes
              (id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha, estado, sync_status, updated_at)
            VALUES (?, ?, ?, 'ajuste_negativo', ?, ?, ?, ?, 'pendiente_aprobacion', 'pending', ?)
          `, [window.SGA_Utils.generateUUID(), item.productoId, venta.sucursal_id, item.cantidad, ajusteMotivo, usuarioId, now, now]);
        }
      }

      if (totalDevuelto < 0.01) {
        console.log('✅ Devolución registrada (sin monto):', devolucionId);
        return { success: true, devolucionId };
      }

      // Reintegro -- ya validado arriba, esto solo ejecuta la acción correspondiente.
      if (reintegroTipo === 'saldo_favor') {
        window.SGA_DB.run(`
          INSERT INTO cuenta_corriente
            (id, cliente_id, sucursal_id, tipo, monto, descripcion, fecha, usuario_id, sync_status, updated_at)
          VALUES (?, ?, ?, 'saldo_favor', ?, ?, ?, ?, 'pending', ?)
        `, [window.SGA_Utils.generateUUID(), venta.cliente_id, venta.sucursal_id,
            -totalDevuelto, `Devolución venta ...${ventaId.slice(-6)}`, now, usuarioId, now]);
      } else if (reintegroTipo === 'efectivo') {
        // Único medio que descuenta de la caja física -- caja.js getTotalesSesion suma
        // TODA egresos_caja sin filtrar por medio, así que cualquier otro medio (abajo)
        // NO debe escribir acá: esa plata nunca estuvo en el cajón.
        window.SGA_DB.run(`
          INSERT INTO egresos_caja (id, sesion_caja_id, monto, descripcion, fecha, usuario_id, tipo, sync_status, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'reintegro_devolucion', 'pending', ?)
        `, [window.SGA_Utils.generateUUID(), sesionActiva.id, totalDevuelto,
            `Reintegro devolución venta ...${ventaId.slice(-6)}`, now, usuarioId, now]);
      }
      // Cualquier otro medio (transferencia, Mercado Pago, u otro medio_cobro custom):
      // no toca egresos_caja -- esa plata nunca estuvo en la caja física. Queda
      // registrado igual en devoluciones.reintegro_tipo para poder reportarlo aparte.

      console.log('✅ Devolución registrada:', devolucionId);
      return { success: true, devolucionId };
    } catch (error) {
      console.error('❌ Error registering devolucion:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Void a sale
   */
  function anularVenta(ventaId, motivo) {
    try {
      const ventaSql = `SELECT * FROM ventas WHERE id = ?`;
      const ventaResults = window.SGA_DB.query(ventaSql, [ventaId]);
      if (ventaResults.length === 0) {
        return { success: false, error: 'Venta no encontrada' };
      }

      const venta = ventaResults[0];
      const now = window.SGA_Utils.formatISODate(new Date());

      // Mark as anulada
      const updateSql = `
        UPDATE ventas SET estado = ?, sync_status = ?, updated_at = ? WHERE id = ?
      `;
      window.SGA_DB.run(updateSql, ['anulada', 'pending', now, ventaId]);

      // Restore stock
      const itemsSql = `SELECT * FROM venta_items WHERE venta_id = ?`;
      const items = window.SGA_DB.query(itemsSql, [ventaId]);

      for (const item of items) {
        window.SGA_DB.moverStock({
          productoId: item.producto_id, sucursalId: venta.sucursal_id, delta: item.cantidad,
          tipo: 'anulacion_venta', refTipo: 'ventas', refId: ventaId, fecha: now,
          crearSiNoExiste: false,
        });
      }

      // Reverse cuenta_corriente
      if (venta.cliente_id) {
        const movsSql = `SELECT * FROM cuenta_corriente WHERE venta_id = ?`;
        const movs = window.SGA_DB.query(movsSql, [ventaId]);

        for (const mov of movs) {
          const revMovId = window.SGA_Utils.generateUUID();
          const revMovSql = `
            INSERT INTO cuenta_corriente (
              id, cliente_id, sucursal_id, tipo, monto, descripcion,
              fecha, usuario_id, sync_status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `;

          window.SGA_DB.run(revMovSql, [
            revMovId,
            mov.cliente_id,
            mov.sucursal_id,
            'ajuste',
            -mov.monto,
            `Reversión anulación venta ${ventaId.substring(0, 8)}: ${motivo}`,
            now,
            window.SGA_Auth.getCurrentUser().id,
            'pending',
            now
          ]);
        }
      }

      // El efectivo que el cliente habia dejado de mas (vuelto a favor / deuda cancelada con el
      // vuelto) entro a la caja como ingreso de esta venta: al anular, esa plata se devuelve. La
      // reversion de cuenta corriente de arriba ya le saca el credito al cliente.
      borrarIngresosDeVenta(ventaId);

      // Revertir los totales guardados de la sesion de caja. caja.js recalcula
      // estos numeros al vuelo desde venta_pagos filtrando estado='completada',
      // asi que del lado del modulo Cajas ya daban bien; el problema era la
      // copia acumulada en sesiones_caja, que el POS usa para su "saldo
      // esperado" y que ademas se sincroniza a la otra compu.
      //
      // Solo se toca si la caja sigue abierta: si ya se cerro, el recuento
      // fisico se hizo con esa plata adentro y reescribir el total a posteriori
      // le inventaria una diferencia a un cierre que estaba bien. La venta
      // igual desaparece de todos los informes, que filtran por estado.
      if (venta.sesion_caja_id) {
        const sesion = window.SGA_DB.query(
          `SELECT estado FROM sesiones_caja WHERE id = ?`, [venta.sesion_caja_id]
        )[0];

        if (sesion && sesion.estado === 'abierta') {
          const pagos = window.SGA_DB.query(
            `SELECT medio, SUM(monto) AS total FROM venta_pagos WHERE venta_id = ? GROUP BY medio`,
            [ventaId]
          );

          // saldo_favor nunca sumo a la caja fisica, y los medios personalizados
          // (Link de Pago, etc.) no tienen columna propia: de esos se encarga
          // getTotalesSesion leyendo venta_pagos. Se revierte lo que se acumulo.
          const tot = { efectivo: 0, mercadopago: 0, tarjeta: 0, transferencia: 0, cuenta_corriente: 0 };
          for (const pg of pagos) {
            if (Object.prototype.hasOwnProperty.call(tot, pg.medio)) {
              tot[pg.medio] += parseFloat(pg.total) || 0;
            }
          }

          window.SGA_DB.run(`
            UPDATE sesiones_caja SET
              total_efectivo         = total_efectivo - ?,
              total_mercadopago      = total_mercadopago - ?,
              total_tarjeta          = total_tarjeta - ?,
              total_transferencia    = total_transferencia - ?,
              total_cuenta_corriente = total_cuenta_corriente - ?,
              sync_status = 'pending', updated_at = ?
            WHERE id = ?
          `, [tot.efectivo, tot.mercadopago, tot.tarjeta, tot.transferencia,
              tot.cuenta_corriente, now, venta.sesion_caja_id]);
        }
      }

      console.log('✅ Venta anulada:', ventaId);
      return { success: true };
    } catch (error) {
      console.error('❌ Error voiding venta:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get enabled payment methods — lee medios_cobro (configurable desde
   * Configuración) en vez de una lista fija, para no repetir el bug de
   * "Link de Pago" (ver [[project_pos_bugs]]): un medio custom quedaba
   * afuera de cualquier lista hardcodeada de medios de pago.
   */
  function getMediosHabilitados() {
    try {
      const rows = window.SGA_DB.query(
        `SELECT id, nombre, icono FROM medios_cobro WHERE activo = 1 ORDER BY orden ASC, nombre ASC`
      );
      if (rows.length) return rows.map(r => ({ id: r.id, nombre: r.nombre, icon: r.icono || '' }));
    } catch (e) { console.warn('medios_cobro:', e); }
    return [
      { id: 'efectivo', nombre: 'Efectivo', icon: '💵' },
      { id: 'mercadopago', nombre: 'Mercado Pago', icon: '📱' },
    ];
  }

  /**
   * Get sales history
   */
  function getHistoricoVentas(sucursalId, fechaDesde, fechaHasta) {
    try {
      const sql = `
        SELECT 
          v.id, v.fecha, v.total, v.estado, v.cliente_id,
          c.nombre as cliente_nombre, u.nombre as usuario_nombre,
          COUNT(vi.id) as cantidad_items
        FROM ventas v
        LEFT JOIN clientes c ON v.cliente_id = c.id
        LEFT JOIN usuarios u ON v.usuario_id = u.id
        LEFT JOIN venta_items vi ON v.id = vi.venta_id
        WHERE v.sucursal_id = ? AND v.fecha >= ? AND v.fecha <= ?
        GROUP BY v.id
        ORDER BY v.fecha DESC
      `;

      return window.SGA_DB.query(sql, [sucursalId, fechaDesde, fechaHasta]);
    } catch (error) {
      console.error('❌ Error getting sales history:', error);
      return [];
    }
  }

  /**
   * Get full venta detail
   */
  function getVentaDetail(ventaId) {
    try {
      const sql = `SELECT * FROM ventas WHERE id = ?`;
      const results = window.SGA_DB.query(sql, [ventaId]);
      if (results.length === 0) return null;

      const venta = results[0];

      // Get items
      const itemsSql = `
        SELECT vi.*, p.nombre as producto_nombre
        FROM venta_items vi
        JOIN productos p ON vi.producto_id = p.id
        WHERE vi.venta_id = ?
      `;
      venta.items = window.SGA_DB.query(itemsSql, [ventaId]);

      // Get pagos
      const pagosSql = `SELECT * FROM venta_pagos WHERE venta_id = ?`;
      venta.pagos = window.SGA_DB.query(pagosSql, [ventaId]);

      return venta;
    } catch (error) {
      console.error('❌ Error getting venta detail:', error);
      return null;
    }
  }

  /**
   * Get current stock for product at sucursal
   */
  function getStockActual(productoId, sucursalId) {
    try {
      const sql = `SELECT cantidad FROM stock WHERE producto_id = ? AND sucursal_id = ?`;
      const results = window.SGA_DB.query(sql, [productoId, sucursalId]);
      return results.length > 0 ? results[0].cantidad : 0;
    } catch (error) {
      console.error('❌ Error getting stock:', error);
      return 0;
    }
  }

  // Public API
  // Lo llama el router antes de montar la pantalla siguiente. Sin esto, los
  // listeners de document de esta instancia seguian vivos y se sumaban a los de
  // la proxima: con dos instancias, una tecla disparaba dos ventas.
  const destroy = () => {
    if (_docKeydown) { document.removeEventListener('keydown', _docKeydown); _docKeydown = null; }
    if (_docInput)   { document.removeEventListener('input',   _docInput);   _docInput   = null; }
  };

  return {
    destroy,
    abrirCaja,
    registrarVenta,
    calcularVuelto,
    aplicarPromociones,
    getClienteSaldo,
    cerrarCaja,
    registrarEgreso,
    pausarVenta,
    getPedidosAbiertos,
    retomarPedido,
    eliminarPedidoAbierto,
    registrarDevolucion,
    anularVenta,
    getMediosHabilitados,
    getHistoricoVentas,
    getVentaDetail,
    getStockActual,
    init
  };
})();

// Attach to window for cross-module access
window.SGA_POS = POS;

export default POS;

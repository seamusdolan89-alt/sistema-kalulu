"""
tests/e2e/test_control_stock_sync.py — motor y sincronizacion del control de stock por tandas
(js/modules/control_stock_motor.js), con dos dispositivos reales: POS y Admin-POS (sync_sim.py).

  1. Ubicaciones definidas en Admin-POS llegan al POS.
  2. Se cuenta en el POS: se guarda la DIFERENCIA; el desglose exige todas las ubicaciones.
  3. Una venta posterior al conteo no se pierde al aprobar (se aplica la diferencia, no un total).
  4. La tanda y sus lineas llegan a Admin-POS; lo aprobado alla vuelve al POS con el mismo stock.
  5. Aprobar la MISMA linea en las dos compus antes de sincronizar ajusta una sola vez.
  6. Reglas: un solo pendiente por producto, recontar si hubo otro ajuste, "vendido despues",
     correccion con el valor original, sin costo = sin valorizar, ultimo control, cierre de tanda.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_control_stock_sync.py
"""
import os
import sys
import time

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from sync_sim import Simulador

CARGAR = "async () => { await import('/js/modules/control_stock_motor.js?v=3'); }"


def intercambiar(a, b):
    time.sleep(0.02)
    a.push()
    time.sleep(0.02)
    b.pull()


def cs(d, fn, arg=None):
    """Llama al motor: cs(d, 'aprobar', [[ids], usuario])."""
    return d.js("([f, a]) => window.SGA_ControlStock[f](...a)", [fn, arg or []])


def stock(d, pid, suc):
    return cs(d, "stockActual", [pid, suc])


def movimientos_control(d):
    return d.q("SELECT COUNT(*) AS n FROM stock_movimientos WHERE ref_tipo = 'control_stock_items'")[0]["n"]


def mover(d, pid, suc, delta, tipo):
    d.js("([p, s, n, t]) => window.SGA_DB.moverStock({productoId: p, sucursalId: s, delta: n, tipo: t})",
         [pid, suc, delta, tipo])


def falla(d, fn, arg):
    try:
        cs(d, fn, arg)
    except Exception as e:  # noqa: BLE001
        return str(e)
    raise AssertionError(f"{fn}({arg}) tenia que fallar")


def main():
    with Simulador() as sim:
        pos, admin = sim.pos, sim.admin
        pos.js(CARGAR)
        admin.js(CARGAR)
        usuario = pos.js("() => window.SGA_Auth.getCurrentUser().id")
        suc = pos.js("() => window.SGA_Auth.getCurrentUser().sucursal_id")

        # 1. ubicaciones
        gondola = cs(admin, "guardarUbicacion", [{"sucursalId": suc, "nombre": "Góndola", "orden": 1}])
        deposito = cs(admin, "guardarUbicacion", [{"sucursalId": suc, "nombre": "Depósito", "orden": 2}])
        intercambiar(admin, pos)
        assert [u["nombre"] for u in cs(pos, "ubicaciones", [suc])] == ["Góndola", "Depósito"]
        print("OK 1: ubicaciones de Admin-POS llegan al POS")

        for pid, costo, cantidad in (("cs-a", 100, 10), ("cs-b", 50, 5), ("cs-c", 0, 8)):
            pos.run("INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at) "
                    "VALUES (?, ?, ?, 200, 1, 'pending', ?)", [pid, pid, costo, "2026-01-01T00:00:00.000Z"])
            mover(pos, pid, suc, cantidad, "compra")

        # 2. conteo en el POS
        tanda = cs(pos, "abrirTanda", [{"sucursalId": suc, "usuarioId": usuario}])
        assert cs(pos, "abrirTanda", [{"sucursalId": suc, "usuarioId": usuario}])["id"] == tanda["id"]

        def contar(pid, **extra):
            return cs(pos, "registrarConteo", [{"tandaId": tanda["id"], "productoId": pid, "sucursalId": suc,
                                                "usuarioId": usuario, **extra}])

        a = contar("cs-a", contado=10)
        b = contar("cs-b", contado="3")
        assert (a["delta"], b["delta"], b["stock_sistema"], b["costo_unitario"]) == (0, -2, 5, 50), (a, b)
        msg = falla(pos, "registrarConteo", [{"tandaId": tanda["id"], "productoId": "cs-c", "sucursalId": suc,
                                              "desglose": [{"ubicacionId": gondola, "cantidad": 6}]}])
        assert "Depósito" in msg, msg
        c = contar("cs-c", desglose=[{"ubicacionId": gondola, "cantidad": 6}, {"ubicacionId": deposito, "cantidad": 4}])
        assert (c["stock_contado"], c["delta"], c["costo_unitario"]) == (10, 2, None), c
        falla(pos, "registrarConteo", [{"tandaId": tanda["id"], "productoId": "cs-a", "sucursalId": suc, "contado": ""}])
        falla(pos, "registrarConteo", [{"tandaId": tanda["id"], "productoId": "cs-a", "sucursalId": suc, "contado": -1}])
        assert (stock(pos, "cs-b", suc), movimientos_control(pos)) == (5, 0), "contar no mueve stock"
        print("OK 2: se guarda la diferencia; desglose completo obligatorio; contar no mueve stock")

        # 3 y 4. venta posterior, revision en Admin-POS
        time.sleep(0.02)
        mover(pos, "cs-b", suc, -1, "venta")
        assert cs(pos, "ventasRecientes", ["cs-b", suc])["unidades"] == 1
        intercambiar(pos, admin)
        lineas = cs(admin, "itemsDeTanda", [tanda["id"]])
        assert len(lineas) == 3, lineas
        assert stock(admin, "cs-b", suc) == 4, stock(admin, "cs-b", suc)
        cs(admin, "terminarTanda", [tanda["id"]])
        r = cs(admin, "aprobar", [[a["id"], b["id"], c["id"]], usuario])
        assert len(r["aprobados"]) == 3 and not r["omitidos"], r
        assert [stock(admin, p, suc) for p in ("cs-a", "cs-b", "cs-c")] == [10, 2, 10]
        assert movimientos_control(admin) == 2, "la linea sin diferencia no genera movimiento"
        assert cs(admin, "tanda", [tanda["id"]])["estado"] == "cerrada"
        intercambiar(admin, pos)
        assert [stock(pos, p, suc) for p in ("cs-a", "cs-b", "cs-c")] == [10, 2, 10]
        assert cs(pos, "tanda", [tanda["id"]])["estado"] == "cerrada"
        assert {i["estado"] for i in cs(pos, "itemsDeTanda", [tanda["id"]])} == {"aprobado"}
        ultimo = pos.js("s => [...window.SGA_ControlStock.ultimoControl(s).keys()].sort()", suc)
        assert ultimo == ["cs-a", "cs-b", "cs-c"], ultimo
        print("OK 3-4: la venta posterior se conserva y las dos compus quedan iguales")

        # 5. doble aprobacion
        tanda = cs(pos, "abrirTanda", [{"sucursalId": suc, "usuarioId": usuario}])
        a = contar("cs-a", contado=9)
        intercambiar(pos, admin)
        cs(pos, "aprobar", [[a["id"]], usuario])
        cs(admin, "aprobar", [[a["id"]], usuario])
        intercambiar(pos, admin)
        intercambiar(admin, pos)
        for d in (pos, admin):
            assert stock(d, "cs-a", suc) == 9, (d.nombre, stock(d, "cs-a", suc))
            n = d.q("SELECT COUNT(*) AS n FROM stock_movimientos WHERE id = ?", ["control:" + a["id"]])[0]["n"]
            assert n == 1, (d.nombre, n)
        assert cs(pos, "aprobar", [[a["id"]], usuario])["omitidos"][0]["motivo"] == "no_pendiente"
        print("OK 5: aprobar la misma linea en las dos compus ajusta una sola vez")

        # 6. reglas
        b1 = contar("cs-b", contado=1)                      # sistema 2
        b2 = contar("cs-b", contado=4)
        assert b1["id"] == b2["id"] and b2["delta"] == 2, (b1, b2)
        b3 = contar("cs-b", contado=2, vendidoDespues=1)     # al contar habia 3
        assert (b3["stock_sistema"], b3["delta"]) == (3, -1), b3
        cs(pos, "terminarTanda", [tanda["id"]])
        anterior = tanda["id"]
        tanda = cs(pos, "abrirTanda", [{"sucursalId": suc, "usuarioId": usuario}])
        assert tanda["id"] != anterior
        b4 = contar("cs-b", contado=0)
        assert cs(pos, "item", [b3["id"]])["estado"] == "descartado"
        assert cs(pos, "tanda", [anterior])["estado"] == "cerrada", "sin pendientes se cierra sola"
        time.sleep(0.02)
        mover(pos, "cs-b", suc, -1, "rotura")
        r = cs(pos, "aprobar", [[b4["id"]], usuario])
        assert r["omitidos"] == [{"id": b4["id"], "motivo": "recontar"}], r
        assert stock(pos, "cs-b", suc) == 1
        time.sleep(0.02)
        b5 = contar("cs-b", contado=5)                       # recontar destraba
        fix = cs(pos, "corregirConteo", [{"itemId": b5["id"], "contado": 4}])
        fix = cs(pos, "corregirConteo", [{"itemId": b5["id"], "contado": 3}])
        assert (fix["stock_contado"], fix["delta"], fix["contado_original"]) == (3, 2, 5), fix
        assert cs(pos, "aprobar", [[b5["id"]], usuario])["aprobados"] == [b5["id"]]
        assert stock(pos, "cs-b", suc) == 3
        for d in (pos, admin):
            assert d.js("() => window.SGA_DB.verificarIntegridadStock()") == [], d.nombre
        assert not pos.errores and not admin.errores, pos.errores + admin.errores
        print("OK 6: un pendiente por producto, recontar, vendido despues, correccion y cierre")

    print("\nTODO OK")


if __name__ == "__main__":
    main()

"""
tests/e2e/test_codigos_proveedor_sync.py — Los códigos de proveedor entre dos dispositivos:
viajan el vínculo, las unidades y el DESVÍNCULO (no resucita), en los dos sentidos, y un
código con "/" no rompe el envío.

    python tests/e2e/test_codigos_proveedor_sync.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, os.path.dirname(__file__))

from sync_sim import Simulador

Q = "SELECT codigo, producto_id AS prod, unidades_por_precio AS u FROM producto_codigo_proveedor WHERE proveedor_id='sy-prov' ORDER BY codigo"


def estado(d):
    return {f["codigo"]: (f["prod"], f["u"]) for f in d.q(Q, [])}


def main():
    with Simulador() as sim:
        pos, admin = sim.pos, sim.admin
        pos.js("""() => {
          const db = window.SGA_DB, now = new Date().toISOString();
          db.run(`INSERT INTO proveedores (id, razon_social, sync_status, updated_at) VALUES ('sy-prov', 'SY', 'pending', ?)`, [now]);
          db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, fecha_alta, fecha_modificacion, sync_status, updated_at)
                  VALUES ('sy-prod', 'SY Producto', 10, 20, 1, ?, ?, 'pending', ?)`, [now, now, now]);
        }""")
        pos.push()
        admin.pull()

        # El módulo se carga con la pantalla de Informes; acá se importa directo
        for d in (pos, admin):
            d.js("""async () => { await import(new URL(location.pathname.includes('admin-pos') ? '../js/modules/codigos_proveedor.js'
                      : 'js/modules/codigos_proveedor.js', location.href).href); }""")

        print("--- Admin-POS carga un código (con '/') y unidades: llega al POS ---")
        admin.js("() => window.SGA_CodigosProveedor.asignar('sy-prov', 'sy-prod', '00/7', { unidades: 6 })")
        admin.push()
        pos.pull()
        assert estado(pos) == {"00/7": ("sy-prod", 6)}, estado(pos)

        print("--- El POS lo cambia: llega a Admin-POS, y el viejo queda desvinculado ---")
        pos.js("() => window.SGA_CodigosProveedor.asignar('sy-prov', 'sy-prod', 'NUEVO')")
        pos.push()
        admin.pull()
        esperado = {"00/7": (None, 6), "NUEVO": ("sy-prod", 6)}
        assert estado(admin) == esperado, estado(admin)

        print("--- Desvincular en Admin-POS: no resucita ---")
        admin.js("() => window.SGA_CodigosProveedor.asignar('sy-prov', 'sy-prod', '')")
        admin.push()
        pos.pull()
        pos.push()
        admin.pull()
        for d in (pos, admin):
            assert estado(d) == {"00/7": (None, 6), "NUEVO": (None, 6)}, estado(d)

        print("OK - codigos de proveedor sincronizan")


if __name__ == "__main__":
    main()

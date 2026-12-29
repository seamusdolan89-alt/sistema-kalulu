"""
tests/e2e/test_control_stock_revision_resueltas.py — Revisión muestra solo lo pendiente.

Pedido del dueño (29/12/2026): al volver a entrar a Revisión veía todo lo ya revisado mezclado con lo
nuevo (la tanda sigue viva mientras quede una línea pendiente). Ahora lo ya aprobado/verificado va
plegado en "Resueltas (N)", cerrado por defecto, y no cuenta en los totales de lo pendiente.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_control_stock_revision_resueltas.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import BASE_URL, block_firebase, enable_dev_mode, login_via_seed

PREPARAR = """([suc, uid]) => {
  const db = window.SGA_DB, M = window.SGA_ControlStock, ts = '2026-01-01T00:00:00.000Z';
  const alta = (id, nombre, codigo, stock) => {
    db.run("INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at) VALUES (?,?,?,?,1,'pending',?)", [id, nombre, 100, 200, ts]);
    db.run("INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?,?,?,1)", ['cb-' + id, id, codigo]);
    db.moverStock({ productoId: id, sucursalId: suc, delta: stock, tipo: 'compra' });
  };
  alta('qa', 'AA Aprobado', '7791120000011', 4);
  alta('qb', 'BB Verificado', '7791120000028', 5);
  alta('qc', 'CC Pendiente', '7791120000035', 7);
  alta('qd', 'DD Pendiente ok', '7791120000042', 3);
  const t = M.abrirTanda({ sucursalId: suc, usuarioId: uid });
  M.registrarConteo({ tandaId: t.id, productoId: 'qa', sucursalId: suc, usuarioId: uid, contado: 6 });
  M.registrarConteo({ tandaId: t.id, productoId: 'qb', sucursalId: suc, usuarioId: uid, contado: 5 });
  M.registrarConteo({ tandaId: t.id, productoId: 'qc', sucursalId: suc, usuarioId: uid, contado: 5 });
  M.registrarConteo({ tandaId: t.id, productoId: 'qd', sucursalId: suc, usuarioId: uid, contado: 3 });
  const ids = p => M.conteoPendiente(p, suc).id;
  M.aprobar([ids('qa'), ids('qb')], uid);
}"""


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        login_via_seed(page)
        js = page.evaluate
        usr = js("() => window.SGA_Auth.getCurrentUser()")
        suc = usr.get("sucursal_id") or "1"
        js("async () => { await import('/js/modules/control_stock_motor.js?v=4'); }")
        js(PREPARAR, [suc, usr["id"]])

        page.goto(f"{BASE_URL}/index.html#control_stock")
        page.wait_for_selector("#cs-tabs")
        page.click('#cs-tabs [data-tab="revision"]')
        page.wait_for_selector("#cs-sec-con")

        con = page.locator("#cs-sec-con").inner_text()
        assert "CC Pendiente" in con
        assert "AA Aprobado" not in con, "lo ya aprobado no se mezcla con lo pendiente"
        assert "Con diferencia (1)" in con, con
        sin = page.locator("#cs-sec-sin").inner_text()
        assert "DD Pendiente ok" in sin and "BB Verificado" not in sin, sin
        assert "Sin diferencia (1)" in sin, sin
        print("OK 1: solo lo pendiente en Sin diferencia / Con diferencia")

        res = page.locator("#cs-sec-res")
        assert "Resueltas (2)" in res.inner_text()
        assert res.locator("table").count() == 0, "plegada por defecto"
        res.locator('[data-rev="plegar-res"]').click()
        txt = page.locator("#cs-sec-res").inner_text()
        assert "AA Aprobado" in txt and "BB Verificado" in txt and "Ajustado" in txt and "Verificado" in txt, txt
        page.locator('#cs-sec-res [data-rev="plegar-res"]').click()
        assert page.locator("#cs-sec-res table").count() == 0
        print("OK 2: Resueltas (2) plegable con lo ya aprobado y verificado")

        assert not errores, errores
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()

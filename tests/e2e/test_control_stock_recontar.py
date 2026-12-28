"""
tests/e2e/test_control_stock_recontar.py — qué hacer con un conteo que "hubo otro ajuste: recontar".

Pedido del dueño (28/12/2026): el sistema ya frena la aprobación cuando, después de contar, hubo otro
ajuste (rotura, ajuste, otro conteo), pero faltaban opciones a partir de ahí:
  1. "Ver ajuste": qué ajuste fue, cuándo, cuánto y quién (panel bajo la línea).
  2. "Recontar ahora": contarlo de nuevo ahí mismo, contra el stock de hoy; reemplaza la línea.
  3. Si no se recuenta, queda pendiente y en el próximo control sale PRIMERO y resaltado en Contar
     (aunque el orden sea por nombre), sin preguntar "sumar o reemplazar" (un recuento siempre reemplaza).
Además: "Aprobar las N diferencias" ya no cuenta las que hay que recontar.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_control_stock_recontar.py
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
  alta('ra', 'AA Papel', '7791110000011', 4);      // se cuenta 6 (+2) y después hay una rotura
  alta('rb', 'BB Yerba', '7791110000028', 5);      // se cuenta 4 (-1), sin otro ajuste
  alta('rc', 'ZZ Fideos', '7791110000035', 7);     // sin conteo
  const t = M.abrirTanda({ sucursalId: suc, usuarioId: uid });
  M.registrarConteo({ tandaId: t.id, productoId: 'ra', sucursalId: suc, usuarioId: uid, contado: 6 });
  M.registrarConteo({ tandaId: t.id, productoId: 'rb', sucursalId: suc, usuarioId: uid, contado: 4 });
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
        stock = lambda pid: js("([p, s]) => window.SGA_ControlStock.stockActual(p, s)", [pid, suc])
        item = lambda pid: js("([p, s]) => window.SGA_ControlStock.conteoPendiente(p, s)", [pid, suc])

        # Otro ajuste del producto DESPUÉS del conteo: una rotura de 1 unidad.
        page.wait_for_timeout(30)
        js("""([suc, uid]) => window.SGA_DB.moverStock({ productoId: 'ra', sucursalId: suc, delta: -1,
              tipo: 'rotura', motivo: 'Se cayó de la góndola', usuarioId: uid })""", [suc, usr["id"]])
        assert stock("ra") == 3
        assert js("([s]) => [...window.SGA_ControlStock.paraRecontar(s)]", [suc]) == ["ra"]

        # ── Revisión ──
        page.goto(f"{BASE_URL}/index.html#control_stock")
        page.wait_for_selector("#cs-tabs")
        js("async () => { await import('/js/modules/control_stock_motor.js?v=4'); }")
        page.click('#cs-tabs [data-tab="revision"]')
        page.wait_for_selector("#cs-sec-con")
        fa = page.locator('#cs-sec-con tr[data-item]', has_text="AA Papel")
        fb = page.locator('#cs-sec-con tr[data-item]', has_text="BB Yerba")
        assert "hubo otro ajuste" in fa.inner_text()
        assert "próximo control" in fa.inner_text(), "avisa que queda pendiente para el próximo control"
        assert fa.locator('[data-rev="aprobar"]').count() == 0, "una línea a recontar no se puede aprobar"
        assert fa.locator('[data-rev="recontar-ahora"]').count() == 1 and fa.locator('[data-rev="ver-ajuste"]').count() == 1
        assert fb.locator('[data-rev="aprobar"]').count() == 1
        assert "Aprobar la diferencia" in page.locator("#cs-sec-con").inner_text(), "solo cuenta la aprobable (1 de 2)"
        print("OK 1: la línea a recontar ofrece Recontar ahora / Ver ajuste y no Aprobar")

        # ── Ver ajuste ──
        fa.locator('[data-rev="ver-ajuste"]').click()
        panel = page.locator("tr.cs-rev-panel")
        txt = panel.inner_text()
        assert "Rotura" in txt and "-1" in txt and "Se cayó de la góndola" in txt, txt
        assert "Stock hoy: 3" in txt, txt
        page.click('tr.cs-rev-panel [data-rev="cerrar-panel"]')
        assert page.locator("tr.cs-rev-panel").count() == 0
        print("OK 2: Ver ajuste muestra qué, cuánto y por qué")

        # ── Recontar ahora ──
        fa.locator('[data-rev="recontar-ahora"]').click()
        assert "Stock en el sistema hoy: 3" in page.locator("tr.cs-rev-panel").inner_text()
        page.fill("input[data-recuento]", "")
        page.click('[data-rev="confirmar-recuento"]')
        assert item("ra")["stock_contado"] == 6, "sin cantidad no cambia nada"
        page.fill("input[data-recuento]", "3")
        page.press("input[data-recuento]", "Enter")
        nuevo = item("ra")
        assert nuevo["stock_contado"] == 3 and nuevo["delta"] == 0 and nuevo["stock_sistema"] == 3, nuevo
        assert js("([s]) => window.SGA_ControlStock.paraRecontar(s).size", [suc]) == 0
        assert js("([i]) => window.SGA_ControlStock.necesitaReconteo(window.SGA_ControlStock.item(i))", [nuevo["id"]]) is False
        assert stock("ra") == 3, "recontar no mueve el stock: eso lo hace Aprobar"
        page.wait_for_selector("#cs-sec-sin")
        assert "AA Papel" in page.locator("#cs-sec-sin").inner_text(), "coincide: pasa a Sin diferencia"
        print("OK 3: Recontar ahora reemplaza la línea contra el stock de hoy")

        # ── Si no se recuenta: primero y resaltado en el próximo control ──
        # Se vuelve a generar el caso con BB Yerba (otro ajuste después de contar).
        page.wait_for_timeout(30)
        js("""([suc, uid]) => window.SGA_DB.moverStock({ productoId: 'rb', sucursalId: suc, delta: 2,
              tipo: 'ajuste_positivo', motivo: 'Aparecieron', usuarioId: uid })""", [suc, usr["id"]])
        page.click('#cs-tabs [data-tab="contar"]')
        page.wait_for_selector("#cs-tabla tr[data-id]")
        ids = page.locator("#cs-tabla tr[data-id]").evaluate_all("els => els.map(e => e.dataset.id)")
        assert ids[0] == "rb", f"lo que hay que recontar va primero aunque el orden sea por nombre: {ids}"
        fila = page.locator('#cs-tabla tr[data-id="rb"]')
        assert "recontar" in fila.get_attribute("class") and "hubo otro ajuste" in fila.inner_text()
        assert fila.locator(".cs-qty").input_value() == "", "no precarga el conteo viejo: hay que contarlo de nuevo"
        print("OK 4: queda primero y resaltado en el próximo control")

        # Contarlo de nuevo reemplaza sin preguntar "sumar o reemplazar".
        page.fill("#cs-scan", "7791110000028")
        page.press("#cs-scan", "Enter")
        fila.locator(".cs-qty").fill("7")
        fila.locator(".cs-qty").press("Enter")
        assert page.locator("#cs-modal").count() == 0 or not page.locator("#cs-modal").is_visible(), "no pregunta sumar/reemplazar"
        n = item("rb")
        assert n["stock_contado"] == 7 and n["stock_sistema"] == 7 and n["delta"] == 0, n
        assert js("([s]) => window.SGA_ControlStock.paraRecontar(s).size", [suc]) == 0
        print("OK 5: el recuento reemplaza al anterior sin preguntar")

        assert not errores, errores
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()

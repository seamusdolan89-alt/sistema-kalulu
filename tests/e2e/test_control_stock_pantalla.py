"""
tests/e2e/test_control_stock_pantalla.py — pantalla de Control de Stock, con la UI real del POS.

  1. Escanear resalta el producto y deja el cursor en "contado"; si coincide queda OK.
  2. Con diferencia: volver a contar o confirmar. Contar de nuevo pregunta sumar/reemplazar.
  3. Escanear con el cursor en "contado" salta al otro producto (no carga el codigo como cantidad).
  4. Grupo de sustitutos: referencia en negrita, expandir, total; escanear un miembro abre el grupo.
  5. Venta reciente: pregunta si fue antes o despues de contar. Compra pausada: se resalta.
  6. Desglose por ubicacion (todas obligatorias). Filtros.
  7. Terminar tanda -> Revision: OK masivo, editar, aprobar; el stock queda ajustado.
  8. Sin el permiso de ver el sistema se cuenta a ciegas.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_control_stock_pantalla.py [carpeta_para_capturas]
"""
import json
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import BASE_URL, block_firebase, enable_dev_mode, login_via_seed

PREPARAR = """(suc) => {
  const db = window.SGA_DB, ts = '2026-01-01T00:00:00.000Z';
  db.run("INSERT INTO categorias (id, nombre, sync_status, updated_at) VALUES ('cat-z', 'ZZ Bebidas', 'pending', ?)", [ts]);
  const alta = (id, nombre, codigo, stock, costo, precio, cat) => {
    db.run("INSERT INTO productos (id, nombre, costo, precio_venta, categoria_id, activo, sync_status, updated_at) VALUES (?,?,?,?,?,1,'pending',?)",
      [id, nombre, costo, precio, cat, ts]);
    db.run("INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?,?,?,1)", ['cb-' + id, id, codigo]);
    db.moverStock({ productoId: id, sucursalId: suc, delta: stock, tipo: 'compra' });
  };
  alta('za', 'ZZ Agua 500ml', '7790000000011', 10, 100, 200, 'cat-z');
  alta('zb', 'ZZ Gaseosa Cola', '7790000000028', 5, 50, 900, 'cat-z');
  alta('zc', 'ZZ Gaseosa Lima', '7790000000035', 8, 50, 900, 'cat-z');
  alta('zd', 'ZZ Yerba', '7790000000042', 3, 20, 5000, null);
  // categoría cargada dos veces: el filtro tiene que mostrar una sola
  db.run("INSERT INTO categorias (id, nombre, sync_status, updated_at) VALUES ('cat-z2', 'zz bebidas ', 'pending', ?)", [ts]);
  db.run("UPDATE productos SET categoria_id = 'cat-z2' WHERE id = 'zc'");
  window.SGA_GruposSustitutos.agruparConReferencia(['zc'], 'zb');
  db.run("INSERT INTO compras_pausadas (id, sucursal_id, snapshot, created_at, updated_at) VALUES ('p1', ?, ?, ?, ?)",
    [suc, JSON.stringify({ items: [{ productoId: 'zd', cantidad: 6 }] }), ts, ts]);
}"""


def main():
    capturas = sys.argv[1] if len(sys.argv) > 1 else None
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
        suc = js("() => window.SGA_Auth.getCurrentUser().sucursal_id || '1'")
        js("async () => { await import('/js/modules/grupos_sustitutos.js'); await import('/js/modules/control_stock_motor.js?v=4'); }")
        js(PREPARAR, suc)

        stock = lambda pid: js("([p, s]) => window.SGA_ControlStock.stockActual(p, s)", [pid, suc])
        item = lambda pid: js("([p, s]) => window.SGA_ControlStock.conteoPendiente(p, s)", [pid, suc])
        fila = lambda pid: page.locator(f'#cs-tabla tr[data-id="{pid}"]')
        qty = lambda pid: fila(pid).locator(".cs-qty")
        boton_modal = lambda texto: page.locator("#cs-modal button", has_text=texto).click()

        def foto(nombre):
            if capturas:
                page.screenshot(path=os.path.join(capturas, nombre + ".png"))

        def escanear(codigo):
            page.fill("#cs-scan", codigo)
            page.press("#cs-scan", "Enter")

        page.goto(f"{BASE_URL}/index.html#control_stock")
        page.wait_for_selector("#cs-scan")
        js("async () => { await import('/js/modules/control_stock_motor.js?v=4'); }")

        # 1
        assert not page.locator("#cs-pausar").is_visible(), "sin nada contado no hay que pausar"
        escanear("7790000000011")
        assert qty("za").evaluate("e => e === document.activeElement"), "el cursor va a 'contado'"
        assert "activa" in fila("za").get_attribute("class")
        qty("za").fill("10")
        qty("za").press("Enter")
        assert "OK" in fila("za").inner_text()
        assert page.evaluate("() => document.activeElement.id") == "cs-scan"
        assert item("za")["delta"] == 0
        print("OK 1: escanear, contar y coincidir")

        # 2
        escanear("7790000000042")
        assert "compra pausada" in fila("zd").inner_text()
        qty("zd").fill("9")
        qty("zd").press("Enter")
        assert "+6" in page.locator(".cs-panel").inner_text() and item("zd") is None
        foto("1-diferencia")
        page.click('.cs-panel [data-acc="recontar"]')
        assert qty("zd").input_value() == "" and item("zd") is None
        qty("zd").fill("2")
        qty("zd").press("Enter")
        page.keyboard.press("Enter")          # foco en "Confirmar diferencia"
        assert item("zd")["delta"] == -1 and stock("zd") == 3, "queda anotada, sin ajustar"
        qty("zd").fill("1")
        qty("zd").press("Enter")
        boton_modal("Sumar")
        assert item("zd")["stock_contado"] == 3 and item("zd")["delta"] == 0
        qty("zd").fill("2")
        qty("zd").press("Enter")
        page.keyboard.press("Escape")
        assert page.locator("#cs-modal").count() == 0 and item("zd")["stock_contado"] == 3
        qty("zd").fill("2")
        qty("zd").press("Enter")
        boton_modal("Reemplazar")
        page.click('.cs-panel [data-acc="aceptar"]')
        assert (item("zd")["stock_contado"], item("zd")["delta"]) == (2, -1)
        print("OK 2: recontar, confirmar diferencia, sumar o reemplazar")

        # 3
        escanear("7790000000011")
        qty("za").fill("7790000000042")
        qty("za").press("Enter")
        assert qty("zd").evaluate("e => e === document.activeElement")
        assert qty("za").input_value() == "10" and item("za")["stock_contado"] == 10
        print("OK 3: escanear desde el campo de cantidad salta de producto")

        # 4
        assert "ref" in fila("zb").get_attribute("class") and fila("zc").count() == 0
        escanear("7790000000035")
        assert "miembro" in fila("zc").get_attribute("class")
        assert qty("zc").evaluate("e => e === document.activeElement")
        total = page.locator("#cs-tabla tr", has_text="Total del grupo")
        assert "13" in total.inner_text() and "0 de 2" in total.inner_text(), total.inner_text()
        print("OK 4: grupo de sustitutos")

        # 5
        js("([s]) => window.SGA_DB.moverStock({productoId: 'zc', sucursalId: s, delta: -2, tipo: 'venta'})", [suc])
        qty("zc").fill("8")
        qty("zc").press("Enter")
        boton_modal("Después de contar")
        assert item("zc")["delta"] == 0 and item("zc")["stock_sistema"] == 8, item("zc")
        assert "al contar: 8" in fila("zc").inner_text()
        foto("2-grupo")
        print("OK 5: venta reciente y compra pausada")

        # 6
        # sin ubicaciones cargadas el botón igual está, y deja crearlas ahí mismo
        escanear("7790000000028")
        fila("zb").locator('[data-acc="desglosar"]').click()
        page.click('[data-acc="crear-ubicaciones"]')
        campos = page.locator(".cs-panel input[data-ubic]")
        campos.nth(0).fill("3")
        campos.nth(0).press("Enter")
        campos.nth(1).press("Enter")
        assert item("zb") is None, "con una ubicacion vacia no se confirma"
        campos.nth(1).fill("1")
        foto("3-desglose")
        campos.nth(1).press("Enter")
        page.click('.cs-panel [data-acc="aceptar"]')
        assert (item("zb")["stock_contado"], item("zb")["delta"]) == (4, -1)
        assert [d["cantidad"] for d in json.loads(item("zb")["desglose"])] == [3, 1]

        visibles = lambda: [x for x in ("za", "zb", "zd") if fila(x).count()]
        page.fill("#cs-min", "800")
        page.fill("#cs-max", "1000")
        assert visibles() == ["zb"] or visibles() == ["zb", "zd"], visibles()
        page.fill("#cs-min", "")
        page.fill("#cs-max", "")
        page.click('[data-multi="categorias"] summary')
        assert page.locator('[data-multi="categorias"] label', has_text="ZZ Bebidas").count() == 1
        page.check('[data-multi="categorias"] input[value="zz bebidas"]')
        assert fila("za").count() and fila("zb").count() and not fila("zd").count()
        page.uncheck('[data-multi="categorias"] input[value="zz bebidas"]')
        page.click('[data-multi="categorias"] summary')
        page.check("#cs-solo")
        assert visibles() == ["za", "zb", "zd"]
        foto("4-tanda")
        page.uncheck("#cs-solo")
        print("OK 6: desglose y filtros")

        # sugeridos: el negativo primero, despues el que queda poco y se vende
        js("([s]) => { const m = (p, d, t) => window.SGA_DB.moverStock({productoId: p, sucursalId: s, delta: d, tipo: t});"
           " m('zc', -20, 'compra_edicion'); }", [suc])
        js("([s]) => window.SGA_DB.moverStock({productoId: 'zd', sucursalId: s, delta: -1, tipo: 'venta'})", [suc])
        page.click('[data-tab="contar"]')
        page.select_option("#cs-orden", "sugeridos")
        filas = page.locator("#cs-tabla tr[data-id]")
        orden = [filas.nth(i).get_attribute("data-id") for i in range(filas.count())]
        cabezas = [x for x in orden if x != "zc"]
        assert cabezas[:2] == ["zb", "zd"], orden       # zb encabeza el grupo con un miembro en negativo
        assert "queda poco y se vende" in fila("zd").inner_text()
        page.select_option("#cs-orden", "nombre")
        js("([s]) => { const m = (p, d, t) => window.SGA_DB.moverStock({productoId: p, sucursalId: s, delta: d, tipo: t});"
           " m('zc', 20, 'compra_edicion'); m('zd', 1, 'anulacion_venta'); }", [suc])
        page.click('[data-tab="contar"]')
        print("OK sugeridos")

        # 7
        page.click("#cs-terminar")
        boton_modal("Terminar tanda")
        page.wait_for_selector('[data-rev="ok-todos"]')
        foto("5-revision")
        sec_sin, sec_con = page.locator("#cs-sec-sin"), page.locator("#cs-sec-con")
        assert sec_sin.locator("tbody tr").count() == 2 and sec_con.locator("tbody tr").count() == 2
        assert "ZZ Agua 500ml" in sec_sin.inner_text()
        assert sec_sin.bounding_box()["y"] < sec_con.bounding_box()["y"], "primero las sin diferencia"
        page.click('[data-rev="ok-todos"]')
        assert sec_sin.count() == 0, "despues del OK lo verificado sale de lo pendiente"
        sec_res = page.locator("#cs-sec-res")
        assert "Resueltas (2)" in sec_res.inner_text() and sec_res.locator("tbody tr").count() == 0
        sec_res.locator('[data-rev="plegar-res"]').click()
        assert sec_res.locator("tbody tr").count() == 2 and "Verificado" in sec_res.inner_text()
        sec_res.locator('[data-rev="plegar-res"]').click()
        foto("9-secciones")
        assert page.locator("#cs-body tr[data-item]").count() == 2
        editar = page.locator("#cs-body tr", has_text="ZZ Yerba").locator("[data-editar]")
        editar.fill("1")
        editar.press("Tab")
        assert item("zd")["delta"] == -2 and item("zd")["contado_original"] == 2
        page.click('[data-rev="todas"]')
        boton_modal("Aprobar y ajustar")
        assert [stock(x) for x in ("za", "zb", "zc", "zd")] == [10, 4, 6, 1]
        assert "No hay conteos pendientes" in page.locator("#cs-body").inner_text()
        vista = page.frame_locator("#cs-informe-vista").locator("body")
        vista.wait_for()
        assert "ZZ Yerba" in vista.inner_text() and "Productos contados" in vista.inner_text()
        js("() => { window.__pdf = null; window.SGA_Impresion.imprimirHTML = h => { window.__pdf = h; return Promise.resolve(); }; }")
        page.click('[data-rev="pdf"]')
        assert "ZZ Yerba" in js("() => window.__pdf")
        assert vista.inner_text().lower().count("zz bebidas") == 1, "categoria repetida en el informe"
        foto("8-informe-revision")
        # se cierra, se puede volver a abrir, y no sigue ahi al volver a la pestaña
        page.click('[data-rev="cerrar-informe"]')
        assert page.locator("#cs-informe-vista").count() == 0
        assert "Informes anteriores" in page.locator("#cs-informe").inner_text()
        page.select_option("#cs-informe-sel", index=1)
        assert page.locator("#cs-informe-vista").count() == 1
        page.click('[data-tab="contar"]')
        page.click('[data-tab="revision"]')
        assert page.locator("#cs-informe-vista").count() == 0, "no queda el informe viejo a la vista"
        page.click('[data-tab="contar"]')
        page.select_option("#cs-ultimo", "nunca")
        assert not fila("za").count() and not fila("zd").count()
        page.select_option("#cs-ultimo", "")
        print("OK 7: revision, OK masivo, edicion y ajuste")

        # 8
        js("() => { const o = window.SGA_Permisos.can.bind(window.SGA_Permisos);"
           " window.SGA_Permisos.can = k => k === 'can_control_stock_ver_sistema' ? false : o(k); }")
        js("() => { location.hash = '#inicio'; }")
        page.wait_for_selector("#cs-root", state="detached")
        js("() => { location.hash = '#control_stock'; }")
        page.wait_for_selector("#cs-scan")
        assert "stock sistema" not in page.locator("#cs-tabla").inner_text().lower()
        escanear("7790000000011")
        qty("za").fill("7")
        qty("za").press("Enter")
        panel = page.locator(".cs-panel").inner_text()
        assert "No coincide" in panel and "10" not in panel, panel
        foto("6-ciego")

        # modo empleado, con un admin logueado
        js("() => { window.SGA_Permisos.can = () => true; location.hash = '#inicio'; }")
        page.wait_for_selector("#cs-root", state="detached")
        js("() => { location.hash = '#control_stock'; }")
        page.wait_for_selector("#cs-modo")
        page.click("#cs-modo")
        assert "stock sistema" not in page.locator("#cs-tabla").inner_text().lower()
        assert not page.locator('[data-tab="revision"]').is_visible()
        page.fill("#cs-scan", "gaseosa")
        page.wait_for_selector("#cs-dd .sri")
        assert "Stock" not in page.locator("#cs-dd").inner_text()
        page.press("#cs-scan", "Escape")
        page.click("#cs-modo")
        assert "stock sistema" in page.locator("#cs-tabla").inner_text().lower()
        assert page.locator('[data-tab="revision"]').is_visible()
        print("OK 8: conteo a ciegas")

        assert js("() => window.SGA_DB.verificarIntegridadStock()") == []

        # informe
        page.evaluate("() => { window.location.hash = 'informes'; }")
        page.wait_for_selector("#inf-sel-reporte")
        page.select_option("#inf-sel-reporte", "control_stock")
        hoy = js("() => new Date().toLocaleDateString('sv-SE')")
        page.fill("#inf-desde", hoy)
        page.fill("#inf-hasta", hoy)
        page.click("#inf-btn-generar")
        page.wait_for_selector("#inf-btn-pdf")
        texto = page.locator("#inf-results").inner_text()
        for esperado in ("Productos contados", "Faltante a costo", "Por categoría", "ZZ Yerba", "ZZ Bebidas"):
            assert esperado.lower() in texto.lower(), (esperado, texto[:1500])
        d = js("""async (s) => { const M = await import('/js/modules/control_stock_informe.js?v=2');
          const r = M.analizar({ sucursalId: s, desde: '2000-01-01', hasta: '2100-01-01' });
          return { resumen: r.resumen, cob: r.cobertura[0].productos, tandas: r.tandas.length }; }""", suc)
        r = d["resumen"]
        # za 0, zc 0, zd -2 (costo 20), zb -1 (costo 50)
        assert (r["contados"], r["sinDif"], r["faltante"]["unidades"], r["faltante"]["costo"], r["neto"]) == (4, 2, 3, 90, -90), r
        assert d["cob"] == 4 and d["tandas"] == 1, d
        js("() => { window.__pdf = null; window.SGA_Impresion.imprimirHTML = h => { window.__pdf = h; return Promise.resolve(); }; }")
        page.click("#inf-btn-pdf")
        assert "ZZ Yerba" in js("() => window.__pdf")
        foto("7-informe")
        print("OK informe: totales, pantalla y PDF")

        # 10: contar por unidad de compra
        js("([s]) => { const db = window.SGA_DB; db.run(\"INSERT INTO productos (id, nombre, costo, precio_venta, unidad_compra,\""
           " + \" unidades_por_paquete_compra, activo, sync_status, updated_at) VALUES ('ze','ZZ Cerveza lata',100,200,'Pack',6,1,'pending','2026-01-01')\");"
           " db.run(\"INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES ('cb-ze','ze','7790000000059',1)\");"
           " db.moverStock({productoId: 'ze', sucursalId: s, delta: 20, tipo: 'compra'}); }", [suc])
        page.goto(f"{BASE_URL}/index.html#control_stock")
        page.wait_for_selector("#cs-scan")
        packs = fila("ze").locator(".cs-pack")
        escanear("7790000000059")
        assert packs.evaluate("e => e === document.activeElement"), "el cursor arranca en los packs"
        assert "Pack ×6" in fila("ze").inner_text()
        assert fila("za").locator(".cs-pack").count() == 0, "sin unidades por pack no se piden packs"
        packs.fill("2")
        packs.press("Enter")
        assert qty("ze").evaluate("e => e === document.activeElement") and item("ze") is None
        qty("ze").fill("3")
        assert "= 15" in fila("ze").inner_text()
        qty("ze").press("Enter")
        assert "-5" in page.locator(".cs-panel").inner_text()
        assert (packs.input_value(), qty("ze").input_value()) == ("2", "3")
        page.click('.cs-panel [data-acc="aceptar"]')
        assert (item("ze")["stock_contado"], item("ze")["delta"]) == (15, -5)
        assert (packs.input_value(), qty("ze").input_value()) == ("2", "3")
        foto("10-packs")
        # sumar otro pack
        packs.fill("1")
        qty("ze").fill("")
        qty("ze").press("Enter")
        boton_modal("Sumar")
        page.click('.cs-panel [data-acc="aceptar"]')
        d = json.loads(item("ze")["desglose"])[0]
        assert (item("ze")["stock_contado"], d["packs"], d["sueltas"]) == (21, 3, 3), d
        # escanear con el cursor en los packs salta al otro producto
        packs.fill("7790000000011")
        packs.press("Enter")
        assert qty("za").evaluate("e => e === document.activeElement") and item("ze")["stock_contado"] == 21
        # packs + sueltas por ubicacion
        fila("ze").locator('[data-acc="desglosar"]').click()
        campos = page.locator(".cs-panel input[data-ubic]")
        assert campos.count() == 4
        for i, v in enumerate(["1", "2", "2", ""]):
            campos.nth(i).fill(v)
        assert page.locator("#cs-total").inner_text() == "20"
        foto("11-packs-ubicacion")
        campos.nth(3).press("Enter")
        boton_modal("Reemplazar")
        assert (item("ze")["stock_contado"], item("ze")["delta"]) == (20, 0)
        assert [x["cantidad"] for x in json.loads(item("ze")["desglose"])] == [8, 12]
        page.click('[data-tab="revision"]')
        page.wait_for_selector("#cs-sec-sin tbody tr")
        texto = page.locator("#cs-sec-sin").inner_text()
        assert "Góndola: 1 Pack ×6 + 2 sueltas" in texto and "Depósito: 2 Pack ×6" in texto, texto
        foto("12-revision-packs")
        print("OK 10: conteo por pack + sueltas, tambien por ubicacion")

        # 11: pausar para atender y retomar
        page.click('[data-tab="contar"]')
        page.fill("#cs-min", "100")
        page.click("#cs-modo")                       # modo empleado
        escanear("7790000000059")
        packs.fill("2")
        qty("ze").fill("1")
        page.click("#cs-pausar")
        page.wait_for_selector("#cs-root", state="detached")
        page.wait_for_selector("#pos-search-input", state="attached")
        assert js("() => location.hash") == "#pos/nueva-venta"
        page.wait_for_selector("#modal-apertura:not(.hidden), #pos-sale:not(.hidden)")
        # se lo llevan mientras tanto, y la pausa dura mas que la ventana normal de 15 minutos
        js("""([s]) => {
          window.SGA_DB.moverStock({ productoId: 'ze', sucursalId: s, delta: -6, tipo: 'venta',
            fecha: new Date(Date.now() - 20 * 60000).toISOString() });
          const k = Object.keys(sessionStorage).find(x => x.startsWith('sga_control_pausa'));
          const g = JSON.parse(sessionStorage.getItem(k));
          g.borrador.ze.desde = Date.now() - 30 * 60000;
          sessionStorage.setItem(k, JSON.stringify(g));
        }""", [suc])
        js("() => { location.hash = '#control_stock'; }")
        page.wait_for_selector("#cs-scan")
        assert (packs.input_value(), qty("ze").input_value()) == ("2", "1"), "lo escrito sigue ahi"
        assert "= 13" in fila("ze").inner_text()
        assert page.input_value("#cs-min") == "100", "los filtros tambien"
        assert "stock sistema" not in page.locator("#cs-tabla").inner_text().lower(), "sigue en modo empleado"
        foto("13-retomado")
        qty("ze").press("Enter")
        boton_modal("Sumar")
        boton_modal("Después de contar")
        page.click('.cs-panel [data-acc="recontar"]')
        # pausar con el desglose a medio completar
        fila("ze").locator('[data-acc="desglosar"]').click()
        campos.nth(2).fill("4")
        page.click("#cs-pausar")
        page.wait_for_selector("#cs-root", state="detached")
        # esperar a que el POS termine de abrir: cambiar de pantalla antes pisa las dos cargas
        page.wait_for_selector("#modal-apertura:not(.hidden), #pos-sale:not(.hidden)")
        js("() => { location.hash = '#control_stock'; }")
        page.wait_for_selector(".cs-panel input[data-ubic]")
        assert campos.nth(2).input_value() == "4"
        print("OK 11: pausar + nueva venta, y retomar")

        # 12: a pantalla completa, con Volver
        tapa = "() => document.elementFromPoint(20, 300).closest('#cs-root') !== null"
        assert js(tapa), "tapa el menu lateral"
        foto("14-pantalla-completa")
        page.click("#cs-volver")
        page.wait_for_selector("#cs-root", state="detached")
        assert js("() => location.hash") == "#inicio"
        js("() => { location.hash = '#control_stock'; }")
        page.wait_for_selector("#cs-scan")
        print("OK 12: pantalla completa y Volver")

        # 9
        ctx2 = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx2.route("**/*", block_firebase)
        enable_dev_mode(ctx2)
        adm = ctx2.new_page()
        adm.on("pageerror", lambda e: errores.append(str(e)))
        login_via_seed(adm, admin_pos=True, wait_target="productos")
        adm.goto(f"{BASE_URL}/admin-pos/index.html#configuracion")
        adm.fill("#cfg-ubic-nombre", "Cámara")
        adm.click("#cfg-btn-nueva-ubic")
        assert "Cámara" in adm.locator("#cfg-ubic-list").inner_text()
        adm.goto(f"{BASE_URL}/admin-pos/index.html#control_stock")
        adm.wait_for_selector('#cs-tabs [data-tab="revision"]')
        assert adm.locator('#cs-tabs [data-tab="contar"]').count() == 0
        assert "No hay conteos pendientes" in adm.locator("#cs-body").inner_text()
        print("OK 9: Admin-POS muestra solo la revision; ubicaciones desde Configuracion")
        assert not errores, errores
        browser.close()
    print("\nTODO OK")


if __name__ == "__main__":
    main()

# Plan — módulo Control de Stock (conteo por tandas)

Pedido del dueño: 13/12/2026. Estado: **los 4 pasos están en `dev` (no publicado). Falta probarlo en el local.**
"Sugeridos" es un orden de la lista (ver `prioridades()` en el motor).

## Alcance
Pantalla nueva `control_stock` (POS y Admin-POS). Contar de a tandas, revisar, ajustar e informar.
Permisos finos quedan para después; por ahora editar/aprobar = solo admin.

## Lista
- Columnas: código, descripción, stock sistema, stock contado, diferencia, acciones.
- Referencia de grupo en negrita + botón expandir: miembros con sus campos, y total del grupo.
  Leer grupos solo por `SGA_GruposSustitutos`. Buscar/escanear solo por `SGA_Buscador`.
- Filtros (selección múltiple): categoría, proveedor principal, rango de precio de venta,
  último control (incluye "nunca").
- "Sugeridos": stock negativo, poco stock con ventas, diferencias anteriores, nunca/hace más tiempo.

## Conteo
1. Escanear -> resalta la fila (expande el grupo si es miembro) -> tipear -> Enter.
2. Coincide: queda "OK". No coincide: recontar o confirmar la diferencia.
3. Se guarda contado, stock del sistema en ese momento, **delta**, hora, usuario y costo.
4. Ventas del producto en los últimos ~15 min: preguntar si fueron antes o después de contar.
5. Ya contado en la tanda: "sumar" (góndola + depósito) o "reemplazar".
6. Un solo conteo pendiente por producto (contar de nuevo lo reemplaza), para no ajustar dos veces.
7. Avisar si el producto está en una compra pausada.
8. La tanda queda en la base (sobrevive a cerrar la pantalla).

## Revisión
- Aprobar en bloque los sin diferencia (queda "verificado el <fecha>").
- Con diferencia: aprobar de a uno o en bloque; admin puede editar lo contado (se guarda el original);
  descartar línea para recontar.
- Aviso si hubo movimientos después del conteo. Ventas/compras no afectan (se aplica delta).
  Otro ajuste de stock posterior (rotura, ajuste, otro conteo) obliga a recontar.
- Grupos: mostrar neto y bruto (+3/-3 suele ser mal escaneo).
- Lo no contado nunca se toca.

## Datos
- Tablas nuevas `control_stock_tandas` y `control_stock_items` (ids uuid, `sync_status`,
  `updated_at`), registradas en `js/sync.js` en ambos sentidos; items como filas propias.
- Ajuste: `moverStock` (delta, `tipo:'ajuste_conteo'`), nunca `setStockAbsoluto`.
  Id de movimiento determinístico `control:<itemId>` para que dos compus no lo apliquen dos veces
  (hay que agregar la opción de id a `moverStock`).
- No usar `stock_ajustes` (su CHECK de tipo no lo admite) ni `consumo_interno`.

## Informe (Informes -> Controles de Stock + PDF por impresión nativa)
Productos contados y % sin diferencia; faltantes y sobrantes por separado (unidades y $ a costo),
neto y bruto; valor a precio de venta; por categoría y proveedor; mayores diferencias; reincidentes;
sin costo ("sin valorizar", no $0); quién contó, quién aprobó; % del catálogo controlado en 30/90 días.

## Etapas
1. Tablas + sync (test de dos dispositivos, convergencia).
2. Pantalla de conteo.
3. Revisión y ajustes.
4. Informe y PDF.
Cada una con sus tests e2e, en `dev`. Al tocar db.js/sync.js subir `?v=N` en las tres entradas;
sumar pantalla a `sw.js` (las dos copias), router y menú de `app.js`.

## Pendiente de confirmar
- Se cuenta en el POS del local; se revisa en cualquiera de las dos.
- Mostrar el stock del sistema mientras se cuenta (pedido). Ocultarlo a empleados: con los permisos.

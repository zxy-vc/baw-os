# Ensayo local de integración del 10 de diciembre de 2026

**Los 14 PR juntos compilan. La suite completa sigue roja por 81 pruebas de contrato de #188.** El primer fallo ya aparece al combinar #185 y #188. Hay más incompatibilidades al incorporar #187 y #198. Cambiar el orden por sí solo no las resuelve.

Base de la corrida `dbdd2d41f2ac1853a4af0f68672f798db495caf3`. Se fijó cada `headRefOid` el 10-dic a las 13:41 UTC. El segundo padre de cada merge es exactamente el SHA de su fila. Las comprobaciones usaron Node 20.20.2, dependencias del lockfile y datos sintéticos. Las pruebas se ejecutaron con red local aislada. El build usó los placeholders de CI y sólo tuvo salida para descargar las fuentes de Google.

## Integración en el orden solicitado

«TS ✓» indica la salida 0 de `npm run typecheck` inmediatamente después de ese merge. Los resultados de ejecución están debajo de la tabla.

| PR | SHA de la cabeza fijada | Merge | Resultado | Conflicto y resolución |
|---|---|---|---|---|
| #180 | `b8562e238959f18de5f6fa1412c03b2ee8a441fe` | `8cc7d30` | TS ✓ | Limpio. Manifiesto de 76 migraciones. |
| #185 | `00de3628269c345cb7316f4d63311222ee56683c` | `eb04fa6` | TS ✓ | Limpio. Archivado por organización. |
| #191 | `4def479d7377aa4665ee861a8489c4aeef549f98` | `364f277` | TS ✓ | Limpio. Resolución de organización por solicitud. |
| #199 | `f283465e02a5705155fd8fbfa10c29228e3d4eac` | `7755922` | TS ✓ | Limpio sobre #191. Ajustes de endpoints legacy. |
| #183 | `90cca2b3605daddecfde2071bddb0cd300cb817b` | `0bd73c2` | TS ✓ | Limpio. Lista de aprobadores de Discord por organización. |
| #188 | `ac1a6a47b08a4c4ee96098e5c73059695e546ef7` | `51d9728` | TS ✓ | Limpio en Git. Su contrato entra en conflicto con #185 en ejecución. |
| #187 | `f6d39e0a28b338e88f9a5982f791e42e59995d5d` | `a5f06a3` | TS ✓ | Con conflicto. En `tests/helpers/fake-supabase.ts`, #191 y #187 añadían estado al mismo bloque. Se conservaron tanto el retorno condicionado a `select()` como `upsert` y la unicidad simulada. |
| #198 | `0f66cffc0837a463900e0e14b7f392cb5951f96a` | `e58e4aa` | TS ✓ | Con conflictos. Cuatro archivos, detallados abajo. Se mantuvieron los permisos, la cascada por org y la ejecución única. |
| #186 | `870c41482a4c993497bdd87ac4e68e8fa0dd0c63` | `e979544` | TS ✓ | Con conflicto. En `tests/helpers/fake-supabase.ts` coincidieron `is`, comparadores, `or` y paginación. Se combinaron la evaluación de disponibilidad y los rangos opcionales de #198 con la semántica de escritura, conteo y búsquedas legacy de #191. |
| #197 | `be84490d59c1628491148261c8f4abaed2ccb8fa` | `346ab89` | TS ✓ | Con conflictos. Siete archivos, detallados abajo. Cada operación conserva un solo mecanismo de reserva. |
| #189 | `f8ba807184d93c552c81cbd5886a2044d0278127` | `7fd197f` | TS ✓ | Limpio en Git. La fixture RLS original falla con la tabla nueva de #183. Véase la reconstrucción local. |
| #181 | `b7cf47cb56ef1b0392a927ef637ad42cc6b5f10c` | `65bfec9` | TS ✓ | Limpio. Selección de agentes disponibles para el chat. |
| #205 | `4d844b10441b938d35d5b6bb3186a5cdd3ca32a0` | `feed527` | TS ✓ | Limpio. Cobranza y estado de WhatsApp. |
| #206 | `4888bad654939d8d452f5f78f093afa7a18df985` | `9ff2e3b` | TS ✓ | Limpio. Descarga de factura desde el portal. |

### Resoluciones de #198

| Archivo | Causa y resolución |
|---|---|
| `src/app/api/agents/discord-interactions/route.ts` | #183 autoriza al remitente según la org de la aprobación. #198 mueve el grant/deny a un ejecutor con reclamo atómico. Se valida al aprobador antes de llamar al ejecutor, se le pasa la org autorizada y se conserva el aviso si falla guardar el resultado después de ejecutar. Los botones de aprobación quedan fuera de la cola del agente. |
| `src/lib/agents/v1/dispatcher.ts` | #185 introdujo la comprobación compartida de pertenencia y el argumento de org al archivar. Se usan ambos con el resultado «sin efecto» de #198 cuando la entidad es ajena o inexistente. |
| `src/lib/lifecycle.ts` | Ambos lados propagan fallos parciales de la cascada. La versión de #185 ya propagaba el error y acotaba las unidades por org. Se conservó esa implementación. |
| `tests/helpers/fake-supabase.ts` | Los filtros estrictos de `is` de #191 y los rangos opcionales de #198 se agregaban al mismo predicado. Se aplican ambos y se conserva una sola implementación de `is`. |

La adaptación de firmas y auditoría también alcanzó `src/lib/agents/v1/approval-execution.ts`, `tests/agents/single-execution.test.ts` y `tests/agents/discord-approvals.test.ts`. La prueba de guardado fallido inyecta el fallo después del reclamo. Comprueba que se conserva la identidad Discord en el run y que la acción ya ejecutada permanece reclamada.

### Resoluciones de #197

| Archivo | Causa y resolución |
|---|---|
| `src/app/api/admin/approvals/[id]/grant/route.ts` | #198 delega el grant general y #197 agrega el grant recuperable de un PATCH. Tras la autenticación y la lectura por org, las acciones PATCH entran a su resolutor y el resto al ejecutor de #198. |
| `src/app/api/v1/approvals/[id]/grant/route.ts` | Mismo solapamiento. Se conservó el control de credenciales de #187 antes de seleccionar el resolutor. |
| `src/app/api/agents/discord-interactions/route.ts` | #197 necesita los campos del PATCH y comprueba la org configurada y el agente del botón. Se conservaron esas comprobaciones después de la autorización de #183 y antes de ejecutar. El resto sigue por #198. |
| `src/lib/agents/v1/dispatcher.ts` | Ambos amplían el resultado de despacho. Se conservaron `noEffect`, `errorStatus` y el registro de acciones PATCH. |
| `src/lib/agents/v1/handler.ts` | Ambos reclaman la escritura antes de ejecutarla. Se compuso el flujo con la prueba humana de #187, la acción derivada del cuerpo y la recuperación de aprobación/auditoría de #197. El PATCH usa su reserva de recurso. Las demás escrituras usan la de #198. |
| `src/lib/agents/v1/idempotency.ts` | Los dos mecanismos comparten tabla y archivo. Se conservaron sus prefijos y estados, la compatibilidad de replay de #198 y los recibos de auditoría de #197. |
| `tests/helpers/fake-supabase.ts` | Se integraron `match`, el identificador del reclamo dentro de `result`, los valores por defecto de aprobaciones y el upsert que ignora duplicados con los filtros, conteos y la unicidad ya integrados. |

## Comprobaciones finales

Se verificó el árbol de código y fixtures `b38ab96`.

| Comando | Resultado |
|---|---|
| `npm run typecheck` | Salida 0 en las 14 integraciones y en la comprobación final, incluidos los tipos generados por Next.js. |
| `npm test` | Salida 1 en Vitest. De 2,505 casos, 2,373 pasaron, 81 fallaron, 40 tuvieron el fallo esperado y 11 son TODO. Fallaron 11 de 52 archivos, todos en `tests/v1-contract/`. |
| Suites shell de `npm test` | Se ejecutaron por separado porque el script se detiene en Vitest. Las tres terminaron con salida 0 (`tests/v1/run-all.sh`, `tests/public-booking/run-all.sh` y `tests/agents/run-all.sh`). |
| `npm run build` | Salida 0 con el entorno de `.github/workflows/ci.yml`. Next.js compiló y generó las 108 páginas estáticas. El lint emitió 17 advertencias. |
| Job local `db-reset` | Salida 0 en el reset, la comparación exacta de versiones y las dos ejecuciones RLS. |

### Bisección de las pruebas

En checkouts desechables se repitieron las suites afectadas con las mismas dependencias. La tabla cuenta aserciones rojas. Los casos `it.fails` que pasan inesperadamente también hacen fallar Vitest.

| Punto de la secuencia | Rojas | Qué cambió |
|---|---:|---|
| #188 aislado | 0 | Referencia de sus 781 casos. |
| Hasta #188, tras #185 | 2 | El archivado respeta la org. El síntoma antiguo y la aserción marcada como fallo esperado quedan desactualizados. El par aislado #185 + #188 reproduce las dos. |
| Hasta #187 | 76 | El arnés de #188 usa agentes con `approvals:resolve` y presupone que llegan al grant/deny. #187 los rechaza antes de consultar la aprobación. Las comprobaciones posteriores ya no miden la operación prevista. El par aislado #187 + #188 reproduce el mismo conjunto de 76. |
| Hasta #198 | 81 | Cinco aserciones más por el cambio de contrato de idempotencia. La concurrencia produce un solo efecto y reutilizar la clave en una operación distinta da 409. El control #188 + cabeza de #198, que incluye #187, reproduce las 81. |
| Hasta #186 | 81 | Mismo conjunto en las suites de contrato. |
| Hasta #197 y hasta #206 | 86 | Cinco adicionales en las fixtures de PATCH. La cabeza de #197 por sí sola pasa sus 50 pruebas. |
| Tras el ajuste de fixtures `9c017df` | 81 | Las 50 de PATCH pasan. Se aportaron la interacción humana, el aprobador sintético de Discord y una credencial de lectura para la otra org. La sesión humana ajena sigue recibiendo 404 y el agente lector recibe 403 al intentar resolver. |

Las 81 restantes están en `tests/v1-contract/`. Conciliar #188 requiere decidir qué expectativas de la API de agente se sustituyen por rechazos y qué verificaciones de ejecución deben pasar a la vía humana. También requiere convertir las expectativas de fallos conocidos corregidos en regresiones positivas. El ensayo deja esas aserciones visibles para el rebase de #188.

## Migraciones y job db-reset

Se usaron Docker local, Supabase CLI 2.119.0 y la imagen Postgres 17.11.0.002. Cada corrida partió de un directorio desechable. Se ejecutaron `prepare-rebuild.sh`, `supabase db start`, `supabase db reset --local`, el diff del historial y las dos fases RLS de CI. Cada base se descartó con `supabase stop --no-backup`.

| Versión | Origen | Inclusión en el reset |
|---|---|---|
| `20261129010000` | #187 · scopes de credenciales | Una aplicación. #198 hereda el mismo archivo de #187. |
| `20261129020000` | #183 · aprobadores de Discord | Una aplicación. |
| `20261129030000` | #189 · propuesta de aislamiento | SQL en `docs/audits/`. Se aplicó sólo en la segunda fase RLS de la base desechable. |
| `20261129040000` | #198 · purga de claves de idempotencia | Una aplicación. |

Los 76 hashes del manifiesto coincidieron. Los 79 archivos de `supabase/migrations/` tienen versiones distintas. Con el bootstrap efímero de CI se obtuvieron 80 versiones y el historial aplicado coincidió línea por línea.

El primer reset ya aplicaba las 80 versiones. Fallaba el paso posterior con seis errores de siembra de `discord_approvers`; el par aislado #183 + #189 reprodujo los seis. La fixture de #189 buscaba una PK de una columna y la tabla tiene PK `(org_id, discord_user_id)`. En `tests/rls/engine.sql`, el ajuste `b38ab96` asigna un ID Discord numérico distinto a cada fila sintética y lo usa para localizarla. La tabla real y las expectativas de RLS son las de los PR.

| Fase RLS final | Casos | PASS | XFAIL documentados por #189 | INFO | Fallos inesperados |
|---|---:|---:|---:|---:|---:|
| Cadena integrada | 2,910 | 1,993 | 511 | 406 | 0 |
| Cadena + propuesta `…030000` | 2,909 | 2,059 | 443 | 407 | 0 |

En cada fase, `discord_approvers` tuvo 42 casos, con 34 PASS y 8 INFO. Los XFAIL del conjunto siguen documentados en #189 y cuentan como esperados en este job.

## Orden recomendado para Fran

#180 → #185 → #191 → #199 → #183 → #187 → #198 → #186 → #197 → #189 → #181 → #205 → #206 → **#188 actualizado**.

El ensayo usó el orden original. La propuesta mueve #188 al final para actualizar sus expectativas una sola vez contra los contratos de comportamiento ya fijados. Cada PR con dependencias debe volver a pasar CI sobre su nueva base.

| PR | Base para el rebase | Trabajo que debe acompañarlo |
|---|---|---|
| #199 | `origin/main` después de #191 | Es la segunda parte de #191. El merge del ensayo fue limpio. |
| #187 | `origin/main` con #191 | Combinar el doble de Supabase. |
| #198 | `origin/main` con #185, #183 y su base #187 | Portar las cuatro resoluciones anteriores y las fixtures de aprobación. |
| #186 | `origin/main` con #191 y #198 | Reconciliar filtros y paginación del doble. |
| #197 | `origin/main` con su base #186 y con #183, #187 y #198 | Portar la composición del handler, los resolutores y las fixtures PATCH. |
| #189 | `origin/main` con #183 y las migraciones de #187/#198 | Incorporar el ajuste a la fixture de la clave compuesta y verificar las dos corridas RLS. |
| #188 | `origin/main` con #185, #187, #198 y #197 | Actualizar los contratos de archivado, resolución humana e idempotencia. Este rebase es necesario aunque Git pueda hacer el merge automáticamente. |

#180, #185, #191, #183, #181, #205 y #206 entraron sin resolución manual en el orden probado. Las recetas de rebase se refieren a las cabezas fijadas en la tabla.

## Cambios de comportamiento que importan al combinarlos

- **Alicia y el origen humano.** Con #187, `x-baw-trigger: human` necesita una interacción abierta, válida y de un solo uso del mismo agente y org. Sin ella aplica la política autónoma y una acción puede quedar pendiente. Para los PATCH de #197, el cliente también debe aportar la clave de idempotencia.
- **Aprobaciones.** #183 cierra los botones Discord cuando la lista de aprobadores de la org está vacía. La cola de la app ofrece la vía humana. El mapeo de identidad para acreditar el origen humano en #187 y la lista de aprobadores de #183 cumplen funciones distintas. Los botones PATCH además validan agente y org configurada. La aprobación conserva el ID de Discord. El recibo de auditoría específico del PATCH registra acción y recurso, con menos detalle del origen que el run general.
- **Reintentos.** Con #198, una operación de resultado incierto puede quedar en curso y responder 409. Con #197, el PATCH puede completar la auditoría pendiente usando su recibo. POST y PATCH guardan las claves en espacios distintos. Un cliente que cambie de método debe tratar la llamada como una operación distinta, aunque reutilice el mismo texto de clave.
- **Cobranza y facturas.** #205 puede persistir la mora aun en dry-run de WhatsApp. #206 sirve el PDF con autorización vigente del contrato y caché privada desactivada. Los ensayos de esos caminos usaron dobles para los proveedores.

[Historial de la rama del ensayo](https://github.com/zxy-vc/baw-os/commits/ensayo/integracion-2026-12-10)

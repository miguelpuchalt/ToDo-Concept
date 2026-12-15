# ToDo Concept: documento técnico de decisiones

Sistema de gestión de ToDos basado en CQRS y Event-Driven Architecture, con enfoque API-first.
Enunciado: [Ejercicio.md](../Ejercicio.md) · Original: [Case Study - Software Architecture.pdf](../Case%20Study%20-%20Software%20Architecture.pdf)

**Contrato de la API** (fase 1):
- REST: [api/openapi.yaml](../api/openapi.yaml)
- Events: [api/asyncapi.yaml](../api/asyncapi.yaml)

---

## 1. Análisis

### 1.1 Requisitos explícitos

| Id | Requisito |
|---|---|
| R1 | Crear, consultar y borrar ToDos. |
| R2 | Adjuntar archivos de cualquier tipo a un ToDo. |
| R3 | Enfoque API-first. |
| R4 | Las subidas no bloquean al usuario ni a otras operaciones del sistema. |
| R5 | El sistema sabe si un archivo se subió bien, dónde está y a qué ToDo pertenece. |

### 1.2 Requisitos añadidos

| Id | Requisito | Motivo |
|---|---|---|
| RA1 | **Consistencia eventual visible**: el cliente distingue entre "aceptado" y "listo" (`202 Accepted` y campo `status`). | Es consecuencia directa de CQRS y de R4. |
| RA2 | **Idempotency** en los Commands de la API (`Idempotency-Key`) y en los consumidores de Events (entrega *at-least-once*). | Reintentos de red y redeliveries del Message Broker. |
| RA3 | **Subidas huérfanas**: si una subida se pide y no se completa, caduca y se limpia. | Si no, quedarían adjuntos `PENDING` para siempre y basura en el almacenamiento. |
| RA4 | **Borrado en cascada asíncrono**: borrar un ToDo borra sus adjuntos. | R5: no debe haber archivos sin ToDo. |
| RA5 | **Almacenamiento privado**: el almacenamiento nunca es público y la descarga se hace con una URL temporal. En el MVP no hay autenticación de usuarios (ADR-002). | Aunque el MVP no autentique, los archivos no deben quedar expuestos. |
| RA6 | **Observabilidad**: una traza de extremo a extremo Command → Event → Projection. | Para depurar un flujo asíncrono hace falta poder correlacionar sus pasos. |
| RA7 | **Ciclo de vida del ToDo**: un ToDo completado queda congelado y se puede reabrir (ADR-001). | Hace realista el dominio y muestra un cambio de estado con reglas de negocio. |

### 1.3 Suposiciones

| Id | Suposición |
|---|---|
| S1 | Tamaño máximo por archivo configurable; **100 MB en el MVP**. Los archivos grandes con subida multipart quedan para la evolución. |
| S2 | El orden de los Events importa **dentro de un mismo ToDo**, no entre ToDos distintos. |
| S3 | Volumen modesto. El diseño permite escalar horizontalmente, pero no se optimiza de antemano. |
| S4 | **Herramienta interna** usada en una red de confianza. En el MVP cualquier usuario puede operar sobre cualquier ToDo (ADR-002). |
| S5 | **Sin requisito de borrado real (derecho al olvido) en el MVP.** Borrar un ToDo lo oculta de los Read Models y borra físicamente sus archivos; los Events con título y descripción permanecen en el Event Store. Riesgo aceptado: un texto libre podría contener datos personales (ADR-008). |

### 1.4 Vocabulario: Commands, Queries y Events

Es provisional; las fases 1 y 2 pueden ajustarlo.

| Commands | Queries | Events |
|---|---|---|
| `CreateTodo` | `GetTodo` | `TodoCreated` |
| `UpdateTodoDetails` (título, descripción) | `ListTodos` | `TodoDetailsUpdated` |
| `CompleteTodo` | `GetAttachment` (estado y URL de descarga) | `TodoCompleted` |
| `ReopenTodo` | | `TodoReopened` |
| `DeleteTodo` | | `TodoDeleted` |
| `RequestAttachmentUpload` | | `AttachmentUploadRequested` |
| `DeleteAttachment` | | `AttachmentUploaded` |
| | | `AttachmentUploadFailed` |
| | | `AttachmentDeleted` |

Queda pendiente cómo se confirma que una subida terminó: por una notificación del almacenamiento o porque el cliente lo indica. Se decide en las fases 1 y 2.

### 1.5 Máquinas de estado

**ToDo**

```
            CompleteTodo
   OPEN  ───────────────▶  COMPLETED
     ▲                          │
     └──────── ReopenTodo ──────┘

   DeleteTodo desde cualquier estado ──▶ (eliminado)
```

**Adjunto (MVP)**

```
   PENDING ──── archivo recibido ────▶ AVAILABLE
      │                                    │
      └──▶ FAILED (reason: EXPIRED | REJECTED)
                                           │
   PENDING / AVAILABLE ── DeleteAttachment / DeleteTodo ──▶ DELETED
```

---

## 2. Architecture Decision Records

### ADR-001 · Ciclo de vida del ToDo: completar congela, reabrir descongela

**Contexto.** El enunciado solo exige crear, consultar y borrar. Un ToDo que no se puede completar ni editar no es realista, y un modelo con un único estado no permite mostrar reglas de negocio en el lado de los Commands.

**Decisión.**
- Se añaden `UpdateTodoDetails`, `CompleteTodo` y `ReopenTodo`.
- El ToDo tiene un campo `status` con los valores `OPEN` y `COMPLETED`. Un ToDo `COMPLETED` está **congelado**.

| Operación | `OPEN` | `COMPLETED` |
|---|---|---|
| Consultar | Sí | Sí |
| Completar | Sí | No (`409`) |
| Reabrir | No (`409`) | Sí |
| Editar título o descripción | Sí | No (`409`) |
| Adjuntar archivo | Sí | No (`409`) |
| Eliminar adjunto | Sí | No (`409`) |
| Eliminar ToDo | Sí | Sí (también borra sus adjuntos, RA4) |

**Alternativas descartadas.**
- *Opción literal (crear, consultar, borrar):* poco realista y sin reglas de dominio que enseñar.
- *Solo `CompleteTodo`, sin edición ni reapertura:* un ToDo completado por error no tendría vuelta atrás.
- *Un boolean `completed`:* no evoluciona. Añadir más adelante un estado como `ARCHIVED` rompería el contrato, mientras que un enum declarado como extensible lo admite.
- *Llamar `PENDING` al estado abierto:* chocaría con el estado `PENDING` del adjunto, así que se usa `OPEN`.

**Consecuencias.**
- La validación de reglas de negocio vive en el lado de los Commands (el Aggregate `Todo`). El lado de las Queries solo refleja el estado.
- Un Command que viola una regla devuelve `409 Conflict`. Si un cliente reintenta un Command ya aceptado, por ejemplo `CompleteTodo`, recibe la respuesta original gracias a la `Idempotency-Key` (RA2), no un `409`.
- **La congelación no cancela operaciones asíncronas ya aceptadas.** Solo rechaza Commands nuevos que modifiquen el ToDo. Un adjunto en `PENDING` termina su subida y pasa a `AVAILABLE` (o a `FAILED` si caduca) aunque el ToDo haya pasado entretanto a `COMPLETED`.
  - *Alternativa descartada:* impedir completar un ToDo con adjuntos `PENDING`. Acopla el ciclo de vida del ToDo al de una subida que depende del cliente y de la red, y obligaría al usuario a esperar.

### ADR-002 · MVP sin autenticación ni propiedad de los ToDos

**Contexto.** El enunciado no menciona usuarios. Se asume una herramienta interna (S4).

**Decisión.** El MVP es "optimista": no hay autenticación, ni `ownerId`, ni roles. Cualquier usuario puede ejecutar cualquier Command sobre cualquier ToDo. El almacenamiento sigue siendo privado (RA5).

**Alternativas descartadas.**
- *Usuario autenticado con dueño por ToDo:* realista, pero añade un IdP y reglas de autorización que el enunciado no pide.
- *Multi-tenant (`tenantId`):* encaja con un producto para concesionarios, pero es demasiado para el MVP.

**Consecuencias.**
- **La autenticación es fácil de añadir.** Se hace en el gateway (validación de JWT) y no toca los servicios.
- **La autorización no es gratis.** Exige un `ownerId` (y opcionalmente un `tenantId` y roles) en el Aggregate, los Events y los Read Models. Con Event Sourcing, los Events históricos son inmutables y no tienen ese campo, así que se necesitaría *upcasting* o un valor por defecto (por ejemplo, un dueño del sistema).
- **No se reserva un `actorId` en el envelope de los Events (YAGNI).** En el MVP valdría `null` en todas las acciones. Al ser un metadato opcional del envelope, se puede añadir más adelante sin romper la compatibilidad, junto con la capa de autenticación. Coste asumido: los Events anteriores a ese cambio no registrarán qué actor ejecutó la acción.

### ADR-003 · Estados del adjunto en el MVP: `PENDING → AVAILABLE | FAILED`, y `DELETED`

**Contexto.** R5 exige saber si un archivo se subió bien. En el MVP no se exige verificar el contenido.

**Decisión.**
- Hay cuatro estados: `PENDING`, `AVAILABLE`, `FAILED` y `DELETED`.
- `FAILED` lleva un campo `reason` (`EXPIRED`, `REJECTED`) en lugar de tener un estado por cada motivo.
- El límite de tamaño (S1) se aplica al generar la URL de subida, no con un paso de validación posterior.

**Alternativas descartadas.**
- *`PENDING → UPLOADED → AVAILABLE`, con un Worker de validación:* un estado y un paso asíncrono más sin necesidad en el MVP.
- *Añadir `SCANNING` para el escaneo antivirus:* no está justificado en el MVP.

**Consecuencias.**
- **Evolución prevista.** Para separar "subido" de "disponible" se introduce `UPLOADED`, y `SCANNING` cuando haya escaneo antivirus.
- **Cómo evitar que esa evolución rompa a los clientes.** En el contrato, el enum `status` se declara **extensible**: los clientes deben tolerar valores desconocidos y tratarlos como "aún no disponible". Así añadir estados no es un *breaking change*.

### ADR-004 · Subida directa al almacenamiento con Presigned URL

**Contexto.** R4 exige que las subidas no bloqueen nada. S1 fija 100 MB como límite del MVP.

**Decisión.**
- **Separación entre plano de control y plano de datos.** La API solo gestiona la intención (`RequestAttachmentUpload`) y los metadatos. Los bytes viajan del cliente al almacenamiento de objetos mediante una **Presigned URL** temporal.
- **Datos que declara el cliente.** `RequestAttachmentUpload` incluye `fileName`, `contentType` y `size`.
- **Límite de tamaño y caducidad.** El servidor rechaza con `413` las peticiones que superen el límite. La URL va firmada con ese tamaño, así que el almacenamiento rechaza cualquier subida que no coincida. `expiresAt` es corto.
- **Respuesta.** `202 Accepted` con `attachmentId`, `status: PENDING` y `upload { url, method, headers, expiresAt }`. La `url` es opaca y no revela el proveedor.

**Alternativas descartadas.**
- *Subida a través de la API:* los bytes atraviesan los servicios. La API se convierte en un cuello de botella y su escalado queda acoplado al tamaño de los archivos.
- *Protocolo reanudable (tus, con `tusd`):* añade un componente y exige una librería en el cliente; es innecesario con 100 MB.

**Consecuencias.**
- **Escalado.** La API de Commands responde en milisegundos con independencia de cuántas subidas haya en curso. El ancho de banda lo asume el almacenamiento.
- **Flujo en dos pasos.** El cliente primero pide la URL y luego sube. El almacenamiento necesita CORS configurado para los clientes web.
- **La URL es un *bearer token*.** Quien la tenga puede subir hasta que caduque, por eso la vida corta.
- **Hace falta detectar el fin de la subida** (ADR-005).
- **Evolución.** Subida multipart con Presigned URLs por parte (`upload.parts[]`) para archivos de más de 100 MB. Para no romper a los clientes existentes, la multipart es **opt-in**: el cliente declara que la soporta en la petición. Un cliente antiguo nunca recibe `parts[]`, solo el error `413` si supera el límite.

### ADR-005 · Fin de subida detectado por notificación del almacenamiento

**Contexto.** R5 exige que el sistema sepa si un archivo se subió bien. Con ADR-004 los bytes no pasan por la API, así que el sistema tiene que enterarse por otra vía.

**Decisión.**
- **Origen de la señal.** El almacenamiento de objetos publica un Event de objeto creado en el Message Broker. Un Worker idempotente lo traduce a `AttachmentUploaded`, y el adjunto pasa de `PENDING` a `AVAILABLE`.
- **Clave del objeto.** El sistema la genera al firmar la URL: `todos/{todoId}/attachments/{attachmentId}`. Contiene solo identificadores; el `fileName` original es un metadato y no forma parte de la clave. La clave es interna y no aparece en el contrato.
- **Barrido de caducidad (RA3).** Un barrido periódico marca como `FAILED (EXPIRED)` los adjuntos `PENDING` cuyo `expiresAt` + margen de gracia ya ha pasado.

**Alternativas descartadas.**
- *Confirmación del cliente:* si el cliente se desconecta después de subir, el sistema nunca se entera y queda un objeto huérfano.
- *Ambas vías a la vez:* dos caminos para el mismo hecho; más complejidad y más casos de prueba sin multipart.

**Consecuencias.**
- **Fuente de verdad.** Es el almacenamiento, no el cliente. La consistencia sigue siendo eventual: el estado cambia cuando el Worker procesa la notificación.
- **Las notificaciones pueden llegar duplicadas** (entrega *at-least-once*). El Worker es idempotente: si el adjunto ya está `AVAILABLE`, no hace nada.
- **El Worker valida contra el modelo de escritura**, no contra un Read Model, que podría ir con retraso.
- **Los objetos huérfanos no desaparecen del todo; se gestionan.** Aparecen si llega un objeto de un adjunto que ya no está `PENDING`: caducado, borrado o con el ToDo borrado. En ese caso el Worker borra el objeto. Como red de seguridad adicional, una regla de ciclo de vida del almacenamiento elimina los objetos sin adjunto válido.
- **Margen de gracia en el barrido.** La expiración de una Presigned URL se comprueba al **iniciar** la petición. Un PUT empezado justo antes de caducar puede terminar después, y el margen evita marcar `EXPIRED` una subida que en realidad ha llegado bien.
- **Dependencia del almacenamiento.** Tiene que soportar notificaciones de eventos (S3, MinIO y GCS lo hacen); se concreta en la fase 3.
- **Evolución con multipart.** Llevará un paso de cierre por parte del cliente (*complete multipart upload*). El almacenamiento emite igualmente la notificación al completarse, así que el Worker no cambia.

### ADR-006 · El cliente conoce el estado mediante polling con `Retry-After`

**Contexto.** RA1 obliga a que el cliente distinga entre "aceptado" y "listo". ADR-005 hace que `AVAILABLE` llegue de forma asíncrona.

**Decisión.**
- **Mecanismo.** El cliente consulta los `GET` de lectura (que leen el Read Model) solo mientras haya algo pendiente.
- **Intervalo.** El servidor sugiere cada cuánto volver a consultar con `Retry-After`, tanto en las respuestas `202` de los Commands como en los `GET` que devuelven algo `PENDING`.
- **Coste de cada consulta.** Los `GET` devuelven `ETag`. Si el cliente envía `If-None-Match` y nada ha cambiado, recibe un `304 Not Modified` sin cuerpo.

**Alternativas descartadas.**
- *SSE:* conexiones de larga duración, un componente con estado y ajustes en los balanceadores que no se justifican en el MVP.
- *WebSocket:* bidireccionalidad innecesaria.
- *Webhooks:* no sirven para navegadores.

**Consecuencias.**
- **Backend sin estado y contrato 100 % OpenAPI** con semántica HTTP estándar.
- **Ventana de *read-your-writes*.** Justo después de un `202`, el Read Model puede no reflejar todavía el cambio, por ejemplo un `GET` que da `404` tras crear el ToDo. Para cubrirla, las respuestas `202` devuelven el identificador y la `version` resultante, y el cliente considera actualizado el recurso cuando el `GET` devuelve una `version` igual o mayor.
- **Uso de `Retry-After` en un `202`.** El estándar HTTP lo define para `503`, `429` y `3xx`, así que aquí se usa como convención documentada, habitual en operaciones de larga duración.
- **Evolución aditiva.** Se añadirán `GET /todos/{todoId}/events` (SSE) para clientes web en tiempo real y suscripciones de webhooks para integraciones entre servidores. Ninguna de las dos toca los endpoints existentes.

### ADR-007 · Envelope de los Events: CloudEvents 1.0, con la versión en `type`

**Contexto.** Los Events se persisten (Event Store) y se distribuyen (Message Broker). Los consumen servicios internos y, más adelante, integraciones externas. RA6 exige trazabilidad de extremo a extremo.

**Decisión.**
- **Formato.** Envelope **CloudEvents 1.0** en modo estructurado JSON.
- **Atributos estándar.** `id`, `source`, `type`, `subject`, `time`, `datacontenttype`.
- **Extensiones.** `aggregateversion` (entero) y `traceparent` (W3C Trace Context). Siguiendo la especificación, los nombres de extensión van en minúsculas y sin separadores. Por eso los futuros `actorid` y `tenantid` (ADR-002) se escribirán así, y no como `actorId` o `tenantId`.
- **`subject`.** Es el `todoId` en todos los Events, incluidos los de adjuntos. Esto garantiza el orden por ToDo (S2). Es provisional: depende de cómo se delimiten los Aggregates en la fase 2.
- **Versionado.** La versión mayor va en `type`: `todo.created.v1`. Los cambios aditivos mantienen el `type`; los cambios incompatibles crean `v2`.
- **Fuente del esquema.** Los esquemas viven en [api/asyncapi.yaml](../api/asyncapi.yaml). `dataschema` queda para cuando haya un Schema Registry.

**Alternativas descartadas.**
- *Envelope propio:* un formato más que documentar y mantener, y un adaptador por cada integración externa.
- *Sin envelope, con metadatos en las cabeceras del broker:* los metadatos quedarían atados a la tecnología del broker y se perderían al persistir el Event en el Event Store.
- *Versión en `dataschema`:* obliga a inspeccionar ese atributo para enrutar y no aporta nada sin un Schema Registry.

**Consecuencias.**
- **Idempotency de los consumidores.** Se deduplica por `source` + `id`, la pareja que la especificación garantiza única.
- **Enrutar por `type` en el broker exige que el `type` sea visible sin abrir el mensaje.** Eso ocurre si se refleja en la dirección del mensaje (por ejemplo, `todo.events.todo.created.v1`) o si se usa el modo binario de CloudEvents, que lleva la cabecera `ce-type`. Se concreta en la fase 3.
- **Los Events de infraestructura no forman parte del contrato.** La notificación "objeto creado" del almacenamiento tiene el formato del proveedor. La consume solo el Worker, que la traduce a `attachment.uploaded.v1`.
- **`storageRef`.** `attachment.uploaded.v1` lleva una referencia interna y opaca al objeto almacenado. Cubre el "dónde está almacenado" de R5 y no aparece nunca en la API REST.

### ADR-008 · Event Sourcing con un Event Store dedicado en el lado de los Commands

**Contexto.** CQRS separa escritura y lectura, y falta decidir cómo se persiste la escritura. Hay que publicar Events de forma fiable, sin *dual write*, y resolver la concurrencia (`If-Match`). La organización usa Event Sourcing.

**Decisión.**
- **Fuente de verdad.** El estado del Aggregate se reconstruye a partir de su stream de Events, guardado en un **Event Store dedicado**.
- **Concurrencia optimista.** Cada append lleva la versión esperada (`aggregateversion`). Si no coincide, el Command devuelve `412` cuando el cliente envió `If-Match`, o se reintenta internamente en caso contrario.
- **Publicación.** Un publicador lee el Event Store mediante una suscripción con *checkpoint* y reenvía los Events al Message Broker.
- **Lado de las Queries.** No usa Event Sourcing: los Read Models son tablas normales alimentadas por Projections.
- **Sin snapshots.** Los streams de un ToDo son cortos.

**Alternativas descartadas.**
- *Persistencia de estado con Transactional Outbox:* los Events serían un subproducto del estado; se pierden el historial completo y el *replay*.
- *El Message Broker como Event Store:* acopla la persistencia a largo plazo y la lectura por Aggregate a las políticas de retención y compactación del broker.

**Consecuencias.**
- **No hay *dual write*: el Event Store hace de Outbox.** El publicador tiene semántica *at-least-once*: tras una caída puede reenviar Events ya publicados. Los consumidores son idempotentes (ADR-007).
- **Auditoría y *replay* gratis.** Una Projection nueva se construye reproduciendo el histórico.
- **Coste.** Hay que versionar los Events con *upcasting* (ADR-007) y todas las lecturas son eventualmente consistentes (ADR-006).
- **Borrado (S5).** `TodoDeleted` oculta el recurso en los Read Models y dispara el borrado físico de sus archivos (RA4). Los Events anteriores siguen existiendo.
- **Evolución: *crypto-shredding*.** Cuando haya usuarios y datos personales, los campos sensibles (`title`, `description`, `fileName`) se cifran con una clave por Aggregate. Para borrar de verdad se destruye esa clave, y el Event Store sigue siendo inmutable.

### ADR-009 · El adjunto es una entidad del Aggregate `Todo` (un stream por ToDo)

**Contexto.** La regla "un ToDo `COMPLETED` está congelado" (ADR-001) afecta a los adjuntos. Los contratos de la fase 1 asumen `subject = todoId` y una `version` única por ToDo.

**Decisión.**
- **Un stream por ToDo.** `Todo` es el único Aggregate y `Attachment` es una entidad dentro de él.
- **Contratos.** `subject = todoId` siempre y `aggregateversion` = `version` del contrato REST. Con esto se cierra el matiz provisional de ADR-007.
- **Dos tipos de Commands:**

| Command | Origen | `OPEN` | `COMPLETED` | Borrado |
|---|---|---|---|---|
| `RequestAttachmentUpload`, `DeleteAttachment` y el resto de Commands de usuario | API | Sí | No (`409`) | No (`404`) |
| `ConfirmAttachmentUpload` (genera `AttachmentUploaded`) | Worker de subidas | Sí | Sí | No: el Worker borra el objeto huérfano (ADR-005) |
| `ExpireAttachmentUpload` (genera `AttachmentUploadFailed`) | Barrido de caducidad | Sí | Sí | No: no hay nada que caducar |

- **Contención.** Si el Worker choca en versión con una edición del usuario, relee el stream y reintenta. Los streams son cortos y el volumen es modesto (S3).

**Alternativas descartadas.**
- *`Attachment` como Aggregate propio:* la regla de congelación cruza dos Aggregates y abre una condición de carrera entre `CompleteTodo` y `RequestAttachmentUpload`. El borrado en cascada necesitaría además un Process Manager.
- *Híbrido (`Todo` registra la petición y `Attachment` gestiona el ciclo de vida):* parte el ciclo de vida de un mismo adjunto en dos streams; demasiada complejidad para el volumen del MVP.

**Consecuencias.**
- **Las reglas se comprueban de forma atómica** en un único append con la versión esperada.
- **Un ToDo borrado no acepta más Commands**, tampoco los internos. Solo dejan de registrarse Events en él: los efectos externos continúan.
- **Borrado en cascada (RA4) sin Process Manager.** `TodoDeleted` dispara un Worker de limpieza que borra físicamente todos los objetos con el prefijo `todos/{todoId}/` (ADR-005). La operación es idempotente y no hace falta un `AttachmentDeleted` por cada adjunto.
- **Semántica de `AttachmentDeleted`.** Significa borrado *lógico* pedido por el usuario. El borrado físico es un efecto secundario idempotente del Worker de limpieza: si falla, se reintenta y acaba en la Dead Letter Queue, y la regla de ciclo de vida del almacenamiento actúa como red de seguridad.
- **Límite conocido.** Un ToDo con muchísimos adjuntos tendría un stream largo y más contención. Si llegara a pasar, se migraría a la opción híbrida.

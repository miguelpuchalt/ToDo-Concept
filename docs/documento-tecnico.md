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

## 2. Arquitectura lógica

> **Fuente única de los diagramas:** [docs/diagrams/](diagrams/) (Mermaid, ADR-011). Los bloques de este documento son copias de esos archivos; al construir la presentación, un script los sincroniza.

### 2.1 Componentes y unidades desplegables

Hay un solo código y una sola imagen, que se despliega en tres roles (ADR-010).

| Rol | Componente | Responsabilidad | Lee | Escribe |
|---|---|---|---|---|
| `command-api` | Command handlers + Aggregate `Todo` | Valida reglas (ADR-001, ADR-009), firma URLs de subida | Event Store (stream del ToDo) | Event Store |
| `query-api` | Query handlers | Sirve los `GET`, firma URLs de descarga, `ETag` / `Retry-After` | Read Models | — |
| `worker` | Event Publisher | Reenvía los Events del Event Store al Message Broker | Event Store (checkpoint) | NATS |
| `worker` | Storage Events Ingress | Recibe el webhook "objeto creado" del almacenamiento y lo persiste en NATS antes de responder | — | NATS |
| `worker` | Upload Worker | Traduce "objeto creado" en `ConfirmAttachmentUpload`; borra objetos huérfanos | NATS, Event Store | Event Store, Object Storage |
| `worker` | Projector | Mantiene los Read Models | NATS | Read Models |
| `worker` | Expiry Sweeper | Caduca los `PENDING` vencidos, previa comprobación (`HEAD`) en el almacenamiento | Read Models, Object Storage | Event Store |
| `worker` | Cleanup Worker | Ante `TodoDeleted` / `AttachmentDeleted`, borra físicamente los objetos | NATS | Object Storage |

### 2.2 Diagrama de arquitectura (MVP)

<!-- diagram:architecture-mvp:start -->
```mermaid
flowchart LR
  client(["Client<br/>Web UI / API consumer"])
  gw["API Gateway<br/>Traefik"]

  subgraph WRITE["command-api"]
    cmd["Command handlers<br/>Todo Aggregate"]
  end

  subgraph READ["query-api"]
    qry["Query handlers"]
  end

  subgraph ASYNC["worker"]
    pub["Event Publisher"]
    ingress["Storage Events Ingress"]
    upl["Upload Worker"]
    proj["Projector"]
    swp["Expiry Sweeper"]
    cln["Cleanup Worker"]
  end

  es[("Event Store<br/>PostgreSQL")]
  rm[("Read Models<br/>PostgreSQL")]
  nats{{"Message Broker<br/>NATS JetStream"}}
  dlq{{"Dead Letter Queue"}}
  s3[("Object Storage<br/>S3 API")]

  client -->|"Commands / Queries"| gw
  gw -->|"POST · PATCH · DELETE"| cmd
  gw -->|"GET"| qry
  cmd -->|"append + expected version"| es
  client ==>|"PUT bytes · Presigned URL"| s3
  s3 -->|"object created · webhook"| ingress
  ingress --> nats
  es -->|"subscription"| pub
  pub -->|"CloudEvents"| nats
  nats --> upl
  upl -->|"ConfirmAttachmentUpload"| es
  nats --> proj
  proj --> rm
  qry --> rm
  swp -->|"ExpireAttachmentUpload"| es
  swp -.->|"HEAD · reconcile"| s3
  nats --> cln
  cln -->|"delete prefix"| s3
  nats -.->|"max deliveries"| dlq
```
<!-- diagram:architecture-mvp:end -->

### 2.3 Flujos principales

**Subida de un adjunto** (el flujo que se anima en la presentación):

<!-- diagram:upload-flow:start -->
```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant G as Gateway
  participant CMD as command-api
  participant ES as Event Store
  participant S3 as Object Storage
  participant W as worker
  participant N as NATS JetStream
  participant RM as Read Models
  participant Q as query-api

  C->>G: POST /todos/{id}/attachments (fileName, contentType, size)
  G->>CMD: RequestAttachmentUpload
  CMD->>ES: append AttachmentUploadRequested (expected version)
  CMD-->>C: 202 {attachmentId, PENDING, upload.url, expiresAt}
  Note over C,Q: The API is already free: nothing waits for the bytes
  C->>S3: PUT bytes (Presigned URL, signed size)
  S3->>W: object created (webhook to Storage Events Ingress)
  W->>N: persist storage event, then ack the webhook
  N->>W: Upload Worker consumes
  W->>ES: ConfirmAttachmentUpload → AttachmentUploaded
  ES->>W: Event Publisher (subscription)
  W->>N: attachment.uploaded.v1 (CloudEvent)
  N->>W: Projector consumes
  W->>RM: attachment = AVAILABLE (+ checkpoint, same transaction)
  loop polling with Retry-After / If-None-Match
    C->>Q: GET /todos/{id}/attachments/{attachmentId}
    Q->>RM: read
  end
  Q-->>C: 200 AVAILABLE + short-lived download URL
```
<!-- diagram:upload-flow:end -->

**Otros flujos:**
- **Crear, editar, completar o reabrir.** `command-api` carga el stream y aplica la regla. Hace append con la versión esperada y responde `202` con `version`. El Publisher reenvía el Event, el Projector actualiza el Read Model y el cliente lee con `version` igual o mayor (ADR-006).
- **Borrar un adjunto.** `DeleteAttachment` genera `AttachmentDeleted`. El Projector lo oculta y el Cleanup Worker borra el objeto.
- **Borrar un ToDo.** `DeleteTodo` genera `TodoDeleted`. El Projector lo oculta, el Cleanup Worker borra el prefijo `todos/{todoId}/` y las subidas tardías se borran como huérfanas (ADR-009).
- **Subida que nunca llega.** El Sweeper encuentra un `PENDING` con `expiresAt` + margen vencido. Comprueba con `HEAD` que el objeto no existe y entonces ejecuta `ExpireAttachmentUpload`, que genera `AttachmentUploadFailed (EXPIRED)`. Si el objeto existe, lo confirma: esto recupera notificaciones perdidas.

### 2.4 Modos de fallo

Política común (ADR-012): consumidores idempotentes, reintentos con *backoff*, `MaxDeliver = 5` y, después, Dead Letter Queue con alerta.

| Fallo | Efecto | Mitigación |
|---|---|---|
| NATS caído | Los Commands siguen funcionando (escriben en el Event Store); los Read Models se retrasan | El Publisher reanuda desde su checkpoint. El Ingress responde con error y el almacenamiento reintenta el webhook |
| Event Store caído | Los Commands devuelven `503`; las Queries siguen funcionando | Lecturas y escrituras están aisladas (CQRS) |
| El Publisher cae tras publicar y antes de guardar el checkpoint | Events duplicados en NATS | Deduplicación en NATS por `Nats-Msg-Id` = `id` del CloudEvent, y consumidores idempotentes |
| Notificación del almacenamiento duplicada | Doble `ConfirmAttachmentUpload` | El Aggregate ignora la confirmación si el adjunto ya está `AVAILABLE` |
| Notificación perdida | El adjunto se queda en `PENDING` | El Sweeper reconcilia con `HEAD` antes de caducar |
| Events fuera de orden en el Projector | Read Model incoherente | El Projector aplica solo `aggregateversion = actual + 1`. Si es menor o igual, lo ignora (duplicado). Si es mayor, `nak` con retraso |
| Mensaje venenoso (bug, payload inválido) | Bloquea reintentos | Tras 5 entregas va a la DLQ con el error. Alerta si la DLQ no está vacía y reproceso manual tras corregir |
| Choque de versión Worker contra usuario | Append rechazado | El Worker relee el stream y reintenta. El usuario recibe `412` solo si envió `If-Match` |
| Read Model corrupto o Projection nueva | — | *Replay* desde el Event Store (fuente de verdad), no desde NATS (retención limitada) |

---

## 3. Stack tecnológico

Cada pieza se eligió para una responsabilidad ya definida en la arquitectura lógica. El criterio es: open source, cloud-native, operable con un equipo pequeño y sustituible tras una interfaz estándar.

| Responsabilidad | MVP | Producción / evolución | Alternativas descartadas | ADR |
|---|---|---|---|---|
| Message Broker | **NATS JetStream** | NATS cluster (3 nodos) en Kubernetes | Kafka, RabbitMQ, colas gestionadas del cloud | ADR-013 |
| Event Store | **PostgreSQL** (tabla append-only) | PostgreSQL gestionado o CloudNativePG | KurrentDB, NATS como store, MongoDB | ADR-014 |
| Read Models | **PostgreSQL** (base de datos separada) | + OpenSearch / pgvector para búsqueda | Redis, MongoDB | ADR-014 |
| Object Storage | **API S3**: RustFS en local | AWS S3 (cloud) o Ceph RGW (on-prem) | MinIO CE, Garage, SeaweedFS | ADR-015 |
| API Gateway | **Traefik** | Traefik con Kubernetes Gateway API | NGINX, Envoy Gateway, Kong | ADR-016 |
| Observabilidad | **OpenTelemetry + Grafana LGTM** (Loki, Grafana, Tempo, Mimir/Prometheus) | Misma pila, en clúster | Jaeger + ELK, SaaS (Datadog) | ADR-017 |
| Despliegue | **Docker Compose** | Kubernetes + Helm + KEDA | Kubernetes desde el día uno, serverless | ADR-018 |
| Identidad (evolución) | — | Keycloak (OIDC) | Auth0 / Entra ID (SaaS) | ADR-002 |
| Lenguaje | **TypeScript + Fastify** (Node.js LTS) | Workers de IA en Python si conviene | Go, Kotlin/Spring, .NET + Marten, Python | ADR-019 |

---

## 4. Evolución

La arquitectura evoluciona **por disparadores**, no por calendario. Casi todo se añade como **consumidor nuevo de Events existentes**, sin tocar a los productores: es la ventaja central de la Event-Driven Architecture.

| Evolución | Disparador | Cómo encaja | Contrato |
|---|---|---|---|
| Autenticación, propiedad y multi-tenant | Usuarios externos o varios concesionarios | Keycloak + JWT en el gateway. `ownerId` / `tenantid` en Aggregate, Events y Read Models; `actorid` en el envelope | Aditivo (ADR-002) |
| Subida multipart | Archivos de más de 100 MB | `upload.parts[]` opt-in. El Worker no cambia porque el almacenamiento notifica al completar | Aditivo (ADR-004) |
| Escaneo antivirus | Archivos de terceros o compartidos | Estados `UPLOADED → SCANNING → AVAILABLE`. Un Worker con ClamAV registra el resultado en el Aggregate | Aditivo, enum extensible (ADR-003) |
| Tiempo real | Interfaz colaborativa | Endpoint SSE en `query-api` suscrito a NATS | Endpoint nuevo (ADR-006) |
| Integraciones | Otros sistemas del concesionario (DMS, CRM) | Webhook Dispatcher con firma HMAC, reintentos y DLQ | Endpoint nuevo (ADR-006) |
| **Enriquecimiento con IA** | Valor de negocio: clasificar y resumir documentos | Ver 4.1 | Event nuevo `attachment.enriched.v1` y campos opcionales |
| Búsqueda | Muchos ToDos o búsqueda de texto | Projection nueva hacia OpenSearch (texto) o pgvector (semántica), reconstruida por *replay* | Endpoint nuevo |
| Escala | Lag sostenido en los consumidores | Separar el rol `worker` en procesos; KEDA escala por el lag de JetStream; réplicas de lectura de PostgreSQL | — |
| Borrado real (GDPR) | Datos personales | *Crypto-shredding* con clave por Aggregate | — (ADR-008) |
| Gobierno de contratos | Más equipos consumidores | Schema Registry (`dataschema`), tests de contrato y generación de código desde AsyncAPI | Aditivo (ADR-007) |
| Microservicios | Equipos independientes por dominio | Extraer roles a servicios; los límites ya existen (ADR-010) | — |

<!-- diagram:architecture-evolution:start -->
```mermaid
flowchart LR
  client(["Client<br/>Web UI / API consumer"])
  ext(["External systems"])
  idp["Identity Provider<br/>Keycloak · OIDC"]
  gw["API Gateway<br/>Traefik · JWT"]

  subgraph WRITE["command-api"]
    cmd["Command handlers<br/>Todo Aggregate"]
  end

  subgraph READ["query-api"]
    qry["Query handlers"]
    sse["SSE endpoint"]:::new
  end

  subgraph ASYNC["workers · scaled by KEDA"]
    pub["Event Publisher"]
    ingress["Storage Events Ingress"]
    upl["Upload Worker"]
    proj["Projectors"]
    swp["Expiry Sweeper"]
    cln["Cleanup Worker"]
    scan["Antivirus Scanner<br/>ClamAV"]:::new
    ai["AI Enrichment<br/>OCR + LLM"]:::new
    hook["Webhook Dispatcher"]:::new
  end

  es[("Event Store<br/>PostgreSQL")]
  rm[("Read Models<br/>PostgreSQL")]
  search[("Search<br/>OpenSearch / pgvector")]:::new
  nats{{"Message Broker<br/>NATS JetStream"}}
  dlq{{"Dead Letter Queue"}}
  s3[("Object Storage<br/>S3 API · multipart")]

  client -->|"OIDC login"| idp
  client -->|"Commands / Queries + JWT"| gw
  gw -->|"POST · PATCH · DELETE"| cmd
  gw -->|"GET"| qry
  gw -->|"text/event-stream"| sse
  cmd --> es
  client ==>|"PUT parts · Presigned URLs"| s3
  s3 -->|"object created"| ingress
  ingress --> nats
  es --> pub --> nats
  nats --> upl --> es
  nats --> scan
  scan -->|"scan result"| es
  nats --> ai
  ai -->|"attachment.enriched.v1"| nats
  nats --> proj
  proj --> rm
  proj --> search
  qry --> rm
  qry --> search
  nats --> sse
  nats --> hook --> ext
  swp --> es
  nats --> cln --> s3
  nats -.-> dlq

  classDef new stroke-dasharray: 5 3,stroke-width:2px
```
<!-- diagram:architecture-evolution:end -->

### 4.1 Enriquecimiento de adjuntos con IA

**Qué hace.** Un Worker nuevo consume `attachment.uploaded.v1` y sigue estos pasos:
1. Extrae el texto: Apache Tika para documentos y OCR (Tesseract) para imágenes y PDF escaneados.
2. Pide a un LLM una **clasificación** (factura, permiso de circulación, presupuesto, foto de daños…), un **resumen** corto y **etiquetas** o campos clave (matrícula, importe, fecha).
3. Publica `attachment.enriched.v1`. Un Projector añade `summary` y `tags` al Read Model y, si se quiere, *embeddings* a pgvector para búsqueda semántica.

**Por qué encaja.**
- **Nada existente cambia.** Ni el productor, ni el contrato de subida, ni la experiencia de subir: es un consumidor más.
- **El enriquecimiento llega "cuando llega".** Si el LLM falla o es lento, el adjunto ya está `AVAILABLE` (consistencia eventual). Los fallos van a reintento y DLQ.
- **Se puede aplicar a todo el histórico.** Haciendo *replay* de `attachment.uploaded.v1`, sin migraciones.
- **Es políglota.** El Worker puede escribirse en Python (ecosistema de IA) aunque el resto sea TypeScript: el contrato es el Event.

**Riesgos y controles.**
- **Datos personales enviados al modelo.** Se mitigan con un modelo autoalojado o un proveedor con acuerdo de tratamiento de datos.
- **Coste.** Se acota con límites por tamaño y tipo, y con colas con concurrencia limitada.
- **Errores del modelo.** Los resultados se marcan como sugerencias, no como verdad, y la validación humana es opcional.

---

## 5. Lenguaje y framework

**TypeScript sobre Node.js LTS con Fastify** (ADR-019).
- **Contrato.** Tipos generados desde `openapi.yaml` (`openapi-typescript`) y validación de peticiones con los mismos JSON Schemas (Ajv, integrado en Fastify).
- **Mensajería y almacenamiento.** Cliente oficial de NATS (`@nats-io/jetstream`), `@aws-sdk/client-s3` con `s3-request-presigner` y `pg`.
- **Event Sourcing propio y mínimo** (append con versión esperada, carga del stream, publicador con checkpoint): son unas pocas decenas de líneas explicables, sin un framework que haya que justificar.

---

## 6. Architecture Decision Records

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
- **Origen de la señal.** El almacenamiento de objetos notifica "objeto creado" mediante un webhook al Storage Events Ingress, que lo persiste en el Message Broker (ADR-015). Un Worker idempotente lo traduce a `AttachmentUploaded`, y el adjunto pasa de `PENDING` a `AVAILABLE`.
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
- **Dependencia del almacenamiento.** Tiene que soportar notificaciones de objeto creado. AWS S3 y Ceph RGW las soportan; en RustFS está por verificar en el MVP (ADR-015). Si se pierde una notificación, el Sweeper la recupera comprobando con `HEAD`.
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
- **Enrutar por `type` en el broker exige que el `type` sea visible sin abrir el mensaje.** Eso ocurre si se refleja en la dirección del mensaje (por ejemplo, `todo.events.todo.created.v1`) o si se usa el modo binario de CloudEvents, que lleva la cabecera `ce-type`. Resuelto en ADR-013: *subject* `todo.events.<type>`.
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

### ADR-010 · Un código, tres unidades desplegables: `command-api`, `query-api` y `worker`

**Contexto.** CQRS promete escalar y aislar lectura y escritura. El MVP tiene que poder construirse y operarse con poco esfuerzo.

**Decisión.**
- **Despliegue.** Una única imagen arrancada en tres roles. El gateway enruta los `GET` a `query-api` y el resto a `command-api`, así que el cliente ve una sola API.
- **Límites que se vigilan en la base de datos, no solo por disciplina.** `command-api` solo accede al Event Store y `query-api` solo a los Read Models. Son bases de datos separadas, con usuarios cuyos permisos lo impiden.
- **En el MVP, `worker` corre con una réplica:** el Publisher y el Sweeper necesitan una sola instancia activa.

**Alternativas descartadas.**
- *Modular monolith en un solo proceso:* lectura y escritura escalarían y fallarían juntas, y el beneficio de CQRS se quedaría en teoría.
- *Microservicios desde el día uno:* demasiados builds, pipelines y configuración para un MVP.

**Consecuencias.**
- **Escalado y aislamiento de fallos independientes con un solo build.** Extraer microservicios después es mecánico.
- **Riesgo: que los roles acaben compartiendo código de forma indebida.** Se mitiga con módulos separados y con los permisos de base de datos.
- **Evolución.** Separar `worker` en procesos (Publisher con *leader election*, Projectors y Workers de adjuntos) escalados por KEDA.

### ADR-011 · Diagramas como código en Mermaid, con una única fuente

**Contexto.** El documento y la presentación tienen que mostrar los mismos diagramas sin desincronizarse. La presentación funciona offline y necesita elementos clicables y animación.

**Decisión.**
- **Fuente.** `docs/diagrams/*.mmd`, en Mermaid.
- **En el documento.** Copias entre marcadores `<!-- diagram:… -->`, que se renderizan en GitHub y en editores Markdown.
- **En la presentación.** Mermaid va incluido dentro del HTML (offline). Se añaden *handlers* de clic sobre los nodos (drill-down) y se resaltan nodos y aristas por pasos para animar el flujo.
- **Sincronización.** Un script copia los `.mmd` al documento y a la presentación.

**Alternativas descartadas.**
- *SVG a mano:* máximo control de la animación, pero no es fuente legible y cada cambio cuesta.
- *C4 con Structurizr o D2:* herramientas adicionales, y no se renderizan de forma nativa en Markdown.

**Consecuencias.** El *layout* es automático y se controla menos, pero el diagrama es versionable y se revisa en los *diffs*.

### ADR-012 · Fallos: reintentos con backoff, Dead Letter Queue y consumidores idempotentes

**Contexto.** La entrega es *at-least-once* en todos los tramos (publicador, almacenamiento, broker) y los consumidores pueden fallar.

**Decisión.**
- **Idempotency de los consumidores:**
  - El Projector compara `aggregateversion` y actualiza Read Model y checkpoint en una sola transacción.
  - Los Workers aplican Commands que ya tienen en cuenta el estado actual (ADR-009).
  - El Cleanup Worker borra, que es idempotente por naturaleza.
- **Reintentos.** Con *backoff* exponencial y `MaxDeliver = 5`. Después, el mensaje va a una **Dead Letter Queue** (un stream propio) junto con el error y los metadatos originales.
- **Alertas.** DLQ no vacía, lag de las Projections y antigüedad del `PENDING` más viejo.
- **Reproceso de la DLQ.** Manual, con una herramienta que vuelve a publicar los mensajes tras corregir la causa.
- **Desorden.** El Projector solo aplica la versión siguiente. Ignora las anteriores y devuelve las futuras con `nak` y retraso.

**Alternativas descartadas.**
- *Reintentar sin límite:* un mensaje venenoso bloquea al consumidor.
- *Descartar tras N intentos:* pierde información en silencio.
- *Exactly-once de extremo a extremo:* no existe entre sistemas heterogéneos. Se consigue un *efecto* exactly-once con idempotencia.

**Consecuencias.** La DLQ requiere vigilancia operativa y un procedimiento de reproceso documentado.

### ADR-013 · Message Broker: NATS JetStream

**Contexto.** Hace falta distribución *at-least-once* duradera, consumidores con ack y reintentos, enrutado por tipo de Event, poca carga operativa y buen encaje en Kubernetes. El volumen es modesto (S3).

**Decisión.**
- **Streams.**
  - `TODO_EVENTS` con *subjects* `todo.events.<type>` (por ejemplo `todo.events.attachment.uploaded.v1`). El `type` queda visible para enrutar sin abrir el mensaje (ADR-007).
  - `STORAGE_EVENTS` para las notificaciones del almacenamiento, con retención de cola de trabajo.
  - `DLQ`.
- **Deduplicación.** Por `Nats-Msg-Id` = `id` del CloudEvent dentro de la ventana de duplicados.
- **Consumidores.** *Pull* duraderos, con ack explícito, `AckWait`, `BackOff` y `MaxDeliver`.
- **DLQ.** Al agotar los intentos, el consumidor republica el mensaje en `dlq.<consumer>`. JetStream no tiene una DLQ nativa; también emite un aviso de *max deliveries* que puede usarse.

**Alternativas descartadas.**
- **Kafka.** Excelente para un *throughput* muy alto y procesamiento de streams, pero operativamente pesado (particiones, rebalanceos, más recursos) para este volumen. Su orden por partición no aporta nada aquí: el orden lo garantiza `aggregateversion`.
- **RabbitMQ.** Colas muy maduras, pero su modelo de *replay* (Streams) es menos natural y la jerarquía por *subject* de NATS encaja mejor con el enrutado por `type`.
- **Colas gestionadas del cloud** (SQS/SNS, Pub/Sub). Sin operación propia, pero acoplan a un proveedor y no se ejecutan en local ni on-prem.

**Consecuencias.**
- Un binario pequeño con *clustering* integrado y chart de Helm. KEDA tiene un *scaler* de JetStream.
- **Hay que construir la DLQ y la retención de *replay* a mano.** El *replay* completo se hace desde el Event Store, no desde NATS.
- **Encaja con el stack de la organización.** Es un plus, pero no es la justificación.

### ADR-014 · PostgreSQL para el Event Store y para los Read Models

**Contexto.** ADR-008 exige un Event Store dedicado con concurrencia optimista y lectura ordenada para el publicador. Los Read Models necesitan consultas con filtros y paginación.

**Decisión.**
- **Event Store.** Tabla append-only `events(global_position bigserial, stream_id uuid, version int, type text, data jsonb, metadata jsonb, recorded_at timestamptz)` con `UNIQUE(stream_id, version)`: la concurrencia optimista la da la propia restricción.
- **Publicador.** Lee por `global_position` desde su checkpoint. Para que ningún Event quede oculto por transacciones que confirman fuera de orden, los appends se serializan con un *advisory lock* (suficiente con el volumen de S3).
- **Read Models.** En otra base de datos (`todo_read`), con tablas `todos`, `attachments` y `projection_checkpoints`. La tabla de `Idempotency-Key` (TTL de 24 h) vive en la base de escritura.

**Alternativas descartadas.**
- **KurrentDB (antes EventStoreDB).** Hecho a medida (streams y suscripciones nativas), pero desde su licencia Kurrent License v1 **no es open source aprobado por la OSI** y es una tecnología más que operar.
- **NATS como Event Store:** descartado en ADR-008.
- **MongoDB:** no aporta nada frente a PostgreSQL y suma una segunda tecnología de base de datos.

**Consecuencias.**
- **Una sola tecnología de base de datos**, conocida, con versiones gestionadas en todos los clouds y el operador CloudNativePG en Kubernetes. Las Projections son SQL corriente.
- **El *advisory lock* limita el *throughput* de escritura.** La evolución sería ordenar por id de transacción (`xid8`) o migrar a un Event Store dedicado.
- **El Event Sourcing es código propio.** Si crece, Emmett (TypeScript) o Marten (.NET) lo cubren sobre PostgreSQL.

### ADR-015 · Object Storage: la API S3 como contrato; RustFS en local, S3 o Ceph en producción

**Contexto.** ADR-004 y ADR-005 necesitan Presigned URLs, notificaciones de objeto creado y reglas de ciclo de vida. Además, la solución debe ser open source y ejecutable en local y on-prem.

**Decisión.**
- **Dependencia única: la API S3**, mediante el SDK de AWS. Nada depende de un proveedor concreto.
- **Notificaciones por webhook HTTP** hacia el Storage Events Ingress. Es el mecanismo más portable entre proveedores; el Ingress las persiste en NATS antes de responder.
- **MVP local: RustFS** (Apache 2.0, compatible con S3, 1.0 GA). **Producción:** AWS S3 con notificaciones (vía EventBridge) en cloud, o Ceph RGW (con notificaciones de bucket) on-prem.
- **Configuración obligatoria:** bucket privado, cifrado en reposo, CORS para la interfaz web y regla de ciclo de vida para los huérfanos.

**Alternativas descartadas.**
- **MinIO Community Edition.** Fue la opción por defecto durante años, pero pasó a modo mantenimiento en diciembre de 2025, dejó de publicar imágenes oficiales y su repositorio se archivó en 2026, con CVE ya publicados sin corregir. No es una base aceptable para un sistema nuevo.
- **Garage:** ligero, pero no se ha podido confirmar que tenga notificaciones de bucket, y ADR-005 depende de ellas.
- **SeaweedFS:** sus notificaciones son del *filer*, no del bucket S3.

**Consecuencias.**
- **Cambiar de almacenamiento solo afecta a la configuración y al adaptador del Ingress.**
- **RustFS es joven.** Sus notificaciones se verifican dentro del límite de tiempo del MVP. Si fallaran, la reconciliación del Sweeper (`HEAD`) detecta las subidas con algo de retraso, y se documentaría como simplificación.

### ADR-016 · API Gateway: Traefik

**Contexto.** Hay que enrutar por método hacia `command-api` y `query-api`, aplicar CORS, límites de tamaño y *rate limiting*, propagar trazas y, en la evolución, validar JWT.

**Decisión.** Traefik: configuración por etiquetas en Docker Compose y soporte de Kubernetes Gateway API en la evolución, con *middlewares* de *rate limiting* y CORS y trazas OpenTelemetry.

**Alternativas descartadas.**
- **NGINX:** sólido, pero con configuración estática y menos integración dinámica.
- **Envoy Gateway:** muy potente, pero más complejo de lo que el MVP necesita.
- **Kong:** muchos plugins, pero suma una base de datos o más configuración.

**Consecuencias.** La validación de JWT se añade como *middleware* sin tocar los servicios (ADR-002).

### ADR-017 · Observabilidad: OpenTelemetry y la pila Grafana (Loki, Tempo, Prometheus/Mimir)

**Contexto.** RA6 pide seguir un Command a través de Event Store, NATS, Workers y Projections.

**Decisión.**
- **Instrumentación.** SDK de OpenTelemetry en todos los roles. `traceparent` viaja en el CloudEvent (ADR-007) y une cada traza a través de la mensajería asíncrona.
- **Envío.** Un OpenTelemetry Collector manda trazas a Tempo, logs a Loki y métricas a Prometheus/Mimir, todo visualizado en Grafana. En local, un único contenedor `grafana/otel-lgtm`.
- **Métricas clave:**
  - Lag del Publisher y de las Projections.
  - Pendientes por consumidor en JetStream.
  - Tamaño de la DLQ.
  - Antigüedad del `PENDING` más viejo.
  - Latencia p95 de los Commands.

**Alternativas descartadas.**
- *Jaeger + ELK:* más piezas para operar y menos integración entre señales.
- *SaaS como Datadog:* coste y dependencia del proveedor.

**Consecuencias.** Es un estándar abierto: el *backend* se cambia sin reinstrumentar el código.

### ADR-018 · Despliegue: Docker Compose en el MVP, Kubernetes en producción

**Contexto.** El MVP debe arrancar con un solo comando. Producción necesita escalado, *self-healing* y despliegues sin parada.

**Decisión.**
- **MVP:** Docker Compose.
- **Producción:** Kubernetes con Helm, chart oficial de NATS, CloudNativePG (o PostgreSQL gestionado), HPA para las APIs y KEDA para los Workers según el lag de JetStream. GitOps (Argo CD) como siguiente paso.

**Alternativas descartadas.**
- *Kubernetes desde el día uno (kind/k3d):* demasiada fricción para demostrar el diseño.
- *Serverless (funciones):* consumidores de larga duración, dependencia del proveedor y ejecución local difícil.

**Consecuencias.** Las imágenes son las mismas en los dos entornos; solo cambia la orquestación.

### ADR-019 · Lenguaje y framework: TypeScript con Fastify

**Contexto.** Hay que construir el MVP en poco tiempo, a partir del contrato y con clientes oficiales de NATS y S3.

**Decisión.** TypeScript sobre Node.js LTS, con Fastify y validación por JSON Schema (Ajv), tipos generados desde OpenAPI, `@nats-io/jetstream`, `@aws-sdk/client-s3` y `pg`. Event Sourcing mínimo propio.

**Alternativas descartadas.**
- **Go:** excelente para NATS y para binarios pequeños, pero con más código repetitivo y un MVP más lento.
- **Kotlin/Spring o .NET con Marten:** muy buen soporte de Event Sourcing (Marten en particular), pero más ceremonia para un MVP limitado en tiempo.
- **Python/FastAPI:** el mejor ecosistema de IA, pero un encaje más débil entre el contrato y los tipos. Queda para el Worker de IA (sección 4.1).

**Consecuencias.**
- **Los mismos tipos del contrato sirven en el servidor y en una interfaz web de demo.**
- **Event loop de un solo hilo.** No es un problema porque los bytes no pasan por la API (ADR-004).

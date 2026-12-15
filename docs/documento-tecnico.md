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
- **Pendiente de confirmar:** qué ocurre con una subida en curso (`PENDING`) cuando el ToDo se completa. Propuesta: la congelación afecta solo a Commands nuevos, y una subida ya aceptada termina y queda `AVAILABLE`.

### ADR-002 · MVP sin autenticación ni propiedad de los ToDos

**Contexto.** El enunciado no menciona usuarios. Se asume una herramienta interna (S4).

**Decisión.** El MVP es "optimista": no hay autenticación, ni `ownerId`, ni roles. Cualquier usuario puede ejecutar cualquier Command sobre cualquier ToDo. El almacenamiento sigue siendo privado (RA5).

**Alternativas descartadas.**
- *Usuario autenticado con dueño por ToDo:* realista, pero añade un IdP y reglas de autorización que el enunciado no pide.
- *Multi-tenant (`tenantId`):* encaja con un producto para concesionarios, pero es demasiado para el MVP.

**Consecuencias.**
- **La autenticación es fácil de añadir.** Se hace en el gateway (validación de JWT) y no toca los servicios.
- **La autorización no es gratis.** Exige un `ownerId` (y opcionalmente un `tenantId` y roles) en el Aggregate, los Events y los Read Models. Con Event Sourcing, los Events históricos son inmutables y no tienen ese campo, así que se necesitaría *upcasting* o un valor por defecto (por ejemplo, un dueño del sistema).
- **Pendiente de confirmar:** reservar desde ya un campo opcional `actorId` en el **sobre (envelope) del Event**, no en el dominio. Cuesta poco, da auditoría de quién hizo qué cuando exista autenticación y suaviza la migración.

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

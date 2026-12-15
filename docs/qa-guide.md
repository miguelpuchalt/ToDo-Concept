# Q&A Defense Guide — ToDo Concept

Companion to the **Appendix · Defense** slide (slide 15). Same numbering, same order.

**How to answer, every time**

1. **Direct answer** first. 15–20 seconds, confident, no hedging.
2. Stop. Let them ask again. If they dig, go to the **Deep dive**.
3. Close with the trade-off: "the price I pay is X, and here's how I contain it."
4. Name the ADR. It shows the decision was deliberate.

> If you don't know: *"Good question. I haven't validated that. My hypothesis is X, and I'd check it by Y."* Never bluff.

---

## Consistency

### Q1 · What does the user see right after a Command?

**Direct answer**
> "A 202 Accepted with the resource id and the new version number. The UI can update optimistically right away. The read side catches up in milliseconds, and the client knows it's in sync when a GET returns that version or higher."

**Deep dive**
- This is read-your-writes on top of eventual consistency. The `version` in the 202 is the aggregate version after the Command.
- The client polls with `If-None-Match`, so waiting costs mostly `304`s.
- Alternative I rejected: making the Command wait until the projection is updated. That couples write latency to the read side and breaks the CQRS separation.
- **Trade-off:** clients must understand `202` + `version`. In exchange, nothing blocks.
- **ADR-006**

### Q2 · Why 202, even for create?

**Direct answer**
> "One rule for every Command. With Event Sourcing the write is durable when we answer, but the read model may not have it yet. A 201 would suggest you can GET it immediately, and you might get a 404. 202 is honest."

**Deep dive**
- The `Location` header still points to the new resource, and the body has `id` + `version`.
- Consistent semantics mean simpler client code: no special case for create.
- If someone pushes back: "201 is defensible too, since the write is durable. I chose consistency of the contract over HTTP purity."
- **ADR-006** (and RA1)

### Q3 · What if a projection lags?

**Direct answer**
> "Reads become stale, but they stay correct, and nothing is lost: the Events are safe in the store. We measure projection lag and alert on it. The fix is to scale the projector, or replay if it's broken."

**Deep dive**
- Metrics: publisher lag (store head − checkpoint) and projection lag (JetStream pending per consumer).
- Projections are idempotent and version-ordered, so scaling or restarting is safe.
- A broken read model is dropped and rebuilt by replaying the Event Store, not NATS, because NATS retention is limited.
- **ADR-012, ADR-014, ADR-017**

---

## Reliability

### Q4 · Duplicates and idempotency?

**Direct answer**
> "I assume at-least-once on every hop: the publisher, storage notifications, NATS. So I dedupe at three levels: NATS on the message id, projectors on the aggregate version, and the aggregate on its own state. Exactly-once delivery doesn't exist, but exactly-once effect does."

**Deep dive**
- **Level 1:** `Nats-Msg-Id` = CloudEvent `id` → JetStream drops duplicates within its window.
- **Level 2:** the projector applies only `aggregateversion = current + 1`. Lower or equal → ignore.
- **Level 3:** `ConfirmAttachmentUpload` on an attachment that is already `AVAILABLE` is a no-op.
- **API level:** `Idempotency-Key` returns the original response on retries.
- Projector updates row + checkpoint in **one transaction**.
- **ADR-007, ADR-012**

### Q5 · What happens with a poison message?

**Direct answer**
> "We retry with exponential backoff, five times. Then the message goes to a dead letter queue, with the error attached, and an alert fires. We fix the cause and replay it. It never blocks the consumer forever, and it's never dropped silently."

**Deep dive**
- JetStream has no native DLQ. After `MaxDeliver`, the consumer republishes to `dlq.<consumer>` with original headers + error. JetStream's max-deliveries advisory can also trigger it.
- Replay is safe because every consumer is idempotent.
- Rejected: infinite retries (blocks the stream) and drop-after-N (silent data loss).
- **ADR-012, ADR-013**

### Q6 · What if NATS goes down?

**Direct answer**
> "Commands keep working, because they only need the Event Store. Events just wait there. When NATS comes back, the publisher resumes from its checkpoint. Meanwhile, reads are stale, and storage webhooks get a 5xx, so storage retries them."

**Deep dive**
- This is a direct benefit of "the Event Store is the outbox": no lost Events, no dual write.
- The Storage Events Ingress only acks a webhook **after** persisting it in NATS.
- Production: a 3-node JetStream cluster with replicated streams.
- **ADR-008, ADR-013**

### Q7 · What if a storage notification is lost?

**Direct answer**
> "The sweeper catches it. Before it expires a pending attachment, it checks storage with a HEAD request. If the file is there, it confirms the upload instead of failing it. The system heals itself."

**Deep dive**
- Expiry runs at `expiresAt` + a grace period, because URL expiry is checked when the PUT *starts*, so a PUT can finish after `expiresAt`.
- This also covers the risk that RustFS notifications don't work locally: worst case, detection is slower, never wrong.
- **ADR-005, ADR-015**

---

## Files

### Q8 · Orphan uploads?

**Direct answer**
> "Three cases. Never uploaded: the sweeper expires it to FAILED. Uploaded too late, after expiry or after the ToDo was deleted: the upload worker deletes the object. Anything we still miss: a lifecycle rule on the bucket cleans it up."

**Deep dive**
- We don't claim orphans can't happen. We claim they are **handled**.
- The worker validates against the write model, not a read model, so lag can't cause a false orphan.
- **ADR-005, ADR-009**

### Q9 · Deleting a ToDo with attachments?

**Direct answer**
> "TodoDeleted hides it from the read side immediately. Then a cleanup worker deletes everything under the prefix todos/{id}/. One idempotent operation, so no saga is needed. Uploads that arrive later are cleaned as orphans."

**Deep dive**
- The object key `todos/{todoId}/attachments/{attachmentId}` was designed for this: cascade = prefix delete.
- A deleted ToDo rejects every Command, including internal ones.
- `AttachmentDeleted` is only for a user deleting one attachment (logical delete). Physical deletion is a side effect.
- **ADR-005, ADR-009**

### Q10 · Files over 100 MB?

**Direct answer**
> "S3 multipart upload with presigned URLs per part. It's opt-in: the client declares it supports multipart, so old clients never break. Storage still emits 'object created' at the end, so the worker doesn't change."

**Deep dive**
- Contract: `upload.parts[]` + a completion step, only for clients that opt in. Old clients get a `413` above the limit.
- tus (resumable) is the alternative for very bad networks; it costs an extra server and client library.
- **ADR-004**

### Q11 · Can a presigned URL be abused?

**Direct answer**
> "It's a bearer token, so I keep it narrow: short expiry, one object key, one method, and the exact declared size. It can't list the bucket or touch other objects. Later, authentication decides who gets a URL, and virus scanning decides when a file becomes available."

**Deep dive**
- The bucket is private; downloads also use short-lived URLs.
- Keys contain ids only, never user file names.
- If a URL leaks, the worst case is one upload into one pre-registered slot before expiry.
- **ADR-004, ADR-003**

---

## Security

### Q12 · No auth? What does adding it cost?

**Direct answer**
> "I assumed an internal tool on a trusted network, and I documented it. Authentication is cheap: a JWT check in the gateway, no service changes. Authorisation is the real cost: an owner in the aggregate, the Events and the read models, plus a default owner for old Events. I wrote that down instead of pretending it's free."

**Deep dive**
- Keycloak (OIDC) + Traefik JWT middleware.
- `ownerId` / `tenantid` in the domain; `actorid` in the CloudEvent envelope (lowercase: CloudEvents naming rules).
- Old Events: upcasting or a "system" owner.
- I deliberately did not add an always-null `actorid` now (YAGNI): it's an optional envelope field, so adding it later is backward compatible.
- **ADR-002, ADR-007**

### Q13 · GDPR in an append-only store?

**Direct answer**
> "For the MVP I assumed no erasure requirement, and files, the biggest risk, are physically deleted. But free text can contain personal data, so I accepted that risk explicitly. The evolution is crypto-shredding: encrypt personal fields with a key per ToDo, and delete the key to forget. The store stays immutable."

**Deep dive**
- Fields to encrypt: `title`, `description`, `fileName`.
- Alternative: deleting the whole stream. It works, but it breaks the immutability guarantee and complicates replays.
- **ADR-008, S5**

---

## Choices

### Q14 · Why NATS and not Kafka?

**Direct answer**
> "Kafka is great at massive throughput and stream processing, but it's operationally heavy, and our volume is modest. NATS JetStream gives me durable consumers, acks, replay and subject-based routing in one small binary, with a KEDA scaler. The ordering I need is per ToDo, and the aggregate version already guarantees it."

**Deep dive**
- Subjects `todo.events.<type>` → route by Event type without opening the payload.
- If we ever needed Kafka-scale throughput, the publisher and consumer transport change. The domain, the Events and the contract don't.
- RabbitMQ: mature queues, but replay (Streams) is less natural.
- It also matches your stack. That's a bonus, not my reason.
- **ADR-013**

### Q15 · Why Event Sourcing? And when wouldn't you use it?

**Direct answer**
> "Four reasons: a full audit trail, projections I can rebuild or add by replaying, no dual-write problem, and natural optimistic concurrency. I wouldn't use it for plain CRUD where history has no value, for heavy ad-hoc queries on the write side, or under strict erasure rules without crypto-shredding."

**Deep dive**
- Costs I accept: Event versioning and upcasting, eventual consistency on all reads, a learning curve.
- Read side is plain tables: Event Sourcing only where it pays off.
- No snapshots: ToDo streams are short.
- **ADR-008**

### Q16 · Why PostgreSQL and not KurrentDB?

**Direct answer**
> "The brief asks for open source, and KurrentDB's current license isn't OSI-approved. PostgreSQL gives me one database technology for both sides, managed in every cloud, and the team already knows it. Optimistic concurrency is just a unique constraint on stream and version."

**Deep dive**
- Known hard part: a `bigserial` is assigned at insert, not commit, so a reader can skip a slow transaction. MVP fix: serialise appends with an advisory lock. Next step: `xid8` ordering.
- Upgrade paths if the custom layer grows: Emmett (TypeScript) or Marten (.NET) on PostgreSQL.
- **ADR-014**

### Q17 · Why not MinIO?

**Direct answer**
> "MinIO was the default for years, but its community edition went into maintenance mode in December 2025 and was archived in 2026: no official images, and CVEs without fixes. I wouldn't start a new system on that. And because my contract is the S3 API, the product is a configuration choice anyway."

**Deep dive**
- MVP: RustFS (Apache 2.0, S3-compatible). Production: AWS S3, or Ceph RGW on-prem.
- Garage: no confirmed bucket notifications. SeaweedFS: notifications at filer level only.
- Notifications come in by HTTP webhook, the most portable mechanism across providers.
- **ADR-015**

### Q18 · Why polling and not WebSockets?

**Direct answer**
> "The flow is one-way, server to client, so WebSockets add nothing. Polling is stateless, cheap with ETags and 304s, and fully described in OpenAPI. The upgrade path is server-sent events, added as a new endpoint without breaking anything."

**Deep dive**
- `Retry-After` hints the interval. Technically HTTP defines it for 503/429/3xx; on a 202 it's a common, documented convention for long-running operations.
- Webhooks are for server-to-server integrations, not browsers. Also planned.
- **ADR-006**

### Q19 · Why not microservices?

**Direct answer**
> "I wanted the real CQRS benefits, meaning reads and writes that scale and fail independently, without paying the microservice tax on day one. So it's one image deployed in three roles. Database permissions enforce the boundaries, and extracting services later is mechanical."

**Deep dive**
- Roles: `command-api` (Event Store only), `query-api` (read models only), `worker`.
- A single-process modular monolith was rejected: reads and writes would scale and fail together.
- Risk: shared code creeping across roles. Mitigation: separate modules + DB grants.
- **ADR-010**

---

## Scale & process

### Q20 · How does it scale 100×?

**Direct answer**
> "The hardest part already scales: file bytes never touch our services. The APIs are stateless, so I scale them out. Workers scale on JetStream lag with KEDA. Reads get replicas or a search projection. The one thing to rework is the publisher's ordering, and I know how."

**Deep dive**
- Publisher: from advisory-lock serialisation to `xid8` (transaction id) ordering, or partitioning by stream.
- Split the worker role; leader election for publisher and sweeper.
- CDN in front of downloads. NATS cluster with replicated streams.
- **ADR-010, ADR-013, ADR-014, ADR-018**

### Q21 · How do you test it?

**Direct answer**
> "In layers. The contracts are linted in CI. The aggregate gets given-Events, when-Command, then-Events tests. Every consumer gets an idempotency test that replays duplicates. And integration tests run against real PostgreSQL, NATS and RustFS in containers."

**Deep dive**
- Lint: Redocly (OpenAPI), AsyncAPI CLI. Both already pass.
- Integration: Testcontainers.
- Failure tests: kill NATS mid-flow, drop a storage notification, send a poison message → assert DLQ.
- Later: consumer-driven contract tests between teams.
- **Section 5, ADR-012**

### Q22 · How do you version Events?

**Direct answer**
> "The major version lives in the type, like todo.created.v1. Additive changes keep the same type, and consumers ignore unknown fields. A breaking change gets a new type, old Events are upcast on read, and both versions are published during the migration."

**Deep dive**
- Visible for routing: the type is part of the NATS subject.
- `dataschema` + Schema Registry when more teams consume the Events.
- Events in the store are immutable: you never rewrite history, you translate it.
- **ADR-007**

---

## Bonus questions (likely, not on the slide)

### B1 · What would you do differently with more time?

> "Three things: validate RustFS notifications end to end, add consumer-driven contract tests, and build the authorisation model, because that's the change that touches the most layers."

### B2 · What's the biggest risk in this design?

> "Operational complexity for a small team: Event Sourcing, a broker and asynchronous workers are more moving parts than a CRUD app. I contain it with one image, one database technology, idempotent consumers and strong observability from day one."

### B3 · Where would AI fit, beyond enrichment?

> "Anything that reacts to Events: classifying documents, extracting fields, suggesting next tasks. The pattern is always the same: a new consumer, results published as new Events, treated as suggestions, never as truth. Personal data and cost are controlled at that consumer."

---

## Elevator pitch (1 minute)

> "I designed a ToDo system where file uploads never block anything, and the system always knows where every file is.
>
> The key move is separating the control plane from the data plane. Our API only handles intent: it records the request as an Event and hands out a short-lived presigned URL. The bytes go straight to S3-compatible storage.
>
> Storage then tells us the file arrived. A worker records that as an Event, and the read side updates. So storage, not the client, is the source of truth.
>
> The write side uses Event Sourcing on PostgreSQL. The store doubles as our outbox. Events travel as CloudEvents over NATS JetStream, to idempotent consumers with a dead letter queue.
>
> And it's one codebase in three roles, so reads and writes scale independently without microservice overhead.
>
> New features, like virus scanning or AI enrichment, are just new consumers. The core doesn't change."

## Cheat sheet: five pillars

| # | Pillar | One-liner | ADR |
|---|---|---|---|
| 1 | **Presigned URLs** | Bytes bypass our services: non-blocking by design. | 004 |
| 2 | **Storage notifications** | Storage is the source of truth for "the file arrived"; the sweeper reconciles. | 005 |
| 3 | **Event Sourcing on PostgreSQL** | One stream per ToDo; the store is the outbox; open source. | 008, 009, 014 |
| 4 | **CloudEvents over NATS** | Standard envelope, at-least-once, idempotent consumers, DLQ. | 007, 012, 013 |
| 5 | **One image, three roles** | Real CQRS scaling without the microservice tax. | 010 |

**Numbers to remember:** 100 MB limit · `MaxDeliver = 5` · 3 roles · 9 Events · 19 ADRs · 202 + `version` on every Command.

**Phrases to reuse:**
- "Non-blocking by design, not by tuning."
- "Exactly-once delivery doesn't exist. Exactly-once effect does."
- "Orphans aren't prevented, they're handled."
- "New capabilities are new consumers."
- "The contract is the S3 API, not a product."

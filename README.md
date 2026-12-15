# ToDo-Concept

Architecture case study: a ToDo system based on **CQRS** and **Event-Driven Architecture**, designed **API-first**, with non-blocking file attachments.

## Open in your browser

| Page | Open | What it is |
|---|---|---|
| **Presentation** | [▶ Open presentation](https://htmlpreview.github.io/?https://github.com/miguelpuchalt/ToDo-Concept/blob/main/presentation/index.html) | Interactive slides (~30 min). Click any box in the diagrams for details. |
| **Defense prep** | [▶ Open study guide](https://htmlpreview.github.io/?https://github.com/miguelpuchalt/ToDo-Concept/blob/main/presentation/study-guide.html) | Elevator pitch, Q&A with direct answers and deep dives, stack, failure modes, decisions. |

Both pages are single, self-contained HTML files: they also work offline after downloading them.

**Presentation keys:** `←` `→` navigate · `S` speaker notes · `P` presenter window · `M` MVP / Evolution view · `F` fullscreen · `Esc` close panel.

## Repository contents

| Path | Content |
|---|---|
| [`Ejercicio.md`](Ejercicio.md) · [`Case Study - Software Architecture.pdf`](Case%20Study%20-%20Software%20Architecture.pdf) | The assignment |
| [`docs/documento-tecnico.md`](docs/documento-tecnico.md) | Technical document (Spanish): analysis, architecture, stack, evolution and 19 ADRs |
| [`docs/qa-guide.md`](docs/qa-guide.md) | Q&A defense guide (source of the study guide) |
| [`docs/diagrams/`](docs/diagrams/) | Mermaid diagrams: single source for the document and the presentation |
| [`api/openapi.yaml`](api/openapi.yaml) · [`api/asyncapi.yaml`](api/asyncapi.yaml) | API-first contracts: REST and Events (CloudEvents) |
| [`presentation/`](presentation/) | `index.html` (built), `index.src.html` (source), `study-guide.html` |
| [`tools/build-presentation.mjs`](tools/build-presentation.mjs) | Syncs diagrams into the document and builds the presentation |

### Rebuild the presentation

```bash
npm install --no-save mermaid@11
node tools/build-presentation.mjs
```

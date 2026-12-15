# Estudio de caso

## Evaluación de arquitectura de software

### 1. Objetivo

El objetivo de esta evaluación es demostrar tu capacidad para diseñar de forma autónoma una arquitectura de software, tomar decisiones técnicas bien fundamentadas y comunicar la solución propuesta.

### 2. Escenario

Diseña un sistema de gestión de tareas (ToDo) basado en **CQRS (Command Query Responsibility Segregation, separación de responsabilidades entre comandos y consultas)** y **EDA (Event-Driven Architecture, arquitectura basada en eventos)**.

El sistema debe cumplir los siguientes requisitos:

- Los usuarios pueden crear, consultar y eliminar tareas.
- Los usuarios pueden adjuntar archivos de cualquier tipo a una tarea (por ejemplo, imágenes, archivos PDF o archivos ZIP).
- La arquitectura del software debe seguir un enfoque **API-first**.
- Las subidas de archivos no deben bloquear otras interacciones de los usuarios ni otras operaciones del sistema.
- El sistema debe conocer si un archivo se ha subido correctamente, dónde está almacenado y a qué tarea (ToDo) pertenece.

### 3. Encargo

Desarrolla y presenta una propuesta de arquitectura que cumpla los requisitos anteriores.

Tu propuesta debe abordar las siguientes cuestiones:

- ¿Cómo diseñarías la arquitectura del software?
- ¿Qué componentes y tecnologías elegirías y por qué? Ten en cuenta las soluciones nativas de la nube (*cloud-native*) y de código abierto (*open-source*).
- ¿Cómo abordarías la implementación de un Producto Mínimo Viable (MVP)?
- ¿Cómo podría evolucionar tu arquitectura propuesta en el futuro?

Se te anima a identificar de forma autónoma requisitos y desafíos adicionales. Cuando los requisitos no estén definidos explícitamente, puedes establecer suposiciones razonables y explicarlas como parte de tu presentación.

### 4. Resultado esperado

Prepara un diseño arquitectónico que incluya un diagrama de arquitectura, y presenta la solución propuesta junto con el razonamiento que justifica tus decisiones.

No es necesario desarrollar una implementación funcional.

### 5. Formato de la evaluación

| Aspecto                                 | Detalle        |
| --------------------------------------- | -------------- |
| Tiempo de preparación estimado          | 4–6 horas      |
| Presentación                            | 30 minutos     |
| Debate técnico y preguntas y respuestas | 15 minutos     |
| Duración total de la sesión             | 45 minutos     |
| Formato de presentación                 | Libre elección |
| Stack tecnológico                       | Libre elección |

No existe una única solución correcta. El objetivo de esta evaluación es valorar tu capacidad de razonamiento arquitectónico, resolución autónoma de problemas, toma de decisiones técnicas y habilidad para explicar y defender la solución propuesta.
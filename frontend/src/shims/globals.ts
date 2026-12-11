// MeshJS expects Node's `Buffer` and `process` globals. Install browser
// versions before any MeshJS module runs (this module is imported first).
import { Buffer } from "buffer";
import process from "process";

const g = globalThis as unknown as { Buffer?: typeof Buffer; process?: unknown; global?: unknown };
g.Buffer ??= Buffer;
g.process ??= process;
g.global ??= globalThis;

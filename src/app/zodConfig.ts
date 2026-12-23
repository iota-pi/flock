import { config } from 'zod'

// Zod compiles object parsers with `new Function`, and finds out whether it may by trying. The CSP
// forbids that, so Zod falls back anyway, but every page and worker logs and reports a violation
// first. This stops it trying.
//
// Zod asks when the first object schema is used, so entry files import this before any module with
// schemas. In the page build it's in Zod's own chunk (vite.config.ts), because chunks run before the
// entry file that imports them.
config({ jitless: true })

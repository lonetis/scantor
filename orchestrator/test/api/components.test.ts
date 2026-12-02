import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Component schemas used across tags are declared once in server/api/health.get.ts (docs/api.md §1.1). GroupRef, the
// `group` of every representation of a resource in a space, is referenced by the routes of many tags.

const root = fileURLToPath(new URL('../../server/api', import.meta.url))

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return routeFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

describe('cross-tag component schemas', () => {
  it('declares GroupRef in health.get.ts only', () => {
    const declaring = routeFiles(root)
      .filter((path) => /\n\s+GroupRef: \{/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path))
    expect(declaring).toEqual(['health.get.ts'])
  })
})

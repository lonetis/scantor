import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// The route metas of moveTask and moveScript document every error answer of their services (services/tasks/move.ts,
// services/scripts/move.ts): the folder move rolls back and rethrows 409 alreadyExists, 413 payloadTooLarge,
// 422 invalidPath (a symlinked or non-directory folder) and 429 tooManyRequests (no free helper slot of the mover).

const MOVE_ROUTES = ['server/api/tasks/[task]/move.post.ts', 'server/api/scripts/[script]/move.post.ts']

/** The status keys of `openAPI.responses` in a handler's defineRouteMeta argument. */
function documentedStatuses(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8'), ts.ScriptTarget.Latest, true)
  const statuses: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'responses' && ts.isObjectLiteralExpression(node.initializer)) {
      for (const property of node.initializer.properties) {
        if (ts.isPropertyAssignment(property) && (ts.isNumericLiteral(property.name) || ts.isStringLiteral(property.name))) statuses.push(property.name.text)
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return statuses
}

describe('move route metas', () => {
  for (const route of MOVE_ROUTES) {
    it(`${route} documents the error answers of the folder move`, () => {
      expect(documentedStatuses(route)).toEqual(expect.arrayContaining(['200', '400', '404', '409', '413', '422', '429']))
    })
  }
})

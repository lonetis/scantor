import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// A path id that names no resource is 404 notFound before anything else of the request is judged (docs/api.md §1.4,
// tests/api/errors.spec.ts @API-007): the routes that take a path resource and a body validate the path parameters,
// resolve the resource (404) and only then validate the body (400). Otherwise a malformed or unknown id with an empty
// body answers 400 validationFailed, and a body check would tell apart resources the caller cannot see.

/** Each route with the call that resolves its path resource. */
const ROUTES: Record<string, string> = {
  'server/api/tasks/[task]/move.post.ts': 'resolveTask',
  'server/api/tasks/[task]/files/index.put.ts': 'resolveTask',
  'server/api/tasks/[task]/git/pull.post.ts': 'resolveTask',
  'server/api/tasks/[task]/revisions/index.post.ts': 'resolveTask',
  'server/api/tasks/[task]/test-runs/index.post.ts': 'resolveTask',
  'server/api/scripts/[script]/move.post.ts': 'resolveScript',
  'server/api/scripts/[script]/files/index.put.ts': 'resolveScript',
  'server/api/scripts/[script]/runs/index.post.ts': 'resolveScript',
  'server/api/scans/[scanId]/move.post.ts': 'loadOwnedScan',
  'server/api/scans/[scanId]/node-allocations.patch.ts': 'loadOwnedScan',
  'server/api/scans/[scanId]/exports.post.ts': 'loadOwnedScan',
  'server/api/scans/[scanId]/restart.post.ts': 'loadOwnedScan',
  'server/api/scans/[scanId]/scale.post.ts': 'loadOwnedScan',
  'server/api/script-runs/[scriptRunId]/restart.post.ts': 'loadOwnedScriptRun',
  'server/api/uploads/[uploadId]/move.post.ts': 'loadUpload',
  'server/api/credentials/[credentialId]/move.post.ts': 'loadCredential',
  'server/api/credentials/[credentialId]/index.patch.ts': 'loadCredential',
  'server/api/groups/[group]/index.patch.ts': 'resolveGroup',
  'server/api/templates/[template]/estimate.post.ts': 'requireTemplate',
  'server/api/script-runtime/scans/[scanId]/aggregate.post.ts': 'loadRunScan',
  'server/api/script-runtime/scans/[scanId]/analyses.post.ts': 'loadRunScan',
  'server/api/script-runtime/outputs/[outputId]/parts.post.ts': 'loadRunOutput',
  'server/api/opt-out-requests/[optOutRequestId]/approve.post.ts': 'loadOptOutRequest',
  'server/api/opt-out-requests/[optOutRequestId]/reject.post.ts': 'loadOptOutRequest',
  'server/api/opt-outs/[optOutId]/index.patch.ts': 'loadOptOut',
}

/** The names of the calls in the route's default export, in source order (`a.b()` counts as `b`). */
function handlerCalls(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8'), ts.ScriptTarget.Latest, true)
  const handler = source.statements.find(ts.isExportAssignment)
  if (!handler) throw new Error(`${path} has no default export`)
  const calls: string[] = []
  const visit = (node: ts.Node): void => {
    // Arguments are evaluated before the call itself: visit them first, so `f(await g())` lists g before f.
    ts.forEachChild(node, visit)
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isIdentifier(callee)) calls.push(callee.text)
      else if (ts.isPropertyAccessExpression(callee)) calls.push(callee.name.text)
    }
  }
  visit(handler)
  return calls
}

describe('route check order', () => {
  for (const [route, resolver] of Object.entries(ROUTES)) {
    it(`${route} validates the params, resolves the resource (${resolver}), then validates the body`, () => {
      const calls = handlerCalls(route)
      const params = calls.indexOf('validateParams')
      const resolved = calls.indexOf(resolver)
      const body = calls.indexOf('validateBody')
      expect(params, 'validateParams').toBeGreaterThanOrEqual(0)
      expect(resolved, resolver).toBeGreaterThan(params)
      expect(body, 'validateBody').toBeGreaterThan(resolved)
    })
  }
})

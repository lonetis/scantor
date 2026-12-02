import { buildHttpRequest } from 'mcp-from-openapi'
import { describe, expect, it } from 'vitest'
import { formatQualifiedName, QUALIFIED_NAME_MAX_LENGTH } from '#shared/utils/slug'
import { type CatalogueTool, generateCatalogue, snakeCase, toolsForLevel } from '../../../server/services/mcp/tools'
import { UNTRUSTED_NOTE } from '../../../server/services/mcp/untrusted'
import { buildOperationRegistry } from '../../../server/utils/operations'
import { routeOpenApiDocument } from '../../helpers/route-openapi'

// The MCP tool catalogue generated from the real API route metadata (docs/mcp.md §4.1, §5): one tool per operation
// with x-mcp: true, and update_node_daemon_overrides is an admin tool whose arguments are the merge patch of the REST
// body.

const NODE_ID = '2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'

let catalogue: Promise<CatalogueTool[]> | null = null
async function tool(name: string): Promise<CatalogueTool> {
  catalogue ??= generateCatalogue(routeOpenApiDocument())
  const found = (await catalogue).find((candidate) => candidate.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found
}

describe('the MCP tool catalogue of the API routes', () => {
  it('holds one tool per x-mcp operation, named snake_case(operationId)', async () => {
    catalogue ??= generateCatalogue(routeOpenApiDocument())
    const tools = await catalogue
    const operations = buildOperationRegistry(routeOpenApiDocument()).operations.filter((operation) => operation.mcp)
    expect(operations.length).toBeGreaterThan(0)
    expect(tools.map((candidate) => candidate.operationId).sort()).toEqual(operations.map((operation) => operation.operationId).sort())
    for (const candidate of tools) expect(candidate.name, candidate.operationId).toBe(snakeCase(candidate.operationId))
  })

  it('offers update_node_daemon_overrides to admin agents only', async () => {
    const update = await tool('update_node_daemon_overrides')
    expect(update).toMatchObject({
      operationId: 'updateNodeDaemonOverrides',
      method: 'PATCH',
      path: '/api/nodes/{nodeId}/daemon-overrides',
      requirement: 'admin',
    })
    expect(update.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })
    expect(toolsForLevel(await catalogue!, 'write').map((candidate) => candidate.name)).not.toContain('update_node_daemon_overrides')
    expect((await catalogue!).map((candidate) => candidate.name)).not.toContain('delete_node_daemon_overrides')
  })

  it('checks the merge patch like the REST body', async () => {
    const { checkArguments } = await tool('update_node_daemon_overrides')
    expect(checkArguments({ nodeId: NODE_ID, maxWorkers: 4, dns: { mode: 'iterative', upstreams: null } })).toEqual([])
    expect(checkArguments({ nodeId: NODE_ID, logLevel: null, dns: null })).toEqual([])
    expect(checkArguments({ nodeId: NODE_ID, maxWorkers: 0 })).toEqual([{ path: 'maxWorkers', message: 'must be >= 1' }])
    expect(checkArguments({ nodeId: NODE_ID, dns: { mode: 'fast' } }).map((issue) => issue.path)).toContain('dns.mode')
    expect(checkArguments({ nodeId: NODE_ID, dns: { bogus: 1 } })).toContainEqual({ path: 'dns.bogus', message: 'unknown field' })
    expect(checkArguments({ nodeId: NODE_ID, url: 'https://elsewhere.example' })).toContainEqual({ path: 'url', message: 'unknown field' })
  })

  it('sends the patch as the PATCH body', async () => {
    const update = await tool('update_node_daemon_overrides')
    const request = buildHttpRequest(
      update.tool,
      { nodeId: NODE_ID, maxWorkers: 4, dns: { mode: 'disabled', upstreams: null } },
      { baseUrl: 'http://127.0.0.1:1' },
    )
    expect(request.method).toBe('PATCH')
    expect(new URL(request.url).pathname).toBe(`/api/nodes/${NODE_ID}/daemon-overrides`)
    expect(JSON.parse(String(request.body))).toEqual({ maxWorkers: 4, dns: { mode: 'disabled', upstreams: null } })
  })

  it('offers list_groups to read agents, with its filters and the untrusted note', async () => {
    const list = await tool('list_groups')
    expect(list).toMatchObject({ operationId: 'listGroups', method: 'GET', path: '/api/groups', requirement: 'read' })
    expect(list.config.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true })
    expect(toolsForLevel(await catalogue!, 'read').map((candidate) => candidate.name)).toContain('list_groups')
    // the description teaches qualified names; descriptions in the result are wrapped
    expect(list.config.description).toContain('<group>/<name>')
    expect(list.config.description).toContain(UNTRUSTED_NOTE)
    expect(list.checkArguments({})).toEqual([])
    expect(list.checkArguments({ q: 'team', userId: NODE_ID, limit: 10, cursor: 'abc' })).toEqual([])
    expect(list.checkArguments({ q: 'Team A' }).map((issue) => issue.path)).toEqual(['q'])
    expect(list.checkArguments({ userId: 'nope' }).map((issue) => issue.path)).toEqual(['userId'])
    expect(list.checkArguments({ group: 'team-a' })).toContainEqual({ path: 'group', message: 'unknown field' })
    const request = buildHttpRequest(list.tool, { q: 'team' }, { baseUrl: 'http://127.0.0.1:1' })
    expect(request.method).toBe('GET')
    expect(new URL(request.url).pathname).toBe('/api/groups')
    expect(new URL(request.url).searchParams.get('q')).toBe('team')
    // neither group administration nor moves are tools
    const operationIds = (await catalogue!).map((candidate) => candidate.operationId)
    expect(operationIds.filter((operationId) => /Group|^move[A-Z]/.test(operationId))).toEqual(['listGroups'])
  })

  it('accepts a qualified name of the longest length wherever a tool takes a task or a script', async () => {
    catalogue ??= generateCatalogue(routeOpenApiDocument())
    const longest = formatQualifiedName('g'.repeat(64), 'n'.repeat(64))
    expect(longest).toHaveLength(QUALIFIED_NAME_MAX_LENGTH)
    const checked: string[] = []
    for (const candidate of await catalogue) {
      const properties = (candidate.tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
      for (const field of ['task', 'script'].filter((name) => name in properties)) {
        const issues = candidate.checkArguments({ [field]: longest }).filter((issue) => issue.path === field)
        expect(issues, `${candidate.name} ${field}`).toEqual([])
        checked.push(`${candidate.name}.${field}`)
      }
    }
    expect(checked).toContain('get_task.task')
    expect(checked).toContain('get_script.script')
  })

  it('lets list_nodes include the daemon configuration', async () => {
    const list = await tool('list_nodes')
    expect(list.checkArguments({ include: 'daemonConfig' })).toEqual([])
    expect(list.checkArguments({ include: 'everything' }).map((issue) => issue.path)).toEqual(['include'])
  })
})

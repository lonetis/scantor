import { describe, expect, it } from 'vitest'
import { writeTaskFilesBody } from '#shared/schemas/tasks'
import { deleteTaskFile, taskPathProblem, writeTaskFiles } from '../../../server/services/tasks/files'
import type { TaskDoc } from '../../../server/types/documents'
import { readRepoFile } from '../../helpers/repo'

// The path pre-check of the file routes against the shared corpus (docs/editor.md §9.5, security.md WS-3). The
// helper is authoritative; the orchestrator must never accept a path the corpus marks invalid.

interface PathCase {
  path?: string
  pathBase64?: string
  valid: boolean
}

const corpus = JSON.parse(readRepoFile('tests/corpora/paths/cases.json')) as { paths: PathCase[] }
const cases = corpus.paths.filter((entry): entry is PathCase & { path: string } => typeof entry.path === 'string')

describe('taskPathProblem', () => {
  it.each(cases.map((entry) => [JSON.stringify(entry.path).slice(0, 60), entry] as const))('%s', (_label, entry) => {
    expect(taskPathProblem(entry.path) === null).toBe(entry.valid)
  })

  it('allows the task root only where an operation addresses it', () => {
    expect(taskPathProblem('', true)).toBeNull()
    expect(taskPathProblem('')).not.toBeNull()
  })
})

describe('writeTaskFiles', () => {
  it('answers an empty file path with 422 invalidPath, before any helper runs', async () => {
    // The body schema leaves the keys to the path rules, so the empty path is not a validation failure.
    const body = writeTaskFilesBody.parse({ files: { '': 'x', 'main.py': 'print(1)\n' } })
    const task = { _id: 't1', userId: 'u1', spaceId: 'u1', groupId: null, name: 'echo' } as TaskDoc
    await expect(writeTaskFiles(task, 'u1', body.files)).rejects.toMatchObject({ code: 'invalidPath', statusCode: 422, details: { path: '' } })
  })
})

describe('file writes of a task being moved', () => {
  // Like the scripts (assertScriptNotMoving): 409 invalidState before any helper runs, never a 404 from the old space.
  const moving = {
    _id: 't1',
    userId: 'u1',
    spaceId: 'g1',
    groupId: 'g1',
    name: 'echo',
    moving: { from: { spaceId: 'u1', groupId: null }, to: { spaceId: 'g1', groupId: 'g1' }, at: new Date() },
  } as TaskDoc
  const refused = { code: 'invalidState', statusCode: 409, details: { state: 'moving', allowed: ['idle'] } }

  it('refuses writeTaskFiles', async () => {
    await expect(writeTaskFiles(moving, 'u1', { 'main.py': 'print(1)\n' })).rejects.toMatchObject(refused)
  })

  it('refuses deleteTaskFile', async () => {
    await expect(deleteTaskFile(moving, 'u1', { path: 'main.py', recursive: false })).rejects.toMatchObject(refused)
  })
})

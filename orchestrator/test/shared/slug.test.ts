import { describe, expect, it } from 'vitest'
import {
  formatQualifiedName,
  isUuid,
  isValidGroupName,
  isValidTaskName,
  parseQualifiedName,
  QUALIFIED_NAME_MAX_LENGTH,
  taskNameProblem,
} from '#shared/utils/slug'

// Task, script and group names and qualified names `<group>/<name>` (docs/data-model.md §4.1, §4.22, docs/api.md §1.4).

describe('task names', () => {
  it.each(['echo', 'a', 'http-title', 'a1-b2', 'x'.repeat(64)])('%s is valid', (name) => {
    expect(isValidTaskName(name)).toBe(true)
    expect(taskNameProblem(name)).toBeNull()
  })

  it.each(['', 'Echo', '-echo', 'echo-', 'echo_1', 'x'.repeat(65), 'upload', 'import-git', 'new', 'latest', '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'])(
    '%j is invalid',
    (name) => {
      expect(isValidTaskName(name)).toBe(false)
      expect(taskNameProblem(name)).not.toBeNull()
    },
  )

  it('recognises uuids', () => {
    expect(isUuid('7F3B2C1A-9D4E-4F6A-8B2C-1D3E5F7A9B0C')).toBe(true)
    expect(isUuid('7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0')).toBe(false)
  })
})

describe('group names', () => {
  it('follow the task-name rules', () => {
    for (const name of ['team-a', 'x', 'a1-b2']) expect(isValidGroupName(name)).toBe(true)
    for (const name of ['', 'Team-A', 'team_a', '-team', 'new', 'latest', '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c', 'a/b'])
      expect(isValidGroupName(name)).toBe(false)
  })
})

describe('qualified names', () => {
  it.each([
    ['echo', { name: 'echo' }],
    ['team-a/echo', { group: 'team-a', name: 'echo' }],
    ['a/b', { group: 'a', name: 'b' }],
  ])('%s parses', (ref, parsed) => {
    expect(parseQualifiedName(ref)).toEqual(parsed)
  })

  it.each([
    '',
    '/echo',
    'team-a/',
    'team-a/echo/x',
    'Team-A/echo',
    'team-a/Echo',
    'team-a/upload',
    'new/echo',
    '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c/echo',
    'team-a//echo',
    'team a/echo',
  ])('%j is not a name', (ref) => {
    expect(parseQualifiedName(ref)).toBeNull()
  })

  it('are at most QUALIFIED_NAME_MAX_LENGTH (129) characters long', () => {
    const longest = formatQualifiedName('g'.repeat(64), 'n'.repeat(64))
    expect(QUALIFIED_NAME_MAX_LENGTH).toBe(129)
    expect(longest).toHaveLength(QUALIFIED_NAME_MAX_LENGTH)
    expect(parseQualifiedName(longest)).toEqual({ group: 'g'.repeat(64), name: 'n'.repeat(64) })
    expect(parseQualifiedName(`g${longest}`)).toBeNull()
  })

  it('formats group names and personal names', () => {
    expect(formatQualifiedName('team-a', 'echo')).toBe('team-a/echo')
    expect(formatQualifiedName(null, 'echo')).toBe('echo')
    expect(parseQualifiedName(formatQualifiedName('team-a', 'echo'))).toEqual({ group: 'team-a', name: 'echo' })
  })
})

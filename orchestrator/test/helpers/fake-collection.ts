import type { Collection, Document } from 'mongodb'

// A small in-memory stand-in for a MongoDB collection, covering the query and update subset the foundation code
// uses (equality and comparison operators, $and/$or, $in/$nin, $exists, $type, $regex/$options, $elemMatch,
// array-contains equality; $set/$setOnInsert/$inc/$unset/$addToSet/$pull with `$[name]` array filters and pipeline $set
// with $add/$ifNull; partial unique indexes; aggregations of $match, $group with $sum/$avg/$min/$max/$first, $sort and
// $limit over the expressions $floor/$divide/$multiply/$toLong). Unit tests use it instead of a database. Dotted paths
// of filters do not traverse arrays (use $elemMatch); those of inclusion projections do, element by element, like
// MongoDB.

type Doc = Record<string, unknown>

export interface UniqueIndex {
  keys: string[]
  partialFilter?: Doc
}

export class DuplicateKeyError extends Error {
  readonly code = 11000
  constructor(index: string) {
    super(`E11000 duplicate key error index: ${index}`)
    this.name = 'MongoServerError'
  }
}

function getPath(doc: unknown, path: string): unknown {
  let node = doc
  for (const segment of path.split('.')) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Doc)[segment]
  }
  return node
}

function setPath(doc: Doc, path: string, value: unknown): void {
  const segments = path.split('.')
  let node = doc
  for (const segment of segments.slice(0, -1)) {
    if (node[segment] === null || typeof node[segment] !== 'object') node[segment] = {}
    node = node[segment] as Doc
  }
  node[segments.at(-1)!] = value
}

function unsetPath(doc: Doc, path: string): void {
  const segments = path.split('.')
  const parent = segments.length === 1 ? doc : getPath(doc, segments.slice(0, -1).join('.'))
  if (parent && typeof parent === 'object') Reflect.deleteProperty(parent, segments.at(-1)!)
}

/** Replaces the contents of `target` in place (documents are shared by reference with the store). */
function replaceContents(target: Doc, next: Doc): void {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key)
  Object.assign(target, next)
}

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value
}

function compare(a: unknown, b: unknown): number {
  const left = comparable(a) as number | string
  const right = comparable(b) as number | string
  if (left === right) return 0
  if (left === undefined || left === null) return -1
  if (right === undefined || right === null) return 1
  return left < right ? -1 : 1
}

function equals(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) return comparable(a) === comparable(b)
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return a === b
}

function matchesValue(value: unknown, condition: unknown): boolean {
  if (condition !== null && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
    const entries = Object.entries(condition as Doc)
    if (entries.length > 0 && entries.every(([key]) => key.startsWith('$'))) {
      return entries.every(([operator, operand]) => {
        switch (operator) {
          case '$eq':
            return matchesValue(value, operand)
          case '$ne':
            return !matchesValue(value, operand)
          case '$lt':
            return value !== undefined && value !== null && compare(value, operand) < 0
          case '$lte':
            return value !== undefined && value !== null && compare(value, operand) <= 0
          case '$gt':
            return value !== undefined && value !== null && compare(value, operand) > 0
          case '$gte':
            return value !== undefined && value !== null && compare(value, operand) >= 0
          case '$in':
            return (operand as unknown[]).some((candidate) => matchesValue(value, candidate))
          case '$nin':
            return !(operand as unknown[]).some((candidate) => matchesValue(value, candidate))
          case '$exists':
            return (value !== undefined) === operand
          case '$type':
            return operand === 'string' ? typeof value === 'string' : false
          case '$regex':
            return typeof value === 'string' && new RegExp(operand as string, String((condition as Doc).$options ?? '')).test(value)
          case '$options':
            return true
          case '$elemMatch':
            return Array.isArray(value) && value.some((item) => item !== null && typeof item === 'object' && matches(item as Doc, operand as Doc))
          default:
            throw new Error(`fake collection: unsupported operator ${operator}`)
        }
      })
    }
  }
  if (condition === null) return value === null || value === undefined
  if (Array.isArray(value) && !Array.isArray(condition)) return value.some((item) => equals(item, condition))
  return equals(value, condition)
}

export function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$and') return (condition as Doc[]).every((clause) => matches(doc, clause))
    if (key === '$or') return (condition as Doc[]).some((clause) => matches(doc, clause))
    return matchesValue(getPath(doc, key), condition)
  })
}

function evaluate(doc: Doc, expression: unknown): unknown {
  if (typeof expression === 'string' && expression.startsWith('$')) return getPath(doc, expression.slice(1))
  if (expression !== null && typeof expression === 'object' && !(expression instanceof Date) && !Array.isArray(expression)) {
    const [operator, operand] = Object.entries(expression as Doc)[0] ?? []
    if (operator === '$add') return (operand as unknown[]).reduce<number>((sum, item) => sum + Number(evaluate(doc, item)), 0)
    if (operator === '$ifNull') {
      const [first, fallback] = operand as unknown[]
      const value = evaluate(doc, first)
      return value === null || value === undefined ? evaluate(doc, fallback) : value
    }
    if (operator?.startsWith('$')) throw new Error(`fake collection: unsupported expression ${operator}`)
  }
  return expression
}

/** An aggregation expression: a field path, an operator of the supported subset, a sub-document or a literal. */
function aggregateValue(doc: Doc, expression: unknown): unknown {
  if (typeof expression === 'string' && expression.startsWith('$')) return getPath(doc, expression.slice(1))
  if (!isDoc(expression)) return expression
  const entries = Object.entries(expression)
  const [operator, operand] = entries[0] ?? []
  if (entries.length === 1 && operator?.startsWith('$')) {
    const args = (Array.isArray(operand) ? operand : [operand]).map((item) => aggregateValue(doc, item))
    const numbers = args.map((value) => (value instanceof Date ? value.getTime() : Number(value)))
    switch (operator) {
      case '$toLong':
        return numbers[0]
      case '$floor':
        return Math.floor(numbers[0]!)
      case '$divide':
        return numbers[0]! / numbers[1]!
      case '$multiply':
        return numbers.reduce((product, value) => product * value, 1)
      default:
        return evaluate(doc, expression)
    }
  }
  // A sub-document: MongoDB leaves out the fields whose value is missing.
  const result: Doc = {}
  for (const [key, value] of entries) {
    const evaluated = aggregateValue(doc, value)
    if (evaluated !== undefined) result[key] = evaluated
  }
  return result
}

function accumulate(rows: Doc[], accumulator: Doc): unknown {
  const [operator, expression] = Object.entries(accumulator)[0] ?? []
  const values = rows.map((row) => aggregateValue(row, expression))
  const numbers = values.filter((value): value is number => typeof value === 'number')
  switch (operator) {
    case '$sum':
      return numbers.reduce((sum, value) => sum + value, 0)
    case '$avg':
      return numbers.length === 0 ? null : numbers.reduce((sum, value) => sum + value, 0) / numbers.length
    case '$min':
      return numbers.length === 0 ? null : Math.min(...numbers)
    case '$max':
      return numbers.length === 0 ? null : Math.max(...numbers)
    case '$first':
      return values[0] ?? null
    default:
      throw new Error(`fake collection: unsupported accumulator ${operator}`)
  }
}

function groupDocs(docs: Doc[], spec: Doc): Doc[] {
  const groups = new Map<string, { id: unknown; rows: Doc[] }>()
  for (const doc of docs) {
    const id = aggregateValue(doc, spec._id) ?? null
    const key = JSON.stringify(id)
    const group = groups.get(key) ?? { id, rows: [] }
    group.rows.push(doc)
    groups.set(key, group)
  }
  return [...groups.values()].map(({ id, rows }) => {
    const result: Doc = { _id: id }
    for (const [field, accumulator] of Object.entries(spec)) if (field !== '_id') result[field] = accumulate(rows, accumulator as Doc)
    return result
  })
}

/** The concrete paths of an update path with `$[name]` placeholders: one per array element its array filter matches. */
function expandArrayFilters(doc: Doc, path: string, arrayFilters: Doc[]): string[] {
  const match = /^(.*?)\.\$\[([a-zA-Z]\w*)\]\.(.*)$/.exec(path)
  if (!match) return [path]
  const [, arrayPath, name, rest] = match as unknown as [string, string, string, string]
  const array = getPath(doc, arrayPath)
  if (!Array.isArray(array)) return []
  const filter: Doc = {}
  for (const entry of arrayFilters) {
    for (const [key, condition] of Object.entries(entry)) if (key.startsWith(`${name}.`)) filter[key.slice(name.length + 1)] = condition
  }
  return array.flatMap((item, index) =>
    item !== null && typeof item === 'object' && matches(item as Doc, filter) ? expandArrayFilters(doc, `${arrayPath}.${index}.${rest}`, arrayFilters) : [],
  )
}

function applyUpdate(doc: Doc, update: Doc | Doc[], inserting: boolean, arrayFilters: Doc[] = []): Doc {
  const next = structuredClone(doc)
  if (Array.isArray(update)) {
    for (const stage of update) {
      for (const [path, expression] of Object.entries((stage.$set ?? {}) as Doc)) setPath(next, path, evaluate(doc, expression))
    }
    return next
  }
  for (const [operator, fields] of Object.entries(update)) {
    for (const [declared, value] of Object.entries(fields as Doc)) {
      for (const path of expandArrayFilters(next, declared, arrayFilters)) {
        if (operator === '$set') setPath(next, path, structuredClone(value))
        else if (operator === '$setOnInsert') {
          if (inserting) setPath(next, path, structuredClone(value))
        } else if (operator === '$inc') setPath(next, path, Number(getPath(next, path) ?? 0) + Number(value))
        else if (operator === '$unset') unsetPath(next, path)
        else if (operator === '$addToSet') {
          const current = (getPath(next, path) as unknown[] | undefined) ?? []
          if (!current.some((item) => equals(item, value))) setPath(next, path, [...current, structuredClone(value)])
          else setPath(next, path, current)
        } else if (operator === '$pull') {
          const current = getPath(next, path)
          const kept = Array.isArray(current) ? current.filter((item) => !matchesValue(item, value)) : current
          if (kept !== undefined) setPath(next, path, kept)
        } else throw new Error(`fake collection: unsupported update operator ${operator}`)
      }
    }
  }
  return next
}

function sortDocs(docs: Doc[], sort?: Record<string, 1 | -1>): Doc[] {
  if (!sort) return docs
  return [...docs].sort((a, b) => {
    for (const [key, direction] of Object.entries(sort)) {
      const order = compare(getPath(a, key), getPath(b, key))
      if (order !== 0) return order * direction
    }
    return 0
  })
}

/** A projection: 1 includes a path; `{$size: '$<path>'}` computes the length of an array field. */
type Projection = Record<string, 0 | 1 | { $size: string }>

function isDoc(value: unknown): value is Doc {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

/**
 * Copies the path `segments` of `source` into `target` like an inclusion projection: an array of documents keeps its
 * documents with only the included fields (other elements are dropped), a missing path adds nothing.
 */
function includePath(source: Doc, target: Doc, segments: string[]): void {
  const [head, ...rest] = segments as [string, ...string[]]
  const value = source[head]
  if (value === undefined) return
  if (rest.length === 0) {
    target[head] = structuredClone(value)
    return
  }
  if (Array.isArray(value)) {
    const elements = value.filter(isDoc)
    const projected = Array.isArray(target[head]) ? (target[head] as Doc[]) : elements.map(() => ({}))
    target[head] = projected
    elements.forEach((element, index) => includePath(element, projected[index]!, rest))
    return
  }
  if (!isDoc(value)) return
  const child = isDoc(target[head]) ? (target[head] as Doc) : {}
  includePath(value, child, rest)
  if (Object.keys(child).length > 0) target[head] = child
}

function project(doc: Doc, projection?: Projection): Doc {
  if (!projection) return structuredClone(doc)
  const included = Object.entries(projection).filter(([, flag]) => flag !== 0)
  if (included.length === 0) return structuredClone(doc)
  const result: Doc = {}
  for (const [path, flag] of included) {
    if (typeof flag === 'object') {
      const array = getPath(doc, flag.$size.slice(1))
      setPath(result, path, Array.isArray(array) ? array.length : 0)
      continue
    }
    includePath(doc, result, path.split('.'))
  }
  return result
}

interface FindOptions {
  sort?: Record<string, 1 | -1>
  projection?: Projection
}

class FakeCursor<T> {
  private sortSpec?: Record<string, 1 | -1>
  private limitCount?: number
  private projection?: Projection
  private buffered: T[] | null = null

  constructor(private readonly source: () => Doc[]) {}

  sort(spec: Record<string, 1 | -1>) {
    this.sortSpec = spec
    return this
  }

  limit(count: number) {
    this.limitCount = count
    return this
  }

  project<P = T>(projection: Projection): FakeCursor<P> {
    this.projection = projection
    return this as unknown as FakeCursor<P>
  }

  async toArray(): Promise<T[]> {
    const sorted = sortDocs(this.source(), this.sortSpec)
    const limited = this.limitCount === undefined ? sorted : sorted.slice(0, this.limitCount)
    return limited.map((doc) => project(doc, this.projection)) as T[]
  }

  async next(): Promise<T | null> {
    this.buffered ??= await this.toArray()
    return this.buffered.shift() ?? null
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (const doc of await this.toArray()) yield doc
  }

  async close(): Promise<void> {
    this.buffered = []
  }
}

export class FakeCollection<T extends Document = Document> {
  readonly docs: Doc[] = []
  /** every filter passed to a read, for assertions on query shapes */
  readonly filters: Doc[] = []

  constructor(
    readonly collectionName = 'fake',
    private readonly uniqueIndexes: UniqueIndex[] = [],
  ) {}

  private checkUnique(candidate: Doc, ignore?: Doc): void {
    for (const other of this.docs) {
      if (other === ignore) continue
      if (other._id === candidate._id) throw new DuplicateKeyError('_id_')
      for (const index of this.uniqueIndexes) {
        if (index.partialFilter && (!matches(candidate, index.partialFilter) || !matches(other, index.partialFilter))) continue
        if (index.keys.every((key) => equals(getPath(candidate, key), getPath(other, key)))) throw new DuplicateKeyError(index.keys.join('_'))
      }
    }
  }

  private select(filter: Doc): Doc[] {
    this.filters.push(filter)
    return this.docs.filter((doc) => matches(doc, filter))
  }

  async insertOne(doc: T) {
    const copy = structuredClone(doc) as Doc
    this.checkUnique(copy)
    this.docs.push(copy)
    return { acknowledged: true, insertedId: copy._id }
  }

  async insertMany(docs: T[]) {
    for (const doc of docs) await this.insertOne(doc)
    return { acknowledged: true, insertedCount: docs.length }
  }

  async findOne(filter: Doc = {}, options: FindOptions = {}): Promise<T | null> {
    const found = sortDocs(this.select(filter), options.sort)[0]
    return found ? (project(found, options.projection) as T) : null
  }

  find(filter: Doc = {}, options: FindOptions = {}): FakeCursor<T> {
    const cursor = new FakeCursor<T>(() => this.select(filter))
    if (options.sort) cursor.sort(options.sort)
    if (options.projection) cursor.project(options.projection)
    return cursor
  }

  async countDocuments(filter: Doc = {}): Promise<number> {
    return this.select(filter).length
  }

  private upsertDoc(filter: Doc, update: Doc | Doc[]): Doc {
    const seed: Doc = {}
    for (const [key, value] of Object.entries(filter)) {
      if (!key.startsWith('$') && (value === null || typeof value !== 'object' || value instanceof Date)) setPath(seed, key, value)
    }
    const created = applyUpdate(seed, update, true)
    this.checkUnique(created)
    this.docs.push(created)
    return created
  }

  async findOneAndUpdate(
    filter: Doc,
    update: Doc | Doc[],
    options: { sort?: Record<string, 1 | -1>; returnDocument?: 'before' | 'after'; upsert?: boolean } = {},
  ): Promise<T | null> {
    const target = sortDocs(this.select(filter), options.sort)[0]
    if (!target) {
      if (!options.upsert) return null
      const created = this.upsertDoc(filter, update)
      return options.returnDocument === 'after' ? (structuredClone(created) as T) : null
    }
    const next = applyUpdate(target, update, false)
    this.checkUnique(next, target)
    const before = structuredClone(target)
    replaceContents(target, next)
    return (options.returnDocument === 'after' ? structuredClone(target) : before) as T
  }

  async updateOne(filter: Doc, update: Doc | Doc[], options: { upsert?: boolean; arrayFilters?: Doc[] } = {}) {
    const target = this.select(filter)[0]
    if (!target) {
      if (options.upsert) {
        this.upsertDoc(filter, update)
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 }
      }
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 }
    }
    const next = applyUpdate(target, update, false, options.arrayFilters)
    this.checkUnique(next, target)
    replaceContents(target, next)
    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }
  }

  async updateMany(filter: Doc, update: Doc | Doc[]) {
    const targets = this.select(filter)
    for (const target of targets) {
      replaceContents(target, applyUpdate(target, update, false))
    }
    return { matchedCount: targets.length, modifiedCount: targets.length }
  }

  async replaceOne(filter: Doc, replacement: T, options: { upsert?: boolean } = {}) {
    const index = this.docs.findIndex((doc) => matches(doc, filter))
    const copy = structuredClone(replacement) as Doc
    if (index < 0) {
      if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 }
      this.checkUnique(copy)
      this.docs.push(copy)
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 }
    }
    this.checkUnique(copy, this.docs[index])
    this.docs[index] = copy
    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }
  }

  async deleteOne(filter: Doc) {
    const index = this.docs.findIndex((doc) => matches(doc, filter))
    if (index >= 0) this.docs.splice(index, 1)
    return { deletedCount: index >= 0 ? 1 : 0 }
  }

  /** An aggregation of the supported subset (see the top of this file); a $match records its filter like a read. */
  aggregate<R = Doc>(pipeline: Doc[]) {
    const run = (): R[] => {
      let docs = this.docs.map((doc) => structuredClone(doc))
      for (const stage of pipeline) {
        const [operator, spec] = Object.entries(stage)[0] ?? []
        if (operator === '$match') {
          this.filters.push(spec as Doc)
          docs = docs.filter((doc) => matches(doc, spec as Doc))
        } else if (operator === '$group') docs = groupDocs(docs, spec as Doc)
        else if (operator === '$sort') docs = sortDocs(docs, spec as Record<string, 1 | -1>)
        else if (operator === '$limit') docs = docs.slice(0, spec as number)
        else throw new Error(`fake collection: unsupported stage ${operator}`)
      }
      return docs as R[]
    }
    return { toArray: async () => run() }
  }

  async deleteMany(filter: Doc) {
    const before = this.docs.length
    const keep = this.docs.filter((doc) => !matches(doc, filter))
    this.docs.splice(0, this.docs.length, ...keep)
    return { deletedCount: before - keep.length }
  }

  /** This fake typed as a driver collection. */
  asCollection(): Collection<T> {
    return this as unknown as Collection<T>
  }
}

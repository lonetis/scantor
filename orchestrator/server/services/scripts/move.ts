import type { MoveMarkerDoc, ScriptDoc, SpaceFieldsDoc } from '../../types/documents'
import { resolveTargetSpace } from '../../utils/authz'
import { apiError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { type Logger, useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { moveFolder } from '../helpers/ops'
import { isHelperCode } from '../helpers/protocol'
import { spaceOfDoc } from '../helpers/space'
import { writeEvent } from '../scans/events'
import { countActiveScriptRunJobs } from '../script-runs/cleanup'
import { scriptFolder } from './files'
import { assertScriptNotMoving, isDuplicateKey } from './store'

// Moving a script to another space (moveScript; docs/scripts.md, docs/api.md): into a group the caller is a member of
// (admins: any group) or into the caller's own personal space. The script keeps its id, name and creator (`userId`);
// its runs (and their jobs) follow it into the new space, its folder `.scripts/<name>/` moves into the new space's
// workspace. Synchronous, in this order:
//   1. preconditions: not being moved (409 invalidState), a target other than the current space (else a no-op), no
//      run of the script with an active job (409 invalidState: a run token's MAC, the run's scans and its secrets
//      belong to the space the run started in, and a stopping run still writes its last outputs)
//   2. the move marker `moving: {from, to, at}` together with the new `spaceId`/`groupId`, conditionally on the old
//      space; the unique (spaceId, name) index reserves the name in the target (409 alreadyExists)
//   3. the active-run check and, for a group target, the group check again (a run that started, or a group deletion
//      that began, before the marker was visible): the marker is rolled back (409, 404)
//   4. the helper `move` renames the folder under both spaces' locks (it refuses an existing target folder: rolled back,
//      409 alreadyExists; no folder at all: nothing to move)
//   5. the runs and the jobs of the script and of its runs follow (`spaceId`, `groupId`), then the marker goes and the
//      event `script.moved` is written into the new space
// While the marker is set, starts, uploads, file writes, deletion and further moves are refused (409 invalidState); an
// upload of a new script of that name into the old space never takes over the folder (services/scripts/upload.ts).
// A failure in step 4 whose outcome is unknown (a timeout, a crash) leaves the marker: the scripts GC takes over a
// marker older than the helper timeout plus STALE_MOVE_MARGIN_MS and settles it (settleStaleScriptMove: the helper move
// is idempotent). Whoever finds the marker no longer its own (a rollback, or the GC that took it over) makes the runs
// and jobs follow the script's current space instead (`settleScriptSpace`).

const log = useLogger('scripts')

/** How long after the helper timeout a move marker counts as stale (the request that set it has ended). */
export const STALE_MOVE_MARGIN_MS = 10 * 60_000

/** How many run ids one job cascade update carries. */
const RUN_ID_BATCH = 1000

/** How often the runs and jobs follow a script whose space keeps changing before the last space read is kept. */
const SETTLE_ROUNDS = 5

function spaceOf(doc: SpaceFieldsDoc): SpaceFieldsDoc {
  return { spaceId: doc.spaceId, groupId: doc.groupId }
}

/** The runs of a script and the jobs of the script and of its runs get `space` (idempotent). */
async function cascadeScriptSpace(scriptId: string, space: SpaceFieldsDoc): Promise<void> {
  const { jobs, scriptRuns } = useCollections()
  const set = { $set: spaceOf(space) }
  await scriptRuns.updateMany({ scriptId }, set)
  await jobs.updateMany({ 'subject.kind': 'script', 'subject.id': scriptId }, set)
  const runIds = (await scriptRuns.find({ scriptId }, { projection: { _id: 1 } }).toArray()).map((run) => run._id)
  for (let start = 0; start < runIds.length; start += RUN_ID_BATCH) {
    await jobs.updateMany({ 'subject.kind': 'scriptRun', 'subject.id': { $in: runIds.slice(start, start + RUN_ID_BATCH) } }, set)
  }
}

/**
 * After a cascade of `cascaded` by someone who no longer owns the marker: the runs and jobs take the script's current
 * space until a read after the last cascade finds it unchanged (a move or rollback that changes it later cascades after
 * that read itself). Returns the script as last read.
 */
async function settleScriptSpace(scriptId: string, cascaded: SpaceFieldsDoc): Promise<ScriptDoc | null> {
  const { scripts } = useCollections()
  let space = cascaded
  let current = await scripts.findOne({ _id: scriptId })
  for (let round = 0; current && current.spaceId !== space.spaceId && round < SETTLE_ROUNDS; round++) {
    space = spaceOf(current)
    await cascadeScriptSpace(scriptId, space)
    current = await scripts.findOne({ _id: scriptId })
  }
  return current
}

function activeRunsError(name: string, active: number) {
  return apiError('invalidState', `script ${name} has ${active} active run(s); cancel them or wait until they ended, then move it`, { activeRuns: active })
}

function folderExists(name: string) {
  return apiError('alreadyExists', `a folder .scripts/${name} already exists in the workspace of the target space`)
}

/**
 * Restores the old space of a script whose move did not happen; false when the marker is no longer this one. The runs
 * and jobs take the old space again: a request whose marker the scripts GC took over may have cascaded the target.
 */
async function rollBackMove(scriptId: string, marker: MoveMarkerDoc): Promise<boolean> {
  const restored = await useCollections().scripts.updateOne(
    { _id: scriptId, 'moving.at': marker.at },
    { $set: { spaceId: marker.from.spaceId, groupId: marker.from.groupId, moving: null, updatedAt: new Date() } },
  )
  if (restored.modifiedCount === 0) return false
  await cascadeScriptSpace(scriptId, marker.from)
  return true
}

/** rollBackMove for a request that failed: a failing rollback is logged, the scripts GC tries again. */
async function rollBackQuietly(script: ScriptDoc, marker: MoveMarkerDoc): Promise<void> {
  await rollBackMove(script._id, marker).catch((error: unknown) =>
    log.error('rolling back a script move failed; the scripts GC settles it', { scriptId: script._id, err: error }),
  )
}

/** The helper failures that guarantee the folder did not move (the move is rolled back). */
function folderDidNotMove(error: unknown): boolean {
  return (
    isHelperCode(error, 'exists') ||
    isHelperCode(error, 'workspaceFull') ||
    isHelperCode(error, 'invalidArgument') ||
    isHelperCode(error, 'invalidPath') ||
    // the helper never started: no free slot of the acting user
    (error as { code?: unknown } | null)?.code === 'tooManyRequests'
  )
}

/**
 * Step 5: the derived documents follow the script into its new space (the runs, the jobs of the script and of its
 * runs), the marker goes, and `script.moved` is written into the new space (`by`: the mover; null when the GC finished
 * the move). Idempotent. Returns the script without the marker; when the marker is no longer this one (the move was
 * rolled back, or the scripts GC took it over), the derived documents follow the script's current space instead and
 * the script is returned as it is, without an event.
 */
export async function finishScriptMove(script: ScriptDoc, marker: MoveMarkerDoc, by: string | null): Promise<ScriptDoc> {
  const { scripts } = useCollections()
  const space = spaceOf(marker.to)
  await cascadeScriptSpace(script._id, space)
  const finished = await scripts.findOneAndUpdate(
    { _id: script._id, 'moving.at': marker.at },
    { $set: { moving: null, updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
  if (!finished) return (await settleScriptSpace(script._id, space)) ?? { ...script, moving: null }
  await writeEvent({
    type: 'script.moved',
    level: 'info',
    userId: script.userId,
    spaceId: space.spaceId,
    groupId: space.groupId,
    scriptId: script._id,
    message: `script ${script.name} was moved`,
    data: { from: { groupId: marker.from.groupId }, to: { groupId: marker.to.groupId }, by },
  }).catch((error: unknown) => log.warn('writing the script.moved event failed', { scriptId: script._id, err: error }))
  return finished
}

/**
 * moveScript: moves `script` (resolved by the route, so accessible to the caller and not being deleted) into the space
 * `group` names (a group id or name; null = the caller's personal space). Returns the script in its new space, or the
 * script unchanged when it already is there.
 */
export async function moveScript(principal: UserPrincipal, script: ScriptDoc, group: string | null): Promise<ScriptDoc> {
  assertScriptNotMoving(script)
  const target = await resolveTargetSpace(principal, group)
  if (target.spaceId === script.spaceId) return script
  const before = await countActiveScriptRunJobs({ scriptId: script._id })
  if (before > 0) throw activeRunsError(script.name, before)

  const { scripts } = useCollections()
  const marker: MoveMarkerDoc = { from: spaceOf(script), to: spaceOf(target), at: new Date() }
  let marked: ScriptDoc | null
  try {
    marked = await scripts.findOneAndUpdate(
      { _id: script._id, spaceId: marker.from.spaceId, deletingAt: null, moving: null },
      { $set: { spaceId: marker.to.spaceId, groupId: marker.to.groupId, moving: marker, updatedAt: marker.at } },
      { returnDocument: 'after' },
    )
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
    const where = target.group ? `group ${target.group.name}` : 'your personal space'
    throw apiError('alreadyExists', `a script named ${script.name} already exists in ${where}`)
  }
  if (!marked) {
    // Deleted, moved or being moved since the route resolved it.
    const current = await scripts.findOne({ _id: script._id }, { projection: { name: 1, moving: 1, deletingAt: 1 } })
    if (!current || current.deletingAt) throw apiError('notFound', 'script not found')
    assertScriptNotMoving(current)
    throw apiError('invalidState', `script ${script.name} was moved meanwhile; retry`, { state: 'moved', allowed: ['idle'] })
  }

  try {
    const after = await countActiveScriptRunJobs({ scriptId: script._id })
    if (after > 0) throw activeRunsError(script.name, after)
    if (marker.to.groupId !== null && !(await isLiveGroup(marker.to.groupId))) throw apiError('notFound', 'group not found')
  } catch (error) {
    await rollBackQuietly(script, marker)
    throw error
  }

  try {
    await moveFolder({ from: spaceOfDoc(marker.from), to: spaceOfDoc(marker.to), actorId: principal.user.id }, scriptFolder(script))
  } catch (error) {
    if (folderDidNotMove(error)) {
      await rollBackQuietly(script, marker)
      throw isHelperCode(error, 'exists') ? folderExists(script.name) : error
    }
    // No folder in either workspace (deleted in the editor): the document moves alone.
    if (!isHelperCode(error, 'notFound')) {
      log.error('moving a script folder failed; the scripts GC settles the move', { scriptId: script._id, err: error })
      throw error
    }
  }
  const moved = await finishScriptMove(marked, marker, principal.user.id)
  log.info('script moved', { scriptId: script._id, from: marker.from.spaceId, to: marker.to.spaceId, by: principal.user.id })
  return moved
}

/** The marker of a script move older than `staleBefore` (the request that set it has ended). */
export async function staleScriptMoves(staleBefore: Date, limit = 100): Promise<ScriptDoc[]> {
  return useCollections()
    .scripts.find({ 'moving.at': { $lt: staleBefore } })
    .limit(limit)
    .toArray()
}

/**
 * Takes over the stale marker of `script` for the scripts GC: `moving.at` becomes now, so the request that set the
 * marker (if it still runs, e.g. waiting for a space lock) can neither roll the move back nor finish it any more. Null
 * when the marker is gone or another sweep took it over.
 */
async function claimStaleMove(script: ScriptDoc): Promise<ScriptDoc | null> {
  if (!script.moving) return null
  return useCollections().scripts.findOneAndUpdate(
    { _id: script._id, 'moving.at': script.moving.at },
    { $set: { 'moving.at': new Date() } },
    { returnDocument: 'after' },
  )
}

/**
 * The scripts GC's recovery of a stale move marker (a request that crashed or timed out during step 4 or 5), after
 * taking the marker over: the helper move is run again (idempotent: source gone and target present is done), then the
 * move is finished; a move the helper refuses (a target folder that is not this script's, the target workspace full)
 * is rolled back. Returns what happened; an unexpected failure throws, and the marker is settled once it is stale again.
 */
export async function settleStaleScriptMove(script: ScriptDoc, logger: Logger = log): Promise<'finished' | 'rolledBack' | 'gone'> {
  const claimed = await claimStaleMove(script)
  const marker = claimed?.moving
  if (!claimed || !marker) return 'gone'
  try {
    await moveFolder({ from: spaceOfDoc(marker.from), to: spaceOfDoc(marker.to) }, scriptFolder(claimed))
  } catch (error) {
    if (folderDidNotMove(error)) {
      const restored = await rollBackMove(claimed._id, marker)
      logger.warn('rolled back a stale script move', { scriptId: claimed._id, reason: (error as Error).message })
      return restored ? 'rolledBack' : 'gone'
    }
    if (!isHelperCode(error, 'notFound')) throw error
  }
  const settled = await finishScriptMove(claimed, marker, null)
  if (settled.moving !== null || settled.spaceId !== marker.to.spaceId) return 'gone'
  logger.info('finished a stale script move', { scriptId: claimed._id, from: marker.from.spaceId, to: marker.to.spaceId })
  return 'finished'
}

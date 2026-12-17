import { createHash } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'

// A pass-through byte counter and SHA-256 for what a pipeline subprocess writes to an output fd (the bundle archive of
// `task bundle`, the table parts of `exports write-parquet`): placed between the fd and the upload, it lets the caller
// compare what was stored with what the subprocess reports having written.

/** Counts and hashes the bytes passing through; `result()` is set once the stream ended. */
export class ArchiveCounter extends Transform {
  private readonly hash = createHash('sha256')
  private bytes = 0
  private sha256: string | null = null

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.hash.update(chunk)
    this.bytes += chunk.length
    callback(null, chunk)
  }

  override _flush(callback: TransformCallback): void {
    this.sha256 = this.hash.digest('hex')
    callback()
  }

  /** The byte count and SHA-256 of a complete stream, or null while (or when) it did not end. */
  result(): { bytes: number; sha256: string } | null {
    return this.sha256 === null ? null : { bytes: this.bytes, sha256: this.sha256 }
  }
}

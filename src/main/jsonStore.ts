import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export interface AtomicWriteOptions {
  /** Use restrictive directory (0700) and file (0600) permissions for sensitive configs. */
  secure?: boolean
}

export function readJsonFileSync<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function buildTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
}

export function writeJsonFileAtomicSync(
  filePath: string,
  data: unknown,
  options?: AtomicWriteOptions
): void {
  const secure = Boolean(options?.secure)
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: secure ? 0o700 : undefined })
  const payload = JSON.stringify(data, null, 2)
  const tmpPath = buildTempPath(filePath)
  try {
    fs.writeFileSync(tmpPath, payload, {
      encoding: 'utf8',
      mode: secure ? 0o600 : undefined
    })
    fs.renameSync(tmpPath, filePath)
    if (secure) {
      try {
        fs.chmodSync(filePath, 0o600)
      } catch {
        // ignore chmod failures on filesystems that don't support POSIX modes (e.g. Windows)
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore temp cleanup failure
    }
    throw err
  }
}

export async function writeJsonFileAtomicAsync(
  filePath: string,
  data: unknown,
  options?: AtomicWriteOptions
): Promise<void> {
  const secure = Boolean(options?.secure)
  const dir = path.dirname(filePath)
  await fs.promises.mkdir(dir, { recursive: true, mode: secure ? 0o700 : undefined })
  const payload = JSON.stringify(data, null, 2)
  const tmpPath = buildTempPath(filePath)
  try {
    await fs.promises.writeFile(tmpPath, payload, {
      encoding: 'utf8',
      mode: secure ? 0o600 : undefined
    })
    await fs.promises.rename(tmpPath, filePath)
    if (secure) {
      try {
        await fs.promises.chmod(filePath, 0o600)
      } catch {
        // ignore chmod failures on Windows
      }
    }
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath)
    } catch {
      // ignore temp cleanup failure
    }
    throw err
  }
}

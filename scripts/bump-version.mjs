import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/

export function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version).trim())
  if (!match) {
    throw new Error(`Invalid SemVer version: "${version}" (expected X.Y.Z)`)
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function computeNextVersion(current, target) {
  const [major, minor, patch] = parseSemver(current)
  if (target === 'patch') return `${major}.${minor}.${patch + 1}`
  if (target === 'minor') return `${major}.${minor + 1}.0`
  if (target === 'major') return `${major + 1}.0.0`
  parseSemver(target)
  return String(target).trim()
}

export function bumpPackageVersion(packageJsonPath, target) {
  const raw = fs.readFileSync(packageJsonPath, 'utf8')
  const pkg = JSON.parse(raw)
  const previous = pkg.version
  const next = computeNextVersion(previous, target)

  const updated = raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${next}"`)
  if (updated === raw && previous !== next) {
    throw new Error(`Failed to locate "version" field in ${packageJsonPath}`)
  }
  if (JSON.parse(updated).version !== next) {
    throw new Error(`Version update verification failed for ${packageJsonPath}`)
  }

  fs.writeFileSync(packageJsonPath, updated, 'utf8')
  return { previous, next }
}

export function verifyTagMatchesPackage(packageJsonPath, rawTag) {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  const packageVersion = String(pkg.version ?? '').trim()
  const cleanedTag = String(rawTag ?? '')
    .trim()
    .replace(/^refs\/tags\//, '')
    .replace(/^v/, '')

  return {
    ok: Boolean(cleanedTag) && cleanedTag === packageVersion,
    tagVersion: cleanedTag,
    packageVersion
  }
}

function runCli() {
  const packageJsonPath = path.resolve(process.cwd(), 'package.json')
  const [arg1, arg2] = process.argv.slice(2)

  if (arg1 === '--verify-tag') {
    const rawTag = arg2 || process.env.GITHUB_REF_NAME || process.env.GITHUB_REF || ''
    const result = verifyTagMatchesPackage(packageJsonPath, rawTag)
    if (!result.ok) {
      console.error(
        `Git tag (${rawTag || '<empty>'}) does not match package.json version (${result.packageVersion}).`
      )
      process.exit(1)
    }
    console.log(`Verified release version: v${result.packageVersion}`)
    return
  }

  if (!arg1) {
    console.error('Usage: node scripts/bump-version.mjs <patch|minor|major|X.Y.Z|--verify-tag>')
    process.exit(1)
  }

  const { previous, next } = bumpPackageVersion(packageJsonPath, arg1)
  console.log(`ViewLog version bumped: ${previous} -> ${next}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}

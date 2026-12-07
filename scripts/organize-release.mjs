import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const MAC_DMG_RE = /^ViewLog-.*-mac-.*\.dmg$/i
const WIN_RELEASE_RE = /^(?:ViewLog-.*-win-.*-setup\.exe|latest\.yml)$/i
const WIN_STALE_RE = /^(?:ViewLog-.*-win-.*\.exe(?:\.blockmap)?|latest\.yml)$/i
const LINUX_RELEASE_RE = /^(?:ViewLog-.*-linux-.*\.(?:deb|AppImage)|ViewLog-.*-linux-.*\.AppImage\.blockmap|latest-linux\.yml)$/i

function cleanMatchingFiles(dirPath, pattern) {
  if (!fs.existsSync(dirPath)) return
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isFile() && pattern.test(entry.name)) {
      fs.rmSync(path.join(dirPath, entry.name), { force: true })
    }
  }
}

function moveFilesIntoDir(releaseDir, fileNames, targetDir, stalePattern) {
  if (fileNames.length === 0) return
  const destDir = path.join(releaseDir, targetDir)
  fs.mkdirSync(destDir, { recursive: true })
  cleanMatchingFiles(destDir, stalePattern)
  for (const fileName of fileNames) {
    const src = path.join(releaseDir, fileName)
    const dest = path.join(destDir, fileName)
    fs.rmSync(dest, { force: true })
    fs.renameSync(src, dest)
  }
}

export function organizeRelease(releaseDir, mode = 'all') {
  if (!fs.existsSync(releaseDir)) {
    return
  }

  const entries = fs.readdirSync(releaseDir, { withFileTypes: true })
  const macDmgs = []
  const winExes = []
  const linuxPkgs = []

  for (const entry of entries) {
    const name = entry.name
    const fullPath = path.join(releaseDir, name)

    if (entry.isFile()) {
      if ((mode === 'mac' || mode === 'all') && MAC_DMG_RE.test(name)) {
        macDmgs.push(name)
        continue
      }
      if ((mode === 'win' || mode === 'all') && WIN_RELEASE_RE.test(name)) {
        winExes.push(name)
        continue
      }
      if ((mode === 'linux' || mode === 'all') && LINUX_RELEASE_RE.test(name)) {
        linuxPkgs.push(name)
        continue
      }
      if (
        (mode === 'win' || mode === 'all') &&
        (/^ViewLog(\s+Setup)?\s+[\d.]+\.exe$/i.test(name) ||
          /^ViewLog-.*-win-.*-portable\.exe$/i.test(name) ||
          /\.exe\.blockmap$/i.test(name))
      ) {
        fs.rmSync(fullPath, { force: true })
        continue
      }
      if (
        (mode === 'mac' || mode === 'all') &&
        (/\.dmg\.blockmap$/i.test(name) || /^latest-mac\.yml$/i.test(name))
      ) {
        fs.rmSync(fullPath, { force: true })
        continue
      }
      if ((mode === 'linux' || mode === 'all') && /\.deb\.blockmap$/i.test(name)) {
        fs.rmSync(fullPath, { force: true })
        continue
      }
      if (name === 'builder-debug.yml' || name === 'builder-effective-config.yaml') {
        fs.rmSync(fullPath, { force: true })
      }
    } else if (entry.isDirectory()) {
      if ((mode === 'win' || mode === 'all') && name === 'win-unpacked') {
        fs.rmSync(fullPath, { recursive: true, force: true })
      } else if ((mode === 'linux' || mode === 'all') && name === 'linux-unpacked') {
        fs.rmSync(fullPath, { recursive: true, force: true })
      }
    }
  }

  moveFilesIntoDir(releaseDir, macDmgs, 'mac-arm64', MAC_DMG_RE)
  moveFilesIntoDir(releaseDir, winExes, 'win-x64', WIN_STALE_RE)
  moveFilesIntoDir(releaseDir, linuxPkgs, 'linux-x64', LINUX_RELEASE_RE)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? 'all'
  const releaseDir = path.resolve(process.cwd(), 'release')
  organizeRelease(releaseDir, mode)
}

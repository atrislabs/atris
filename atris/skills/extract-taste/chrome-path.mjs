// Finds one usable Chromium for measure.mjs. Kept beside it because the extract-taste skill is
// copied into projects as a folder and cannot reach back into the atris repository.
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const POSIX_CHROMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser', 'chrome']
const WINDOWS_CHROMES = ['chrome.exe', 'chromium.exe', 'msedge.exe', 'brave.exe']
const PATH_CHROMES = process.platform === 'win32' ? WINDOWS_CHROMES : POSIX_CHROMES

function executableFile(file) {
  if (!file) return false
  try {
    if (!statSync(file).isFile()) return false
    if (process.platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function chromeOnPath() {
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const name of PATH_CHROMES) {
      const candidate = join(dir, name)
      if (executableFile(candidate)) return candidate
    }
  }
  return null
}

export function pickChrome(installed, downloads, pathChrome = chromeOnPath()) {
  return installed.find(executableFile) ?? pathChrome ?? downloads.find(executableFile) ?? null
}

// Any Chromium works: CHROME_PATH, then the usual installs on macOS, Linux and Windows or an
// executable one on PATH, then the copies Playwright and Puppeteer download.
export function findChrome() {
  const home = homedir()
  const win = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
  const cached = (dir, match, tail) => {
    try {
      return readdirSync(dir).filter((d) => match.test(d)).sort().reverse().map((d) => join(dir, d, ...tail))
    } catch {
      return []
    }
  }
  const installed = [
    process.env.CHROME_PATH,
    ...['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser', 'Google Chrome Canary'].flatMap((n) => [`/Applications/${n}.app/Contents/MacOS/${n}`, `${home}/Applications/${n}.app/Contents/MacOS/${n}`]),
    ...PATH_CHROMES.flatMap((n) => [`/usr/bin/${n}`, `/snap/bin/${n}`, `/usr/local/bin/${n}`]),
    ...win.flatMap((d) => [join(d, 'Google/Chrome/Application/chrome.exe'), join(d, 'Microsoft/Edge/Application/msedge.exe'), join(d, 'BraveSoftware/Brave-Browser/Application/brave.exe')]),
  ]
  const downloads = [
    ...cached(join(home, 'Library/Caches/ms-playwright'), /^chromium-\d/, ['chrome-mac/Chromium.app/Contents/MacOS/Chromium']),
    ...cached(join(home, 'Library/Caches/ms-playwright'), /^chromium-\d/, ['chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium']),
    ...cached(join(home, '.cache/ms-playwright'), /^chromium-\d/, ['chrome-linux/chrome']),
    ...cached(join(process.env.LOCALAPPDATA ?? home, 'ms-playwright'), /^chromium-\d/, ['chrome-win/chrome.exe']),
  ]
  return pickChrome(installed, downloads)
}

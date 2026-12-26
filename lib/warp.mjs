// Platform dispatcher for the WARP reset helper.
// Windows keeps the original PowerShell backend in lib/warp-win32.mjs.
// Linux uses a native Node backend (warp-cli + systemd + opencode probes).

const backend =
  process.platform === 'win32'
    ? await import('./warp-win32.mjs')
    : await import('./warp-linux.mjs');

export const warpStatus = (...args) => backend.warpStatus(...args);
export const warpDry = (...args) => backend.warpDry(...args);
export const warpApply = (...args) => backend.warpApply(...args);
export const warpRestore = (...args) => backend.warpRestore(...args);
export const warpRestart = (...args) => backend.warpRestart(...args);
export const warpCloseResetReopen = (...args) => backend.warpCloseResetReopen(...args);
export const spawnAutoReset = (...args) => backend.spawnAutoReset(...args);
export const rotateInPlace = (...args) => backend.rotateInPlace(...args);

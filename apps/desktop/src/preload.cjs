const { contextBridge } = require('electron')

// 只暴露运行形态与 Electron 版本；不暴露文件系统、令牌、IPC 写能力。
contextBridge.exposeInMainWorld('pobuddyHost', {
  runtime: 'desktop',
  version: typeof process !== 'undefined' && process.versions ? String(process.versions.electron ?? '') : '',
})

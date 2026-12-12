'use strict'

const fs = require('node:fs/promises')
const os = require('node:os')

async function occupied(destination) {
  try { await fs.lstat(destination); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

async function publishDirectory(stage,destination,{reserve = true} = {}) {
  const windows = os.platform() === 'win32'
  if (windows || !reserve) {
    // Windows already refuses to replace a directory. Internal imports also
    // avoid a reservation so a duplicate only sees a complete directory.
    if (windows && reserve && await occupied(destination)) return false
    try { await fs.rename(stage,destination); return true }
    catch (error) {
      if (['EEXIST','ENOTEMPTY'].includes(error.code)) return false
      if (windows && ['EPERM','EACCES'].includes(error.code) && await occupied(destination)) return false
      throw error
    }
  }

  // POSIX rename can replace an empty directory. Reserve the name exclusively.
  try { await fs.mkdir(destination,{mode:0o700}) }
  catch (error) { if (error.code === 'EEXIST') return false; throw error }
  try { await fs.rename(stage,destination); return true }
  catch (error) { await fs.rmdir(destination).catch(() => {}); throw error }
}

module.exports = {publishDirectory}

'use strict'

// State reads and phase changes stay self-contained. Only the last event
// (page details for a switch) can change after it has been sent.
function createRecordingUpdate() {
  let startedAt, count = 0
  return state => {
    if (state.phase !== 'recording') {
      startedAt = null
      count = 0
      return state
    }
    const eventCount = state.events.length
    const full = !startedAt || startedAt !== state.startedAt || eventCount < count
    const eventOffset = Math.max(0,count-1)
    startedAt = state.startedAt
    count = eventCount
    return full ? state : {...state,eventOffset,eventCount,events:state.events.slice(eventOffset)}
  }
}

module.exports = {createRecordingUpdate}

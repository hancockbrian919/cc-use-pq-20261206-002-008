import { digest } from './value.js';

// A playback cursor names one position in one room.  Gateway and player derive
// the same token so a report cannot be moved to another room or position.
export function playbackToken(directory, room, sequence) {
  return digest(['tour-captions.playback.v1', directory, room, sequence]);
}

// The applied-state digest binds what a managed player says it is showing to
// the authoritative publication state at one position.  Captions are ordered
// by identifier so an incremental application and a full replacement of the
// same state produce the same digest.
export function appliedDigest(room, captions) {
  const rows = [...captions]
    .sort((a, b) => (a.cue === b.cue ? 0 : a.cue < b.cue ? -1 : 1))
    .map(item => [item.cue, item.revision, item.digest, item.startMs, item.endMs]);
  return digest(['tour-captions.applied.v1', room, rows]);
}

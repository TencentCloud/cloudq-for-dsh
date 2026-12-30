/** Describes the published plugin release that a user has not installed yet. */
import { compareVersions, isReleaseVersion } from './version.js'

const MAX_NOTES = 5
const MAX_NOTE_LENGTH = 60

/** Registry metadata is untrusted: keep plain, bounded text only. */
function readNotes(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter(note => typeof note === 'string' && note.trim() !== '')
    .map(note => note.trim().slice(0, MAX_NOTE_LENGTH))
}

function readReleases(manifest, current) {
  const releases = manifest.cloudq?.releases
  if (!Array.isArray(releases)) return []
  return releases
    .filter(release => compareVersions(release?.version, current) > 0 && compareVersions(release.version, manifest.version) <= 0)
    .toSorted((left, right) => compareVersions(right.version, left.version))
}

export function describeUpdate(manifest, current) {
  const latest = isReleaseVersion(manifest?.version) ? manifest.version : null
  if (!(compareVersions(latest, current) > 0)) {
    return { current, latest, outdated: false, notes: { skill: null, plugin: [] } }
  }
  const releases = readReleases(manifest, current)
  const skills = releases.map(release => release.skill).filter(skill => compareVersions(skill?.to, skill?.from) > 0)
  return {
    current,
    latest,
    outdated: true,
    notes: {
      skill: skills.length === 0 ? null : {
        from: skills.at(-1).from,
        to: skills[0].to,
        notes: skills.flatMap(skill => readNotes(skill.notes)).slice(0, MAX_NOTES),
      },
      plugin: releases.flatMap(release => readNotes(release.plugin)).slice(0, MAX_NOTES),
    },
  }
}

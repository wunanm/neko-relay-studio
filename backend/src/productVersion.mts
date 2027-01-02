// Public release tags and monotonic updater versions use distinct namespaces.
// Edit this mapping, then run npm run version:sync to regenerate package metadata.
export const productVersion = Object.freeze({ release: '2.1.5', build: '7.1.5' })
export const buildVersion = productVersion.build
export const backendRevision = `neko-${buildVersion}`
